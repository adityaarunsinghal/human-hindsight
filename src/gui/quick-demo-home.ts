import fs from "node:fs";
import path from "node:path";
import { atomicWriteFilePrivate } from "../core/fsutil.js";
import { TABS, type Tab } from "./landing.js";

export const quickDemoFile = (home: string) => path.join(home, "runtime", "quick-demo.json");
export const quickDemoCardsFile = (home: string, tab: Tab) =>
  path.join(home, "runtime", `quick-demo-${tab}.json`);

export interface QuickDemoCard {
  title: string;
  body: string;
  source: string;
  quote: string;
}

type DemoCards = Partial<Record<Tab, QuickDemoCard[]>>;

/** Each call publishes one tab independently, as soon as its quotations have been checked. */
export function saveQuickDemoCards(home: string, tab: Tab, cards: QuickDemoCard[]): void {
  atomicWriteFilePrivate(quickDemoCardsFile(home, tab), JSON.stringify(cards));
}

/** A damaged preview must leave the other tabs and the standard saved library readable. */
export function readQuickDemoCards(home: string): DemoCards {
  const tabs: DemoCards = {};
  for (const tab of TABS) {
    try {
      const cards = JSON.parse(fs.readFileSync(quickDemoCardsFile(home, tab), "utf8"));
      if (Array.isArray(cards)) {
        tabs[tab] = cards.filter((card) =>
          [card?.title, card?.body, card?.source, card?.quote].every(
            (value) => typeof value === "string" && value.trim().length > 0,
          ),
        );
      }
    } catch {
      // Missing when the model hasn't produced results for this tab.
    }
  }
  return tabs;
}

/** The dedicated demo home keeps its examples and final outcome when reopened. */
export function markQuickDemo(home: string, message?: string): void {
  atomicWriteFilePrivate(quickDemoFile(home), JSON.stringify({ version: 1, message }));
}

export function readQuickDemo(home: string): { message?: string } | undefined {
  try {
    const saved = JSON.parse(fs.readFileSync(quickDemoFile(home), "utf8"));
    if (saved?.version === 1)
      return typeof saved.message === "string" ? { message: saved.message } : {};
  } catch {
    // Ordinary libraries have no demo marker.
  }
  return undefined;
}
