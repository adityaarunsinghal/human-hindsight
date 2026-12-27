import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ManifestEntry } from "../src/commands/export.js";
import { exportMessages } from "../src/core/preference-evidence.js";
import { prepareQuickDemoInputs, QUICK_DEMO_EXPORT_CHARS } from "../src/core/quick-demo-inputs.js";
import { PREVIEW_GAP } from "../src/sources/preview.js";

let root: string;
let demoHome: string;
let paths: {
  home: string;
  claudeDir: string;
  codexDir: string;
  kiroDir: string;
  kirocrewDir: string;
  opencodeDir: string;
  opencodeDb: string;
};
const stamp = (index: number) => new Date(Date.UTC(2026, 9, 1, 0, index));
const jsonLine = (value: unknown) => `${JSON.stringify(value)}\n`;
const human = (text: string, i = 0) => ({
  type: "user",
  timestamp: stamp(i).toISOString(),
  message: { content: text },
});
function write(file: string, text: string, index = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.utimesSync(file, stamp(index), stamp(index));
}
const claudeFile = (id: string) =>
  path.join(paths.claudeDir, "projects", "-tmp-alpha", `${id}.jsonl`);
const exported = () =>
  JSON.parse(
    fs.readFileSync(path.join(demoHome, "exports", "manifest.json"), "utf8"),
  ) as ManifestEntry[];
const markdown = (row: ManifestEntry) =>
  fs.readFileSync(path.join(demoHome, "exports", row.export), "utf8");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "hindsight-demo-inputs-"));
  demoHome = path.join(root, "preview");
  paths = {
    home: path.join(root, "library"),
    claudeDir: path.join(root, "claude"),
    codexDir: path.join(root, "codex"),
    kiroDir: path.join(root, "kiro"),
    kirocrewDir: path.join(root, "crew"),
    opencodeDir: path.join(root, "opencode"),
    opencodeDb: path.join(root, "opencode.db"),
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it("chooses at most the 25 most recently active eligible sessions globally", async () => {
  for (let i = 0; i < 30; i++) {
    if (i % 2 === 0) write(claudeFile(`unit-${i}`), jsonLine(human(`Human task ${i}`, i)), i);
    else {
      const file = path.join(paths.codexDir, "sessions", `rollout-unit-${i}.jsonl`);
      write(
        file,
        jsonLine({ type: "session_meta", payload: { id: `unit-${i}`, cwd: "/tmp/beta" } }) +
          jsonLine({
            type: "event_msg",
            timestamp: stamp(i).toISOString(),
            payload: { type: "user_message", message: `Human task ${i}` },
          }),
        i,
      );
    }
  }
  write(
    path.join(paths.codexDir, "sessions", "rollout-internal.jsonl"),
    jsonLine({ type: "session_meta", payload: { id: "internal", source: "subagent" } }) +
      jsonLine({ type: "event_msg", payload: { type: "user_message", message: "Generated task" } }),
    35,
  );
  write(path.join(paths.home, "exports", "keep.md"), "Reviewed material");
  const onProgress = vi.fn();
  expect(await prepareQuickDemoInputs({ demoHome, paths, limit: 50, onProgress })).toMatchObject({
    selected: 25,
    exported: 25,
    truncated: 0,
    skipped: 0,
    fromExports: false,
  });
  expect(
    exported()
      .map((row) => row.sessionId)
      .sort(),
  ).toEqual(Array.from({ length: 25 }, (_, i) => `unit-${i + 5}`).sort());
  expect(onProgress.mock.calls[0]).toEqual([0, 25]);
  expect(onProgress.mock.calls.at(-1)).toEqual([25, 25]);
  expect(fs.readFileSync(path.join(paths.home, "exports", "keep.md"), "utf8")).toBe(
    "Reviewed material",
  );
});

it("preserves real first and last turns, bounds a giant individual turn, and omits machine text", async () => {
  const huge = `Initial request 🥕 ${'fixture words with "quotes"\n'.repeat(100_000)} ending instruction 🥕.`;
  write(claudeFile("giant"), jsonLine(human(huge)));
  const many = Array.from({ length: 45 }, (_, i) =>
    jsonLine(human(`Turn ${i} retained if at an edge.`, i)),
  ).join("");
  write(claudeFile("many"), many);
  const machine = jsonLine({
    type: "assistant",
    message: { content: "MACHINE WORDS ".repeat(200_000) },
  });
  write(
    claudeFile("mixed"),
    jsonLine(human("Please build the sample.")) + machine + jsonLine(human("That solves it.", 3)),
  );
  const stats = await prepareQuickDemoInputs({ demoHome, paths, source: "claude" });
  expect(stats).toMatchObject({ exported: 3, truncated: 3, readErrors: 0 });
  for (const row of exported()) {
    const body = markdown(row);
    expect(body).not.toContain("MACHINE WORDS");
    expect(body).toContain("     preview: excerpt\n");
    expect(body.length).toBeLessThanOrEqual(QUICK_DEMO_EXPORT_CHARS);
    const parsed = exportMessages(row.export, body);
    expect(parsed).toHaveLength(row.messages);
    if (row.sessionId === "giant") {
      expect(parsed[0]?.text).toMatch(/^Initial request 🥕 /);
      expect(parsed[0]?.text).toContain(PREVIEW_GAP);
      expect(parsed[0]?.text).toMatch(/ ending instruction 🥕\.$/);
      expect(body).not.toContain("�");
    }
    if (row.sessionId === "many") {
      expect(row.messages).toBe(12);
      expect(body).toContain("Turn 0 retained");
      expect(body).not.toContain("Turn 20 retained");
      expect(body).toContain("Turn 44 retained");
    }
    if (row.sessionId === "mixed")
      expect(parsed.map((m) => m.text)).toEqual(["Please build the sample.", "That solves it."]);
  }
});

it("never joins partial records into an invented human message", async () => {
  const lines =
    jsonLine(human("head")) +
    jsonLine(human("first fragment ".repeat(46_000))) +
    jsonLine({
      type: "assistant",
      message: { content: "UNRELATED MACHINE FRAGMENT ".repeat(34_000) },
    }) +
    jsonLine(human("tail", 1));
  write(claudeFile("cut"), lines);
  await prepareQuickDemoInputs({ demoHome, paths });
  const [row] = exported();
  expect(row).toBeDefined();
  expect(row && exportMessages(row.export, markdown(row)).map((m) => m.text)).toEqual([
    "head",
    "tail",
  ]);
});

it("reads both Kiro formats and Crew independently and filters automation", async () => {
  write(
    path.join(paths.kiroDir, "sessions/cli/v2.jsonl"),
    jsonLine({
      version: "v1",
      kind: "Prompt",
      data: { content: [{ kind: "text", data: "v2 request" }] },
    }),
  );
  write(
    path.join(paths.kiroDir, "sessions/cli/child.jsonl"),
    jsonLine({
      version: "v1",
      kind: "Prompt",
      data: { content: [{ kind: "text", data: "excluded" }] },
    }),
  );
  write(
    path.join(paths.kiroDir, "sessions/cli/child.json"),
    JSON.stringify({ parent_session_id: "fork" }),
  );
  write(
    path.join(paths.kiroDir, "sessions/workspace/sess_v3/messages.jsonl"),
    jsonLine({
      id: "m",
      timestamp: stamp(2).toISOString(),
      payload: { type: "user", content: "v3 request" },
    }),
  );
  write(
    path.join(paths.kirocrewDir, "sessions/dashboard_chat-unit.jsonl"),
    jsonLine({ role: "user", content: "Crew request", ts: stamp(3).toISOString() }),
  );
  write(
    path.join(paths.kirocrewDir, "sessions/cron_unit.jsonl"),
    jsonLine({ role: "user", content: "task generated by cron" }),
  );
  expect(await prepareQuickDemoInputs({ demoHome, paths })).toMatchObject({
    selected: 3,
    exported: 3,
  });
  expect(
    exported()
      .map((row) => row.origin)
      .sort(),
  ).toEqual(["kiro", "kiro", "kirocrew"]);
});

it("applies OpenCode ordering, revert boundaries and synthetic exclusions before exporting", async () => {
  const db = new DatabaseSync(paths.opencodeDb);
  try {
    db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT,time_updated INTEGER,revert TEXT);
      CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT,time_created INTEGER);
      CREATE TABLE part(id TEXT PRIMARY KEY,session_id TEXT,message_id TEXT,data TEXT);
      CREATE TABLE session_v2(id TEXT PRIMARY KEY,directory TEXT,time_updated INTEGER,revert TEXT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,seq INTEGER,type TEXT,data TEXT,time_created INTEGER);`);
    db.prepare("INSERT INTO session VALUES(?, ?, ?, ?)").run("v1", "/work/example", 120, null);
    db.prepare("INSERT INTO message VALUES(?,?,?,?)").run(
      "m1",
      "v1",
      JSON.stringify({ role: "user" }),
      1,
    );
    for (const [id, value] of [
      ["a", { type: "text", text: `v1 human start ${"x".repeat(400_000)} v1 human end` }],
      ["b", { type: "text", synthetic: true, text: "GENERATED ".repeat(40_000) }],
    ] as const)
      db.prepare("INSERT INTO part VALUES(?,?,?,?)").run(id, "v1", "m1", JSON.stringify(value));
    db.prepare("INSERT INTO session_v2 VALUES(?,?,?,?)").run(
      "v2",
      "/work/example",
      140,
      JSON.stringify({ messageID: "29" }),
    );
    for (let i = 0; i < 31; i++) {
      db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?,?)").run(
        String(i),
        "v2",
        i,
        "user",
        JSON.stringify({ text: `OpenCode request ${i}.` }),
        i,
      );
    }
  } finally {
    db.close();
  }
  const root = path.join(paths.opencodeDir, "storage");
  write(
    path.join(root, "session/example/json1.json"),
    JSON.stringify({ id: "json1", directory: "/work/example" }),
  );
  write(path.join(root, "message/json1/mj1.json"), JSON.stringify({ id: "mj1", role: "user" }));
  write(
    path.join(root, "part/mj1/p1.json"),
    JSON.stringify({ id: "p1", type: "text", text: "Legacy human request." }),
  );
  expect(await prepareQuickDemoInputs({ demoHome, paths, source: "opencode" })).toMatchObject({
    selected: 3,
    exported: 3,
    truncated: 2,
  });
  for (const row of exported()) {
    const body = markdown(row);
    expect(body).not.toContain("GENERATED");
    if (row.sessionId === "v1") {
      expect(body).toContain("v1 human start");
      expect(body).toContain("v1 human end");
    }
    if (row.sessionId === "v2") {
      expect(body).toContain("OpenCode request 0.");
      expect(body).toContain("OpenCode request 28.");
      expect(body).not.toContain("OpenCode request 29.");
    }
    if (row.sessionId === "json1") expect(body).toContain("Legacy human request.");
  }
});

it("selects recent saved exports when stores are absent and skips malformed or out-of-scope bodies", async () => {
  const dir = path.join(paths.home, "exports");
  const rows = Array.from({ length: 5 }, (_, i) => ({
    export: `unit${i}.md`,
    origin: "codex",
    project: "fixture",
    sessionId: `unit-${i}`,
    source: `/old/synthetic/unit${i}.jsonl`,
    messages: 1,
    first_ts: stamp(i).toISOString(),
    last_ts: stamp(i).toISOString(),
  }));
  for (const [i, row] of rows.entries()) {
    const text =
      i === 4 ? `A human opening ${"x".repeat(1_200_000)} and ending.` : `Human task ${i}.`;
    write(
      path.join(dir, row.export),
      i === 3
        ? '{"role":"assistant","text":"generated"}'
        : `<!-- source: ${row.source}\n     messages: 1 -->\n\n### ${row.first_ts}\n\n${text}\n`,
    );
  }
  write(path.join(dir, "manifest.json"), JSON.stringify(rows));
  expect(await prepareQuickDemoInputs({ demoHome, paths, source: "codex", limit: 2 })).toEqual({
    selected: 2,
    exported: 1,
    readErrors: 1,
    skipped: 1,
    truncated: 1,
    fromExports: true,
  });
  const [row] = exported();
  const text = row && markdown(row);
  expect(text).toContain("A human opening");
  expect(text).toContain("and ending.");
  expect(text?.length).toBeLessThanOrEqual(QUICK_DEMO_EXPORT_CHARS);
});

it("stops between selected sessions before writing exports", async () => {
  write(claudeFile("one"), jsonLine(human("First")));
  write(claudeFile("two"), jsonLine(human("Second", 1)));
  const abort = new AbortController();
  await expect(
    prepareQuickDemoInputs({
      demoHome,
      paths,
      signal: abort.signal,
      onProgress(read) {
        if (read === 1) abort.abort();
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(fs.existsSync(path.join(demoHome, "exports"))).toBe(false);
});
