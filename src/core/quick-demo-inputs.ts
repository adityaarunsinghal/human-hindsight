import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToGui } from "node:timers/promises";
import type { ManifestEntry } from "../commands/export.js";
import { SOURCE_PRODUCT_NAMES } from "../sources/labels.js";
import { PREVIEW_GAP, readExportEdges, readPreviewRecords } from "../sources/preview.js";
import { parseSourceMode, resolveSources, type SourceDirs } from "../sources/registry.js";
import type { ExtractedMessage, ProjectInfo, SourceName } from "../sources/types.js";
import { allocateMemberBudgets } from "./budget.js";
import { buildCorpus, type CorpusSession } from "./dedupe.js";
import { atomicWriteFilePrivate, mkdirPrivate } from "./fsutil.js";
import { exportMessages } from "./preference-evidence.js";
import { exportFileName, renderExport } from "./render.js";

export const QUICK_DEMO_SESSIONS = 25;
export const QUICK_DEMO_EXPORT_CHARS = 8_000;
const EDGE_TURNS = 6;

interface Options {
  demoHome: string;
  paths: SourceDirs & { home: string };
  source?: string;
  project?: string;
  limit?: number;
  signal?: AbortSignal;
  onProgress?: (read: number, selected: number) => void;
}

export interface QuickDemoInputStats {
  fromExports: boolean;
  selected: number;
  exported: number;
  truncated: number;
  /** Selected files without usable human turns, including read errors and fork copies. */
  skipped: number;
  readErrors: number;
}

interface Candidate {
  project: string;
  sessionId: string;
  sourcePath: string;
  origin: SourceName;
  recent: number;
  read(): { messages: ExtractedMessage[]; truncated: boolean };
}

function matches(project: string, filter?: string): boolean {
  return !filter || project.toLowerCase().includes(filter.toLowerCase());
}

function savedCandidates(opts: Options): Candidate[] {
  const dir = path.join(opts.paths.home, "exports");
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("The saved session manifest could not be read.");
  }
  if (!Array.isArray(raw)) throw new Error("The saved session manifest is unreadable.");
  const mode = parseSourceMode(opts.source);
  return raw.flatMap((row: ManifestEntry) => {
    if (
      !row ||
      typeof row.export !== "string" ||
      !/^[\w.-]+\.md$/.test(row.export) ||
      typeof row.project !== "string" ||
      typeof row.sessionId !== "string" ||
      typeof row.source !== "string" ||
      !matches(row.project, opts.project)
    )
      return [];
    const origin = row.origin ?? "claude";
    if (!Object.hasOwn(SOURCE_PRODUCT_NAMES, origin) || (mode !== "auto" && mode !== origin))
      return [];
    return [
      {
        project: row.project,
        sessionId: row.sessionId,
        sourcePath: row.source,
        origin,
        recent: Date.parse(row.last_ts) || 0,
        read() {
          const { head, tail } = readExportEdges(path.join(dir, row.export));
          if (
            !/^<!-- source: [^\r\n]+\r?\n {5}messages: \d+ -->\r?\n\r?\n### [^\r\n]*\r?\n/.test(
              head,
            )
          ) {
            throw new Error("Unreadable human session export.");
          }
          if (tail === undefined)
            return { messages: exportMessages(row.export, head), truncated: false };
          // A middle cut can hide message headings. Use one conservative evidence
          // block rather than assign partial text to an unverified turn.
          const body = head.replace(/^\s*<!--[\s\S]*?-->\s*/, "");
          return {
            messages: [{ timestamp: "", text: body + PREVIEW_GAP + tail }],
            truncated: true,
          };
        },
      },
    ];
  });
}

/** Cut within a human turn without splitting UTF-16 surrogate pairs at either edge. */
function clip(text: string, budget: number): string {
  if (text.length <= budget) return text;
  if (budget <= PREVIEW_GAP.length) return "";
  let left = Math.ceil((budget - PREVIEW_GAP.length) / 2);
  let right = text.length - (budget - PREVIEW_GAP.length - left);
  if (text.charCodeAt(left - 1) >= 0xd800 && text.charCodeAt(left - 1) <= 0xdbff) left--;
  if (text.charCodeAt(right) >= 0xdc00 && text.charCodeAt(right) <= 0xdfff) right++;
  return text.slice(0, left) + PREVIEW_GAP + text.slice(right);
}

function previewExport(session: CorpusSession, alreadyCut: boolean) {
  const turns =
    session.messages.length > 2 * EDGE_TURNS
      ? [...session.messages.slice(0, EDGE_TURNS), ...session.messages.slice(-EDGE_TURNS)]
      : session.messages;
  const note = "     preview: excerpt\n";
  // Reserve every header, timestamp, separator, and cut note before assigning
  // the text budget. One giant turn may use the space unused by shorter ones.
  const frame = renderExport({ ...session, messages: turns.map((m) => ({ ...m, text: "" })) });
  const budget = QUICK_DEMO_EXPORT_CHARS - frame.length - note.length;
  const shares = allocateMemberBudgets(
    turns.map((m) => m.text.length),
    budget,
  );
  const messages = turns
    .map((m, i) => ({ ...m, text: clip(m.text, shares[i] ?? 0) }))
    .filter((m) => m.text.length);
  const truncated =
    alreadyCut ||
    turns.length !== session.messages.length ||
    messages.length !== turns.length ||
    messages.some((m, i) => m.text !== turns[i]?.text);
  const body = renderExport({ ...session, messages });
  const markdown = truncated ? body.replace("\n     messages:", `\n${note}     messages:`) : body;
  return { markdown, messages, truncated };
}

/**
 * Materialize only the globally most recently active sessions in a dedicated demo home.
 * Live inventory uses store activity timestamps. A stored export uses its last human
 * timestamp. Full history and the person's ordinary exports are read-only inputs.
 */
export async function prepareQuickDemoInputs(opts: Options): Promise<QuickDemoInputStats> {
  opts.signal?.throwIfAborted();
  if (path.resolve(opts.demoHome) === path.resolve(opts.paths.home)) {
    throw new Error("The quick demo needs its own data directory.");
  }
  const mode = parseSourceMode(opts.source);
  const requested = opts.limit ?? QUICK_DEMO_SESSIONS;
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw new Error("The recent-session limit must be a positive whole number.");
  }
  const limit = Math.min(QUICK_DEMO_SESSIONS, requested);
  const names = mode === "auto" ? (Object.keys(SOURCE_PRODUCT_NAMES) as SourceName[]) : [mode];
  // Construct each adapter once. The ordinary auto resolver probes every store
  // with discover(), which would repeat the same inventory here.
  const sources = names.flatMap((name) => resolveSources(name, opts.paths));
  const candidates: Candidate[] = [];
  const stats: QuickDemoInputStats = {
    fromExports: false,
    selected: 0,
    exported: 0,
    truncated: 0,
    skipped: 0,
    readErrors: 0,
  };
  try {
    for (const source of sources) {
      await yieldToGui();
      opts.signal?.throwIfAborted();
      let projects: ProjectInfo[];
      try {
        projects =
          !opts.project && source.discoverRecent
            ? source.discoverRecent(limit)
            : source.discover({ countEntries: false });
      } catch {
        stats.readErrors++;
        continue;
      }
      for (const project of projects) {
        if (!matches(project.shortName, opts.project)) continue;
        for (const session of project.sessions) {
          if (session.unreadable) continue;
          const classified = { ...session, project: project.shortName };
          // This pass uses metadata only. The Kiro classifier also checks the
          // selected transcript for automation below, using the bounded sample.
          const initial = source.classify?.(classified, []);
          if (initial === "automation" || initial === "kirocrew") continue;
          candidates.push({
            origin: source.name,
            project: project.shortName,
            sessionId: session.id ?? session.file.replace(/\.jsonl$/, ""),
            sourcePath: session.key ?? session.path,
            recent: session.mtime.getTime(),
            read() {
              const sample = source.preview?.(session) ?? readPreviewRecords(session.path);
              const verdict = source.classify?.(classified, sample.groups.flat());
              if (verdict === "automation" || verdict === "kirocrew") {
                return { messages: [], truncated: false };
              }
              return {
                messages: sample.groups.flatMap((group) => source.extract(group).messages),
                truncated: sample.truncated,
              };
            },
          });
        }
      }
    }
    opts.signal?.throwIfAborted();
    if (!candidates.length) {
      candidates.push(...savedCandidates(opts));
      stats.fromExports = candidates.length > 0;
    }
    const selected = candidates
      .sort(
        (a, b) =>
          b.recent - a.recent ||
          a.origin.localeCompare(b.origin) ||
          a.sourcePath.localeCompare(b.sourcePath),
      )
      .slice(0, limit);
    stats.selected = selected.length;
    opts.onProgress?.(0, stats.selected);
    const inputs = [];
    const metadata = new Map<string, { origin: SourceName; truncated: boolean }>();
    for (const [i, candidate] of selected.entries()) {
      await yieldToGui();
      opts.signal?.throwIfAborted();
      try {
        const { messages, truncated } = candidate.read();
        inputs.push({ ...candidate, extracted: { messages, drops: [], badLines: 0 } });
        metadata.set(candidate.sourcePath, { origin: candidate.origin, truncated });
      } catch {
        stats.readErrors++;
      }
      opts.onProgress?.(i + 1, stats.selected);
    }
    opts.signal?.throwIfAborted();
    const dir = path.join(opts.demoHome, "exports");
    if (
      fs.existsSync(opts.demoHome) &&
      fs.existsSync(opts.paths.home) &&
      fs.realpathSync(opts.paths.home) === fs.realpathSync(opts.demoHome)
    ) {
      throw new Error("The quick demo needs its own data directory.");
    }
    mkdirPrivate(opts.demoHome);
    // Each launch owns a fresh directory. Refuse foreign exports or a symlink.
    fs.mkdirSync(dir, { mode: 0o700 });
    const manifest: (ManifestEntry & { truncated?: true })[] = [];
    const used = new Set<string>();
    for (const session of buildCorpus(inputs).sessions) {
      if (!session.messages.length) continue;
      const meta = metadata.get(session.sourcePath);
      if (!meta) continue;
      const { markdown, messages, truncated } = previewExport(session, meta.truncated);
      if (!messages.length) continue;
      const name = exportFileName(session.project, session.sessionId, used);
      atomicWriteFilePrivate(path.join(dir, name), markdown);
      manifest.push({
        project: session.project,
        sessionId: session.sessionId,
        source: session.sourcePath,
        origin: meta.origin,
        export: name,
        messages: messages.length,
        first_ts: messages[0]?.timestamp ?? "",
        last_ts: messages.at(-1)?.timestamp ?? "",
        ...(truncated ? { truncated: true } : {}),
      });
      if (truncated) stats.truncated++;
    }
    atomicWriteFilePrivate(
      path.join(dir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    stats.exported = manifest.length;
    stats.skipped = stats.selected - stats.exported;
    return stats;
  } finally {
    for (const source of sources) source.dispose?.();
  }
}
