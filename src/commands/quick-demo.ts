import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { parseQuality } from "../core/model-plan.js";
import { prepareQuickDemoInputs } from "../core/quick-demo-inputs.js";
import { runQuickDemoPreview } from "../core/quick-demo-preview.js";
import { TABS, type Tab } from "../gui/landing.js";
import { LiveBatches } from "../gui/live-batches.js";
import { type LiveLibrary, startLiveLibrary } from "../gui/live-library.js";
import { markQuickDemo, saveQuickDemoCards } from "../gui/quick-demo-home.js";
import { startGuiServer } from "../gui/server.js";
import { sessionFragment } from "../gui/session.js";
import { counted } from "../ui/style.js";
import { ownEnvironment, resolvePaths } from "./_shared.js";
import {
  forwardingLines,
  isRemoteSession,
  openGuiAddress,
  REMOTE_PORT,
  removeStaleRedirects,
} from "./gui.js";
import { nextCommandText } from "./next.js";

interface DemoArgs extends NonNullable<Parameters<typeof resolvePaths>[0]> {
  source?: string;
  project?: string;
  runner?: string;
  model?: string;
  "author-model"?: string;
  recent?: string;
  quality?: string;
  "dry-run"?: boolean;
}

const tabNames: Record<Tab, string> = {
  preferences: "Preferences",
  prompts: "Prompts",
  subagents: "Subagents",
};

interface DemoView extends LiveLibrary {
  foreground?: boolean;
}

/** Keep the GUI usable on hosts that allow loopback but cannot detach a Node worker. */
async function openDemoLibrary(home: string, port?: number): Promise<DemoView> {
  try {
    return await startLiveLibrary(home, { port });
  } catch {
    const liveBatches = new LiveBatches();
    const cleanup = () => removeStaleRedirects(home);
    const gui = await startGuiServer({ home, port: 0, liveBatches, onAuthenticated: cleanup });
    const stop = () => void gui.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    gui.server.once("close", () => {
      cleanup();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    });
    return {
      address: `${gui.url}/#${sessionFragment("preferences", gui.token)}`,
      foreground: true,
      update: (event) => liveBatches.update(event),
    };
  }
}

interface DemoDeps {
  output?: Writable;
  openLibrary?: typeof openDemoLibrary;
  openBrowser?: (file: string) => Promise<boolean>;
  prepare?: typeof prepareQuickDemoInputs;
  preview?: typeof runQuickDemoPreview;
  temporaryDirectory?: string;
  remote?: boolean;
}

function fullRunCommand(args: DemoArgs, refresh: boolean) {
  // Build against the person's normal library. A saved-exports-only install
  // can reflect directly, without an export that might prune the archive.
  const scope = { ...args, recent: "", quality: "" };
  const reflect = nextCommandText("reflect", {
    ...scope,
    quality: "best",
    subagents: true,
    "min-substance": "1",
    truncate: "extreme",
  });
  const allSessions = ownEnvironment().HUMAN_HINDSIGHT_RECENT
    ? "env -u HUMAN_HINDSIGHT_RECENT "
    : "";
  const exportStep = refresh ? `${nextCommandText("export", scope)} --no-follow-up && ` : "";
  return `${exportStep}${allSessions}${reflect} --yes --no-follow-up`;
}

export async function runQuickDemo(args: DemoArgs, deps: DemoDeps = {}): Promise<number> {
  const out = deps.output ?? process.stdout;
  const write = (line: string) => out.write(`${line}\n`);
  const limit = Math.min(25, Number(args.recent ?? 25));
  const quality = parseQuality(args.quality ?? "fast");
  if (args["dry-run"]) {
    write(
      `Quick demo plan: open a private GUI, then use your coding CLI for three previews from up to ${limit} recent sessions (${quality} plan). Nothing was sent.`,
    );
    return 0;
  }
  write("Starting quick demo. Opening your private GUI...");
  const demoHome = mkdtempSync(
    path.join(deps.temporaryDirectory ?? tmpdir(), "human-hindsight-demo-"),
  );
  markQuickDemo(demoHome);
  const remote = deps.remote ?? isRemoteSession(process.env);
  let view: DemoView;
  try {
    view = await (deps.openLibrary ?? openDemoLibrary)(demoHome, remote ? REMOTE_PORT : undefined);
  } catch {
    const message = "Quick demo could not open a local port for its GUI.";
    markQuickDemo(demoHome, message);
    write(message);
    write(`Reopen the preview with ${nextCommandText("gui", { home: demoHome })}`);
    write(`For the full reflection, run:\n  ${fullRunCommand(args, false)}`);
    return 1;
  }
  write(`Quick demo GUI: ${view.address}`);
  let browserOpened: Promise<unknown> | undefined;
  if (remote) {
    write("Open the link on your laptop after forwarding the port:");
    for (const line of forwardingLines(Number(new URL(view.address).port), process.env))
      write(line);
  } else {
    browserOpened = openGuiAddress(demoHome, view.address, deps.openBrowser).opened.then(
      (opened) => {
        write(opened ? "Opened in your browser." : "Open the GUI link above in your browser.");
      },
    );
  }

  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const status = (message: string) => {
    write(message);
    view.update({ kind: "status", message });
  };
  let refresh = false;
  let reason = "";
  const populated = new Set<Tab>();
  try {
    status(
      `Finding up to ${limit} recent sessions. The demo sends bounded excerpts of your messages to your coding CLI's provider.`,
    );
    const prepared = await (deps.prepare ?? prepareQuickDemoInputs)({
      demoHome,
      paths: resolvePaths(args),
      source: args.source,
      project: args.project ?? process.env.HUMAN_HINDSIGHT_PROJECT,
      limit,
      signal: abort.signal,
      onProgress: (read, selected) => {
        if (read === 0 || read === 1 || read % 5 === 0 || read === selected)
          status(`Reading recent sessions: ${read} of ${selected}.`);
      },
    });
    refresh = prepared.exported > 0 && !prepared.fromExports;
    write(
      `Prepared ${counted(prepared.exported, "session")} from ${prepared.selected} selected. ${prepared.truncated} shortened, ${prepared.skipped} skipped (${prepared.readErrors} unreadable).`,
    );
    if (!prepared.exported) {
      reason = "No readable human messages were found.";
    } else if (!abort.signal.aborted) {
      status(
        "Preparing Preferences, Prompts and Subagents. Each tab updates as its preview arrives.",
      );
      const result = await (deps.preview ?? runQuickDemoPreview)({
        home: demoHome,
        output: out,
        runner: args.runner,
        model: args.model,
        authorModel: args["author-model"],
        quality,
        signal: abort.signal,
        onCoverage: (coverage) =>
          write(
            `Preview input: ${counted(coverage.sessions, "session")}, ${coverage.includedCharacters.toLocaleString("en-US")} of ${counted(coverage.inputCharacters, "character")} in the prepared excerpts. ${coverage.truncatedSessions} shortened across preparation and prompt budgeting.`,
          ),
        onTab: (tab, cards) => {
          if (abort.signal.aborted) return;
          if (cards.length) {
            saveQuickDemoCards(demoHome, tab, cards);
            populated.add(tab);
          }
          status(
            cards.length
              ? `${tabNames[tab]} ready with ${counted(cards.length, "source-backed result")}.`
              : `${tabNames[tab]} shows the fictional example. No source-backed result was available.`,
          );
        },
      });
      reason = [...new Set(Object.values(result.errors))].filter(Boolean).join(" ");
    }
  } catch {
    reason = "The recent history or its preview could not be read. Finished tabs are available.";
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }

  await browserOpened;
  const fallback = TABS.filter((tab) => !populated.has(tab)).map((tab) => tabNames[tab]);
  const outcome = [
    abort.signal.aborted ? "Quick demo interrupted." : "Quick demo complete.",
    abort.signal.aborted ? "" : reason,
    `${populated.size} of 3 tabs have results from your history.`,
    fallback.length ? `Fictional examples are shown in ${fallback.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  try {
    markQuickDemo(demoHome, outcome);
  } catch {
    write("Could not save the closing message to disk.");
  } finally {
    view.update({ kind: "status", message: outcome });
    view.update({ kind: "finished" });
  }
  write(`\n${outcome}`);
  write(
    view.foreground
      ? "Keep this terminal open to browse the GUI. Press Ctrl+C when finished."
      : "The GUI link stays open for 30 minutes after this command exits.",
  );
  write(
    `For the full, deeper reflection across your history, run:\n  ${fullRunCommand(args, refresh)}`,
  );
  return abort.signal.aborted ? 130 : 0;
}
