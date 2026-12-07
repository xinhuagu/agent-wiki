import { join, resolve } from "node:path";
import { pagesWithoutSources, type WorkspaceStatus } from "./status.js";

/**
 * Plain-text output of the CLI commands, apart from cli.ts so that tests can check it
 * against the README without running the CLI (cli.ts parses argv when it is loaded).
 */

export interface WorklistOutput {
  summary: Record<string, number>;
  truncated: boolean;
  items: Array<{ kind: string; page?: string; other_page?: string; raw?: string[]; reason: string; action: string; dependents?: number }>;
}

export function formatWorklist(list: WorklistOutput): string {
  const s = list.summary;
  if (s.total === 0) {
    return "Nothing is due: no drifted sources, no page at odds with its sources, no open contradictions, no lapsed reviews, no code to parse, no unread raw files.";
  }
  const lines = [`${s.total} item(s): ${s.rewrite} rewrite, ${s.reconcile} reconcile, ${s.review} review, ${s.parse ? `${s.parse} parse, ` : ""}${s.ingest} ingest`, ""];
  for (const [i, item] of list.items.entries()) {
    const subject = item.page ? (item.other_page ? `${item.page} vs ${item.other_page}` : item.page) : `raw/${item.raw?.[0]}`;
    const rests = item.dependents ? `  (${item.dependents} page(s) rest on it)` : "";
    lines.push(`${String(i + 1).padStart(3)}. ${item.kind.padEnd(9)} ${subject}${rests}`);
    lines.push(`     ${item.reason}`);
    lines.push(`     -> ${item.action}`);
  }
  if (list.truncated) lines.push("", "... more items; raise --limit to see them.");
  return lines.join("\n");
}

export interface SearchOutput {
  results: Array<{ path: string; score: number; snippet?: string }>;
  knowledge_gap?: { hint?: string };
  evidence?: { confidence: string; rationale: string };
}

export function formatSearch(result: SearchOutput): string {
  const lines: string[] = [];
  if (result.results.length === 0) {
    lines.push("No matches.");
    if (result.knowledge_gap?.hint) lines.push(result.knowledge_gap.hint);
    return lines.join("\n");
  }
  for (const r of result.results) {
    lines.push(`  [${r.score}] ${r.path}`);
    if (r.snippet) lines.push(`       ${r.snippet.replace(/\s+/g, " ").trim()}`);
  }
  if (result.evidence) {
    lines.push("", `Confidence: ${result.evidence.confidence}. ${result.evidence.rationale}`);
  }
  return lines.join("\n");
}

export interface RawAddOutput {
  document?: { path: string };
  imported?: number;
  affected_pages?: string[];
}

/** `requested` is the name the file was added under; a different path means a new version. */
export function formatRawAdd(result: RawAddOutput, requested: string): string {
  if (result.imported !== undefined) return `Added ${result.imported} file(s) to raw/${requested}/.`;
  const path = result.document?.path ?? requested;
  const lines = [path === requested ? `Added raw/${path}.` : `Added raw/${path}, a newer version of raw/${requested}.`];
  const affected = result.affected_pages ?? [];
  if (affected.length > 0) {
    lines.push(`${affected.length} page(s) were written from an earlier version and are due for a rewrite:`);
    for (const page of affected) lines.push(`  ${page}`);
    lines.push(`-> Check them against raw/${path} and write them again. agent-wiki worklist lists everything that is due.`);
  }
  return lines.join("\n");
}

export interface RawRefreshOutput {
  checked: number;
  updated: Array<{ path: string; supersedes: string }>;
  unchanged: number;
  failed?: Array<{ path: string; error: string }>;
  affected_pages?: string[];
}

export function formatRawRefresh(result: RawRefreshOutput): string {
  const failed = result.failed ?? [];
  if (result.checked === 0 && failed.length === 0) {
    return "No raw file was fetched from a URL, Confluence or Jira: there is nothing to fetch again.";
  }
  const lines: string[] = [];
  if (result.checked > 0) {
    lines.push(`Fetched ${result.checked} file(s) again: ${result.updated.length} changed upstream, ${result.unchanged} unchanged.`);
    for (const u of result.updated) lines.push(`  ${u.path}, a newer version of ${u.supersedes}`);
  }
  if (failed.length > 0) {
    lines.push(`${failed.length} could not be fetched:`);
    for (const f of failed) lines.push(`  ${f.path}: ${f.error}`);
  }
  const affected = result.affected_pages ?? [];
  if (affected.length > 0) {
    lines.push(`${affected.length} page(s) were written from an earlier version and are due for a rewrite:`);
    for (const page of affected) lines.push(`  ${page}`);
    lines.push("-> Check them against the new versions and write them again. agent-wiki worklist lists everything that is due.");
  }
  return lines.join("\n");
}

export function formatDemoCreated(target: string, pages: number, raw: number, inbox: string[], workspace?: string): string {
  const at = target === "." ? "" : ` (cd ${target} first)`;
  // With the data apart from the config, the inbox is not under the directory the reader is in.
  const apart = workspace !== undefined && resolve(workspace) !== resolve(target);
  const where = apart ? `${target}, data in ${workspace}` : target;
  const file = apart ? join(workspace, inbox[0] ?? "inbox/backup-schedule.md") : inbox[0] ?? "inbox/backup-schedule.md";
  const steps: Array<[string, string]> = [
    ['agent-wiki search "snapshot job"', "an answer, and how far to trust it"],
    ['agent-wiki search "how long are snapshots kept"', "a page that says otherwise than its source"],
    [`agent-wiki raw-add ${file}`, "its source changes"],
    ['agent-wiki search "snapshot job"', "the same answer, no longer vouched for"],
    ["agent-wiki worklist", "what is due now, and why"],
    ['agent-wiki search "upload size limit"', "an answer that says it is disputed"],
  ];
  const width = Math.max(...steps.map(([command]) => command.length)) + 1;
  return [
    `Demo workspace created in ${where}: ${pages} pages in wiki/, ${raw} files in raw/, and a newer source in ${file}.`,
    "Its subject, the nightly backup of Kestrel, a photo-sharing app, is invented.",
    "",
    `Try${at}:`,
    ...steps.map(([command, what]) => `  ${command.padEnd(width)}# ${what}`),
  ].join("\n");
}

export function formatStatus(st: WorkspaceStatus): string {
  const p = st.pages;
  const d = st.due;
  const pad = (label: string) => label.padEnd(10);
  return [
    `agent-wiki ${st.version}, workspace ${st.workspace}`,
    "",
    `${pad("Pages")}${p.total}: ${p.grounded} with sources, ${p.synthesis} synthesis, ${pagesWithoutSources(p)} without sources`,
    `${pad("Raw")}${st.raw.total} file(s): ${st.raw.cited} cited by a page, ${st.raw.uncited} not`,
    `${pad("Due")}${d.total === 0 ? "nothing" : `${d.total}: ${d.rewrite} rewrite, ${d.reconcile} reconcile, ${d.review} review, ${d.parse ? `${d.parse} parse, ` : ""}${d.ingest} ingest (agent-wiki worklist)`}`,
    `${pad("Last lint")}${st.lastLint ? `${st.lastLint.at}: ${st.lastLint.summary}` : "never (agent-wiki lint)"}`,
    // Only a workspace that uses a language plugin, or has a note about one, gets the line.
    ...(st.plugins && st.plugins.enabled.length > 0 ? [`${pad("Plugins")}${st.plugins.enabled.join(", ")}`] : []),
    ...(st.plugins?.note ? ["", st.plugins.note] : []),
  ].join("\n");
}
