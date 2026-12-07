/**
 * `agent-wiki status` and `wiki_admin action:status`: the state of a workspace on one
 * screen.
 *
 * It reads the reports that exist and adds no measure of its own, so every number can be
 * found again elsewhere: the pages from the evidence report's source coverage, the raw
 * files from raw_coverage, what is due from the worklist, the last lint from the log.
 */

import { aggregateSourceCoverage, type SourceCoverage } from "./evidence-report.js";
import { pluginNote } from "./plugins.js";
import { VERSION } from "./version.js";
import { buildWorklist, type Worklist } from "./worklist.js";
import type { Wiki } from "./wiki.js";

export interface WorkspaceStatus {
  version: string;
  workspace: string;
  /** As in the evidence report (`source`): pages by what they rest on. */
  pages: SourceCoverage;
  /** As in raw_coverage: raw files, and how many a page cites. */
  raw: { total: number; cited: number; uncited: number };
  /** As in the worklist summary. */
  due: Worklist["summary"];
  /** The last `lint` entry of wiki/log.md, or null when lint has not run. */
  lastLint: { at: string; summary: string } | null;
  /** The language plugins the workspace uses, where that came from (WikiConfig.plugins),
   *  and a note when it is worth one: on because of raw/parsed/, or a name this version lacks. */
  plugins: { enabled: string[]; from: string; note: string | null };
}

export function buildStatus(wiki: Wiki): WorkspaceStatus {
  const coverage = wiki.rawCoverage({ limit: 1 });
  const lint = wiki.getLog(Number.MAX_SAFE_INTEGER).filter((e) => e.operation === "lint").pop();
  return {
    version: VERSION,
    workspace: wiki.config.workspace,
    pages: aggregateSourceCoverage(wiki),
    raw: { total: coverage.totalRaw, cited: coverage.coveredRaw, uncited: coverage.uncoveredRaw },
    due: buildWorklist(wiki, { limit: 1 }).summary,
    lastLint: lint ? { at: lint.time, summary: lint.summary } : null,
    plugins: { ...wiki.config.plugins, note: pluginNote(wiki.config) },
  };
}

/** Pages that cite no source and are not a synthesis of other pages. */
export function pagesWithoutSources(p: SourceCoverage): number {
  return p.unsupported + p.legacyUnsupported + p.other;
}
