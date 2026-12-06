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
    return "Nothing is due: no drifted sources, no open contradictions, no lapsed reviews, no unread raw files.";
  }
  const lines = [`${s.total} item(s): ${s.rewrite} rewrite, ${s.reconcile} reconcile, ${s.review} review, ${s.ingest} ingest`, ""];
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

export function formatDemoCreated(target: string, pages: number, raw: number): string {
  const at = target === "." ? "" : ` (cd ${target} first)`;
  return [
    `Demo workspace created in ${target}: ${pages} pages in wiki/, ${raw} files in raw/.`,
    "Its subject, the nightly settlement batch of Kestrel Pay, is invented.",
    "",
    `Try${at}:`,
    "  agent-wiki worklist                      # four things are due, and why",
    '  agent-wiki search "settlement cutoff"    # an answer that says it is disputed',
    '  agent-wiki search "refund policy"        # an honest "not found"',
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
    `${pad("Due")}${d.total === 0 ? "nothing" : `${d.total}: ${d.rewrite} rewrite, ${d.reconcile} reconcile, ${d.review} review, ${d.ingest} ingest (agent-wiki worklist)`}`,
    `${pad("Last lint")}${st.lastLint ? `${st.lastLint.at}: ${st.lastLint.summary}` : "never (agent-wiki lint)"}`,
  ].join("\n");
}
