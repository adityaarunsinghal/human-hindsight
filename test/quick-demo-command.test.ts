import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runQuickDemo } from "../src/commands/quick-demo.js";
import type { BatchUpdate } from "../src/gui/live-batches.js";
import { readQuickDemo, readQuickDemoCards } from "../src/gui/quick-demo-home.js";
import { fakeOutput } from "./support/tty.js";

describe("quick demo from the bare command", () => {
  let dir: string;
  let data: string;
  let events: BatchUpdate[];
  const address = "http://127.0.0.1:4317/#preferences&token=fixture";
  const openLibrary = async (home: string) => {
    data = home;
    expect(readQuickDemo(home)).toBeDefined();
    return { address, update: (event: BatchUpdate) => events.push(event) };
  };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "quick-demo-command-test-"));
    events = [];
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("opens and prints the link before preparing input, publishes tabs as they finish, then points outside the preview", async () => {
    const output = fakeOutput();
    const normal = path.join(dir, "regular library");
    const card = {
      title: "Check invoices",
      body: "Read both entries.",
      source: "invoice.md",
      quote: "Read both entries.",
    };
    const code = await runQuickDemo(
      { home: normal, recent: "100" },
      {
        output,
        temporaryDirectory: dir,
        openLibrary,
        remote: false,
        openBrowser: async (file) => {
          expect(fs.readFileSync(file, "utf8")).toContain("token=fixture");
          expect(file).not.toContain("token=");
          return true;
        },
        prepare: async ({ demoHome, paths, limit }) => {
          expect(output.text()).toContain(address);
          expect(demoHome).toBe(data);
          expect(paths.home).toBe(normal);
          expect(limit).toBe(25);
          return {
            selected: 25,
            exported: 24,
            skipped: 1,
            truncated: 1,
            readErrors: 1,
            fromExports: false,
          };
        },
        preview: async ({ home, quality, onTab }) => {
          expect(quality).toBe("fast");
          onTab("prompts", [card]);
          expect(readQuickDemoCards(home)).toEqual({ prompts: [card] });
          onTab("preferences", [card]);
          onTab("subagents", []);
          return {
            coverage: {
              sessions: 24,
              skippedSessions: 0,
              truncatedSessions: 1,
              inputCharacters: 100,
              includedCharacters: 90,
              maxPromptCharacters: 22_000,
            },
            errors: { subagents: "No quotations were verified." },
          };
        },
      },
    );
    expect(code).toBe(0);
    expect(events.at(-1)).toEqual({ kind: "finished" });
    expect(readQuickDemo(data)?.message).toContain("2 of 3 tabs");
    const text = output.text();
    expect(text).toContain("Fictional examples are shown in Subagents.");
    expect(text.indexOf("Prompts ready")).toBeLessThan(text.indexOf("Preferences ready"));
    const command = text.split("For the full, deeper reflection")[1] ?? "";
    expect(command).toContain("human-hindsight export");
    expect(command).toContain("human-hindsight reflect");
    expect(command).toContain("--subagents");
    expect(command).toContain("--quality=best");
    expect(command).toContain(normal);
    expect(command).not.toContain(data);
    expect(command).not.toContain("--recent");
    expect(fs.existsSync(normal)).toBe(false);
  });

  it("finishes with three labeled examples on an empty machine without contacting a provider", async () => {
    const output = fakeOutput();
    const preview = vi.fn();
    const openBrowser = vi.fn();
    expect(
      await runQuickDemo(
        {},
        {
          output,
          temporaryDirectory: dir,
          openLibrary,
          remote: true,
          preview,
          openBrowser,
          prepare: async () => ({
            selected: 0,
            exported: 0,
            skipped: 0,
            truncated: 0,
            readErrors: 0,
            fromExports: false,
          }),
        },
      ),
    ).toBe(0);
    expect(preview).not.toHaveBeenCalled();
    expect(openBrowser).not.toHaveBeenCalled();
    expect(output.text()).toContain("ssh -N");
    expect(readQuickDemo(data)?.message).toContain("0 of 3 tabs");
    expect(output.text()).toContain("No readable human messages");
    expect(output.text()).not.toContain("human-hindsight export");
  });

  it("honors --dry-run before opening a browser, touching history or starting a runner", async () => {
    const output = fakeOutput();
    const open = vi.fn();
    expect(await runQuickDemo({ "dry-run": true }, { output, openLibrary: open })).toBe(0);
    expect(open).not.toHaveBeenCalled();
    expect(output.text()).toContain("Nothing was sent.");
  });
});
