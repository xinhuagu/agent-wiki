/**
 * How far a page can be trusted, as the graph shows it. Read from the page's frontmatter
 * and from the indexes agent-wiki keeps in its workspace (lint, rebuild and writes update
 * them); the viewer computes nothing of its own beyond putting the two together, so what
 * a node's color says is what `agent-wiki worklist` and search say about the same page.
 *
 * Levels, the first that applies:
 *
 * - retired: the page says it is deprecated.
 * - attention: another page says otherwise, a cited source changed since the page was
 *   written, or the page says otherwise than a source it cites.
 * - check: the page states values none of its sources contains, is a draft, or is past
 *   its `stale_after`.
 * - reviewed: a person verified it since its last change.
 * - ungrounded: it cites no source and is not a synthesis.
 * - grounded: it cites sources and nothing above applies.
 *
 * Index and log pages are navigation, not knowledge: level "system".
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ParsedPage } from "./types.js";

export type TrustLevel = "retired" | "attention" | "check" | "reviewed" | "ungrounded" | "grounded" | "system";

export interface Trust {
  level: TrustLevel;
  /** Why, one short clause each, most serious first. */
  reasons: string[];
}

/** What agent-wiki's indexes say about pages, by page path relative to wiki/. */
export interface TrustIndexes {
  contradictions: Record<string, Array<{ page: string; claim: string }>>;
  drift: Record<string, Array<{ source: string; reason: string; newerVersion?: string }>>;
  sourceCheck: Record<string, {
    mismatches?: Array<{ pageSays: string; pageValue?: string; source: string; sourceSays: string; sourceValue?: string }>;
    notInSources?: Array<{ value: string }>;
  }>;
}

/** The index files, in the workspace directory. */
export const TRUST_INDEX_FILES = [".contradiction-index.json", ".source-drift-index.json", ".source-check-index.json"] as const;

const SYSTEM_PAGES = new Set(["index.md", "log.md", "timeline.md", "evidence-report.md"]);

/** Read the indexes in `workspace`. A missing or unreadable index says nothing. */
export function readTrustIndexes(workspace: string): TrustIndexes {
  const pages = (file: string): Record<string, never> => {
    try {
      const data = JSON.parse(readFileSync(join(workspace, file), "utf8")) as { pages?: unknown };
      return data.pages && typeof data.pages === "object" ? (data.pages as Record<string, never>) : {};
    } catch {
      return {};
    }
  };
  return {
    contradictions: pages(".contradiction-index.json"),
    drift: pages(".source-drift-index.json"),
    sourceCheck: pages(".source-check-index.json"),
  };
}

export function pageTrust(page: ParsedPage, idx: TrustIndexes, now: number = Date.now()): Trust {
  if (SYSTEM_PAGES.has(page.path) || page.path.endsWith("/index.md")) return { level: "system", reasons: [] };

  const retired: string[] = [];
  const attention: string[] = [];
  const check: string[] = [];

  if (page.status === "deprecated") {
    retired.push(page.supersededBy ? `deprecated, superseded by ${page.supersededBy}` : "deprecated");
  } else if (page.status === "draft") {
    check.push("a draft, not yet reviewed");
  } else if (page.status !== undefined && page.status !== "stable") {
    check.push(`status "${page.status}", not stable`);
  }
  if (page.staleAfter !== undefined) {
    const at = Date.parse(page.staleAfter);
    if (!Number.isFinite(at)) check.push(`stale_after "${page.staleAfter}" cannot be read`);
    else if (now >= at) check.push(`past its stale_after (${page.staleAfter.slice(0, 10)})`);
  }

  const others = list(idx.contradictions[page.path]);
  const counterparts = [...new Set(others.map((c) => c.page))];
  if (counterparts.length > 0) {
    attention.push(`${counterparts.slice(0, 3).join(", ")}${counterparts.length > 3 ? ` and ${counterparts.length - 3} more` : ""} ${counterparts.length === 1 ? "says" : "say"} otherwise`);
  }
  for (const d of list(idx.drift[page.path])) {
    attention.push(
      d.reason === "superseded" ? `${d.source} has a newer version${d.newerVersion ? ` (${withRaw(d.newerVersion)})` : ""}`
        : d.reason === "missing" ? `${d.source} is gone`
          : `${d.source} changed since the page was written`,
    );
  }
  const found = idx.sourceCheck[page.path];
  for (const m of list(found?.mismatches)) {
    // The values read shorter than the sentences; the sentences are there for an index without them.
    attention.push(`says ${m.pageValue ?? `"${m.pageSays}"`} where ${m.source} says ${m.sourceValue ?? `"${m.sourceSays}"`}`);
  }
  const missing = list(found?.notInSources).map((v) => v.value);
  if (missing.length > 0) check.push(`states ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more` : ""}, which none of its sources contains`);

  const reasons = [...retired, ...attention, ...check];
  if (retired.length > 0) return { level: "retired", reasons };
  if (attention.length > 0) return { level: "attention", reasons };
  if (check.length > 0) return { level: "check", reasons };
  if (page.reviewedBy) return { level: "reviewed", reasons: [`reviewed by ${page.reviewedBy.replace(/^human:/, "")}`] };
  if (page.sources.length === 0 && !page.synthesis) return { level: "ungrounded", reasons: ["cites no source"] };
  return { level: "grounded", reasons: [] };
}

function list<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

function withRaw(path: string): string {
  return path.startsWith("raw/") ? path : `raw/${path}`;
}
