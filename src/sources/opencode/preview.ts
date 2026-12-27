import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { PREVIEW_GAP, type PreviewRecords, readPreviewRecords } from "../preview.js";
import { object } from "./extract.js";
import { type OpenCodeSession, openOpenCodeDatabase } from "./store.js";

type Row = Record<string, unknown>;

function payload(value: unknown): Row | undefined {
  try {
    return typeof value === "string" ? object(JSON.parse(value)) : undefined;
  } catch {
    return undefined;
  }
}

function edges<T>(items: T[], count: number): T[][] {
  return items.length <= 2 * count ? [items] : [items.slice(0, count), items.slice(-count)];
}

function files(dir: string): string[] {
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

/** Old JSON stores use chronological, sortable message and part IDs in their filenames. */
function legacyPreview(dir: string, session: OpenCodeSession): PreviewRecords {
  const messages = path.join(dir, "storage", "message", session.storedId);
  const names = files(messages);
  const groups = edges(names, 12);
  let truncated = groups.length > 1;
  // A selected session can have 24 messages with 8 parts apiece. Share one
  // extra scan allowance so huge individual files cannot multiply read costs.
  const limits = { edgeBytes: 16 * 1024, remainingStringScan: 16 * 1024 * 1024 };
  const read = (file: string) => {
    const sample = readPreviewRecords(file, limits);
    truncated ||= sample.truncated;
    return sample.groups.length === 1 ? payload(sample.groups[0]?.join("\n")) : undefined;
  };
  const compare = (a: Row, b: Row) =>
    Number(object(a.time)?.created ?? 0) - Number(object(b.time)?.created ?? 0) ||
    String(a.id).localeCompare(String(b.id));
  const revert = payload(session.revert)?.messageID;
  const revertedName =
    typeof revert === "string" && /^[A-Za-z0-9_-]+$/.test(revert) ? `${revert}.json` : "";
  const boundary = names.includes(revertedName)
    ? read(path.join(messages, revertedName))
    : undefined;
  if (names.includes(revertedName) && !boundary)
    throw new Error("Unreadable OpenCode revert boundary.");
  return {
    groups: groups.map((names) =>
      names
        .flatMap((name) => {
          const info = read(path.join(messages, name));
          if (!info || typeof info.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(info.id)) return [];
          if (boundary && compare(info, boundary) >= 0) return [];
          return [info];
        })
        .sort(compare)
        .map((info) => {
          const partDir = path.join(dir, "storage", "part", String(info.id));
          const samples = edges(files(partDir), 4);
          truncated ||= samples.length > 1;
          const parts = samples
            .flat()
            .map((name) => read(path.join(partDir, name)))
            .filter(Boolean);
          return JSON.stringify({ format: "v1", info, parts });
        }),
    ),
    truncated,
  };
}

/** Select chronological edges by indexed metadata. Never materialize every message/part blob. */
function databasePreview(db: DatabaseSync, session: OpenCodeSession): PreviewRecords {
  const version2 = session.format === "v2";
  const table = version2 ? "session_message" : "message";
  const order = version2 ? "seq" : "time_created";
  const source = version2 ? "session_v2" : "session";
  const hasRevert = db
    .prepare(`PRAGMA table_info(${source})`)
    .all()
    .some((r) => r.name === "revert");
  const current = db
    .prepare(`SELECT id, ${hasRevert ? "revert" : "NULL AS revert"} FROM ${source} WHERE id=?`)
    .get(session.storedId);
  if (!current) throw new Error("OpenCode session has moved");
  const revert = payload(current.revert)?.messageID;
  const boundary =
    typeof revert === "string"
      ? db
          .prepare(`SELECT ${order} AS position, id FROM ${table} WHERE session_id=? AND id=?`)
          .get(session.storedId, revert)
      : undefined;
  const where = `session_id=?${boundary ? ` AND (${order}, id) < (?, ?)` : ""}`;
  const args = boundary
    ? [session.storedId, boundary.position ?? null, boundary.id ?? null]
    : [session.storedId];
  const select = (direction: "ASC" | "DESC") =>
    db
      .prepare(
        `SELECT id, time_created, ${version2 ? "type" : "NULL AS type"} FROM ${table}
      WHERE ${where} ORDER BY ${order} ${direction}, id ${direction} LIMIT 25`,
      )
      .all(...args);
  const head = select("ASC");
  const groups =
    head.length < 25 ? [head] : [head.slice(0, 12), select("DESC").slice(0, 12).reverse()];
  let truncated = groups.length > 1;

  // SQLite bounds the returned value, including a v2 user turn or v1 text
  // part stored as one huge JSON field. Preserve the source's exclusion flags.
  const projected = (table: string) =>
    db.prepare(
      `SELECT length(CAST(data AS BLOB)) > 32768 AS cut,
     CASE WHEN length(CAST(data AS BLOB)) <= 32768 THEN data
       WHEN json_valid(data) THEN json_object(
         'role', json_extract(data, '$.role'), 'type', json_extract(data, '$.type'),
         'synthetic', json(CASE WHEN json_extract(data,'$.synthetic') THEN 'true' ELSE 'false' END),
         'ignored', json(CASE WHEN json_extract(data,'$.ignored') THEN 'true' ELSE 'false' END),
         'summary', json(CASE WHEN json_extract(data,'$.summary') THEN 'true' ELSE 'false' END),
         'text', CASE WHEN json_type(data,'$.text')='text' THEN CASE
           WHEN length(json_extract(data,'$.text')) <= 8192 THEN json_extract(data,'$.text')
           ELSE substr(json_extract(data,'$.text'), 1, 4000) || ? || substr(json_extract(data,'$.text'), -4000)
         END END) END AS data
     FROM ${table} WHERE session_id=? AND id=?`,
    );
  const messages = projected(table);
  const parts = version2 ? undefined : projected("part");
  const get = (query: ReturnType<typeof projected>, id: string) => {
    const row = query.get(PREVIEW_GAP, session.storedId, id);
    truncated ||= Boolean(row?.cut);
    return payload(row?.data);
  };
  const readParts = (messageId: string) => {
    if (!parts) return [];
    const select = (direction: "ASC" | "DESC") =>
      db
        .prepare(
          `SELECT id FROM part WHERE session_id=? AND message_id=? ORDER BY id ${direction} LIMIT 9`,
        )
        .all(session.storedId, messageId);
    const head = select("ASC");
    const rows =
      head.length < 9 ? head : [...head.slice(0, 4), ...select("DESC").slice(0, 4).reverse()];
    truncated ||= head.length >= 9;
    return rows.flatMap(({ id }) => {
      const data = get(parts, String(id));
      return data ? [{ ...data, id }] : [];
    });
  };
  return {
    groups: groups.map((rows) =>
      rows.flatMap((row) => {
        const data = get(messages, String(row.id));
        if (!data) return [];
        const info = { ...data, id: row.id, ...(version2 ? { type: row.type } : {}) };
        return [
          JSON.stringify({
            format: session.format,
            info,
            time: row.time_created,
            ...(version2 ? {} : { parts: readParts(String(row.id)) }),
          }),
        ];
      }),
    ),
    truncated,
  };
}

export function readOpenCodePreview(dir: string, session: OpenCodeSession): PreviewRecords {
  if (session.format === "json") return legacyPreview(dir, session);
  const db = openOpenCodeDatabase(session.path);
  try {
    db.exec("BEGIN");
    return databasePreview(db, session);
  } finally {
    db.close();
  }
}
