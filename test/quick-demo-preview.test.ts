import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DemoTab, runQuickDemoPreview } from "../src/core/quick-demo-preview.js";
import { renderExport } from "../src/core/render.js";
import { toJsonSchema } from "../src/distill/schemas.js";
import {
  AgentRunnerError,
  correctiveNote,
  DISTILL_SYSTEM,
  defaultIo,
  embedSchema,
  TOOL_BAN_LINE,
} from "../src/runners/shared.js";
import type { AgentRunner, RunnerName, RunOptions } from "../src/runners/types.js";
import { KIRO_DISTILL_SENTINEL } from "../src/sources/kiro/extract.js";
import { PREVIEW_GAP } from "../src/sources/preview.js";
import { claudeEnvelope, spawnResult } from "./support/runner-io.js";
import { fakeOutput } from "./support/tty.js";

let home: string;
const file = (name: string) => path.join(home, "exports", name);
const timestamp = "2026-01-01T00:00:00.000Z";
const fixture = "Please show a short example before explaining the code.";
function session(name: string, messages: string[], last = timestamp) {
  const sourcePath = `/synthetic/private-fixture/${name}.jsonl`;
  fs.writeFileSync(
    file(name),
    renderExport({
      project: "synthetic",
      sessionId: "synthetic",
      sourcePath,
      drops: [],
      badLines: 0,
      dedupeDropped: 0,
      firstTs: last,
      lastTs: last,
      messages: messages.map((text, index) => ({ text, timestamp: last, index })),
    }),
  );
  return { export: name, source: sourcePath, last_ts: last };
}
const manifest = (entries: unknown[]) =>
  fs.writeFileSync(file("manifest.json"), JSON.stringify(entries));
function deferred<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function fake(name: RunnerName, response: (opts: RunOptions<unknown>) => unknown): AgentRunner {
  return {
    name,
    installHint: "",
    acceptsEffort: () => true,
    listModels: async () => ({
      ids: name === "codex" ? ["gpt-6-terra"] : ["sonnet", "opus"],
      source: "catalog",
    }),
    run: async <T>(opts: RunOptions<T>) => opts.schema.parse(await response(opts)),
  };
}
function request(options: RunOptions<unknown>) {
  const tab = options.prompt.match(/^Quick demo: (prompts|preferences|subagents)/)?.[1] as DemoTab;
  const evidence = options.prompt.split("Human excerpts (JSON lines):\n")[1] ?? "";
  const rows = evidence
    .split("\n")
    .map((line) => JSON.parse(line) as { source: string; excerpts: string[] });
  return { tab, evidence, rows };
}
const card = (source = "S1", quote = fixture) => ({
  source,
  quote,
  title: "Show an example first",
  body: "Start with a short example of the code in use.",
});
const preview = (
  runners: AgentRunner[],
  options: Partial<Parameters<typeof runQuickDemoPreview>[0]> = {},
) =>
  runQuickDemoPreview({
    home,
    output: fakeOutput(),
    env: {},
    runners,
    onTab: () => {},
    ...options,
  });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "hh-demo-preview-test-"));
  fs.mkdirSync(path.join(home, "exports"));
  manifest([session("example.md", [fixture])]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("the three quick demo requests", () => {
  it("sends the same human excerpts in parallel, validates each quote, and publishes a tab without waiting for its siblings", async () => {
    const second = "Use the short release checklist for publishing packages.";
    manifest([session("example.md", [fixture]), session("second.md", [second])]);
    fs.writeFileSync(file("outcomes.json"), "Synthetic assistant response in an ancillary index");
    const started = deferred<void>();
    const slow = deferred<void>();
    const whenPreferencesSaved = deferred<void>();
    const calls: RunOptions<unknown>[] = [];
    const onTab = vi.fn((tab: DemoTab) => {
      if (tab === "preferences") whenPreferencesSaved.release();
    });
    const runner = fake("claude", async (opts) => {
      const { tab } = request(opts);
      calls.push(opts);
      if (calls.length === 3) started.release();
      if (tab === "prompts") {
        await slow.promise;
        return { cards: [card()] };
      }
      if (tab === "subagents") throw new AgentRunnerError("timeout", "PRIVATE CLI OUTPUT");
      return {
        cards: [card("S1", second), card("S3"), card("S1", "Made-up quote"), card(), card()],
      };
    });
    runner.finalize = vi.fn(async () => {});
    const codex = fake("codex", () => {
      throw new Error("Claude should be first");
    });
    const result = preview([codex, runner], { onTab });
    await Promise.all([started.promise, whenPreferencesSaved.promise]);
    expect(onTab).toHaveBeenCalledWith("preferences", [{ ...card(), source: "example.md" }]);
    expect(onTab).not.toHaveBeenCalledWith("prompts", expect.anything());
    expect(runner.finalize).not.toHaveBeenCalled();
    slow.release();
    const { coverage, errors } = await result;
    expect(errors).toEqual({ subagents: "The preview request timed out." });
    expect(coverage).toMatchObject({
      sessions: 2,
      truncatedSessions: 0,
      includedCharacters: fixture.length + second.length,
    });
    expect(new Set(calls.map((opts) => request(opts).evidence)).size).toBe(1);
    for (const options of calls) {
      expect(options).toMatchObject({ model: "sonnet", effort: "low", disableTools: true });
      expect(options.prompt).not.toMatch(
        /private-fixture|2026-01-01|example\.md|outcomes|assistant response/,
      );
    }
    expect(onTab).toHaveBeenCalledTimes(3);
    expect(runner.finalize).toHaveBeenCalledOnce();
  });

  it("measures the complete JSON-framed budget for the newest 25, keeping both ends of every long Unicode passage", async () => {
    const long = '🥑\\"\n'.repeat(2_500);
    const entries = Array.from({ length: 27 }, (_, i) =>
      session(
        `demo-${i}.md`,
        [`BEGIN-${i}-${long}-END-${i}`],
        `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
      ),
    );
    manifest(entries);
    const inputs: string[] = [];
    const runner = fake("claude", (opts) => {
      const { rows, evidence } = request(opts);
      const wrapped =
        DISTILL_SYSTEM +
        embedSchema(
          `${KIRO_DISTILL_SENTINEL}\n${opts.prompt}${TOOL_BAN_LINE.kiro}`,
          JSON.stringify(toJsonSchema(opts.schema)),
        );
      expect(wrapped.length).toBeLessThanOrEqual(22_000);
      inputs.push(evidence);
      expect(rows).toHaveLength(25);
      for (const [index, row] of rows.entries()) {
        expect(row.excerpts[0]?.startsWith(`BEGIN-${26 - index}-`)).toBe(true);
        expect(row.excerpts.at(-1)?.endsWith(`-END-${26 - index}`)).toBe(true);
        expect(row.excerpts.every((text) => Buffer.from(text).toString("utf8") === text)).toBe(
          true,
        );
      }
      return { cards: [] };
    });
    const { coverage, errors } = await preview([runner]);
    expect(errors).toEqual({});
    expect(inputs).toHaveLength(3);
    expect(new Set(inputs).size).toBe(1);
    expect(coverage).toMatchObject({
      sessions: 25,
      skippedSessions: 0,
      truncatedSessions: 25,
      maxPromptCharacters: 22_000,
    });
    expect(coverage.inputCharacters).toBeGreaterThan(coverage.includedCharacters);
    const humanCharacters = inputs[0]
      ?.split("\n")
      .flatMap((line) => JSON.parse(line).excerpts as string[])
      .reduce((n, s) => n + s.length, 0);
    expect(coverage.includedCharacters).toBe(humanCharacters);
  });

  it("leaves source headers, gap markers and corrupt or missing files out of the evidence", async () => {
    const clipped = session("clipped.md", [`First human words${PREVIEW_GAP}Last human words`]);
    fs.writeFileSync(
      file("broken.md"),
      '{"role":"assistant","content":"malformed synthetic demo export"}',
    );
    fs.symlinkSync(file("clipped.md"), file("linked.md"));
    manifest([
      clipped,
      { export: "../outside.md" },
      { export: "broken.md" },
      null,
      { export: "missing.md" },
      { export: "linked.md" },
    ]);
    const onTab = vi.fn();
    const runner = fake("codex", (opts) => {
      expect(request(opts).rows).toEqual([
        { source: "S1", excerpts: ["First human words", "Last human words"] },
      ]);
      return {
        cards: [
          card("S1", PREVIEW_GAP),
          card("S1", "wordsLast"),
          card("S1", "malformed synthetic"),
          card("S1", "Last human words"),
        ],
      };
    });
    const result = await preview([runner], { onTab });
    expect(result.errors).toEqual({});
    expect(result.coverage).toMatchObject({
      sessions: 1,
      skippedSessions: 5,
      truncatedSessions: 1,
    });
    for (const [, cards] of onTab.mock.calls)
      expect(cards).toEqual([{ ...card("clipped.md", "Last human words") }]);
  });

  it("moves to the next ready CLI on a sign-in error and respects explicit runner and model pins", async () => {
    const signedOut = fake("claude", () => {
      throw new AgentRunnerError("sign-in", "RAW PRIVATE ERROR");
    });
    const requests = vi.fn((_: RunOptions<unknown>) => ({ cards: [card()] }));
    const codex = fake("codex", requests);
    const output = fakeOutput();
    expect((await preview([signedOut, codex], { output })).errors).toEqual({});
    expect(requests).toHaveBeenCalledTimes(3);
    expect(output.text()).toContain("Continuing with Codex");
    expect(output.text()).not.toContain("RAW PRIVATE ERROR");
    requests.mockClear();
    await preview([signedOut, codex], {
      runner: "codex",
      model: "custom-model",
      authorModel: "custom-writer",
      proposeModel: "custom-role",
      env: { HUMAN_HINDSIGHT_RUNNER: "claude", HUMAN_HINDSIGHT_MODEL: "ambient" },
    });
    expect(
      Object.fromEntries(requests.mock.calls.map(([opts]) => [request(opts).tab, opts.model])),
    ).toEqual({ preferences: "custom-model", prompts: "custom-writer", subagents: "custom-role" });
    expect(requests.mock.calls.every(([opts]) => opts.effort === undefined)).toBe(true);
    requests.mockClear();
    const { errors } = await preview([signedOut, codex], {
      env: { HUMAN_HINDSIGHT_RUNNER: "claude" },
    });
    expect(requests).not.toHaveBeenCalled();
    expect(Object.keys(errors)).toHaveLength(3);
    expect(JSON.stringify(errors)).not.toContain("RAW PRIVATE ERROR");
  });

  it("ends a stalled discovery at the deadline and starts no late model calls", async () => {
    vi.useFakeTimers();
    const preflight = deferred<void>();
    const call = vi.fn(() => ({ cards: [card()] }));
    const runner = fake("claude", call);
    runner.preflight = () => preflight.promise;
    const onTab = vi.fn();
    const result = preview([runner], { timeoutMs: 100, onTab });
    await vi.advanceTimersByTimeAsync(100);
    expect(Object.values((await result).errors)).toEqual(
      Array(3).fill("The quick demo reached its time limit."),
    );
    preflight.release();
    await vi.advanceTimersByTimeAsync(10);
    expect(call).not.toHaveBeenCalled();
    expect(onTab).toHaveBeenCalledTimes(3);
  });

  it("interrupts pending requests and finalizes the runner while preserving an already delivered tab", async () => {
    const saved = deferred<void>();
    const controller = new AbortController();
    const runner = fake("claude", async (opts) => {
      if (request(opts).tab === "preferences") return { cards: [card()] };
      await new Promise<void>((resolve) =>
        opts.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { cards: [card()] }; // A result that lands after the stop is discarded.
    });
    runner.finalize = vi.fn(async () => {});
    const onTab = vi.fn((tab: DemoTab) => {
      if (tab === "preferences") saved.release();
    });
    const result = preview([runner], { signal: controller.signal, onTab });
    await saved.promise;
    controller.abort();
    expect((await result).errors).toEqual({
      prompts: "The quick demo was stopped.",
      subagents: "The quick demo was stopped.",
    });
    expect(onTab).toHaveBeenCalledTimes(3);
    expect(onTab).toHaveBeenCalledWith("preferences", [{ ...card(), source: "example.md" }]);
    expect(runner.finalize).toHaveBeenCalledOnce();
  });
});

// Exercise each production adapter all the way to its subprocess boundary. Its
// schema may travel via argv, a private schema file, or as part of stdin itself.
describe("quick demo wire request size", () => {
  it.each([
    "claude",
    "codex",
    "kiro",
    "opencode",
  ] as const)("keeps full excerpts on %s, including a corrective retry", async (name) => {
    manifest([session("large.md", [`${fixture} ${"🦋".repeat(20_000)} original ending`])]);
    const binary = name === "kiro" ? "kiro-cli" : name;
    const counts = new Map<string, number>();
    const sizes: number[] = [];
    const originalInputs = new Map<string, string>();
    const help = {
      claude:
        "--tools --json-schema --output-format --safe-mode --system-prompt --strict-mcp-config --mcp-config --settings --disable-slash-commands --no-chrome --no-session-persistence",
      codex:
        "--json --ephemeral --sandbox --output-schema --output-last-message --skip-git-repo-check --color --model --config",
      kiro: "--no-interactive --agent --model",
      opencode: "--format --agent --title --pure",
    };
    vi.spyOn(defaultIo, "which").mockImplementation((bin) =>
      bin === binary ? `/fake/${binary}` : null,
    );
    vi.spyOn(defaultIo, "spawn").mockImplementation(async (_bin, args, opts) => {
      if (args.includes("--version"))
        return spawnResult({ stdout: name === "opencode" ? "1.19.4" : "2.12.1" });
      if (args.includes("--help")) return spawnResult({ stdout: help[name] });
      if (!opts.input) return spawnResult({ stdout: "[]" }); // Model inventory, MCP inventory and scratch cleanup.

      const tab = opts.input.match(/^Quick demo: (prompts|preferences|subagents)/m)?.[1];
      if (!tab) throw new Error("Missing demo tab");
      const n = (counts.get(tab) ?? 0) + 1;
      counts.set(tab, n);
      const flagValue = (flag: string) => args[args.indexOf(flag) + 1] as string;
      const schema = args.includes("--json-schema")
        ? flagValue("--json-schema")
        : args.includes("--output-schema")
          ? fs.readFileSync(flagValue("--output-schema"), "utf8")
          : "";
      sizes.push(opts.input.length + DISTILL_SYSTEM.length + schema.length);
      if (n === 1) originalInputs.set(tab, opts.input);
      else
        expect(opts.input).toBe(
          originalInputs.get(tab) + correctiveNote("invalid structured answer"),
        );
      // Many independent Zod issues generate a corrective diagnostic longer
      // than the entire prompt ceiling. The generic retry keeps the exact input.
      const answer = n === 1 ? { cards: Array(250).fill({}) } : { cards: [card()] };
      const body = JSON.stringify(answer);
      if (name === "codex") {
        fs.writeFileSync(flagValue("--output-last-message"), body);
        return spawnResult();
      }
      if (name === "claude") return spawnResult({ stdout: claudeEnvelope(answer) });
      if (name === "opencode")
        return spawnResult({
          stdout: JSON.stringify({
            type: "text",
            part: { id: "part", messageID: "msg", text: body },
          }),
        });
      return spawnResult({ stdout: body });
    });
    const onTab = vi.fn();
    const result = await runQuickDemoPreview({
      home,
      output: fakeOutput(),
      env: {},
      runner: name,
      onTab,
    });
    expect(result.errors).toEqual({});
    expect([...counts.values()]).toEqual([2, 2, 2]);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(22_000);
    expect(Math.min(...sizes)).toBeGreaterThan(21_000);
    for (const [, cards] of onTab.mock.calls)
      expect(cards).toEqual([{ ...card(), source: "large.md" }]);
  });
});
