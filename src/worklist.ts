/**
 * What needs attention in a workspace, in one list.
 *
 * agent-wiki already notices these things, each in its own report: a cited source that
 * changed (lint), a page that says otherwise than its source or states what none of its
 * sources contains (lint), two pages that disagree (lint), a review that no longer counts
 * (search), a raw file nobody has read (raw_coverage). Nothing puts them side by side or says what
 * to do first. The worklist does: one item per thing to do, ordered by what goes wrong if
 * it is left, and within a kind by how many other pages depend on the page concerned.
 *
 * Read-only apart from refreshing the indexes search reads, so that what the list says
 * and what search downgrades are the same state.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { parsedArtifactStem, type CodeAnalysisPlugin, type PluginSet } from "./code-analysis.js";
import { lifecycleConcerns, okfLifecycle, okfTrust } from "./okf-compat.js";
import { workspacePlugins } from "./plugins.js";
import { rawVersionOf } from "./raw-version.js";
import { computeWikiGraph } from "./wiki-graph.js";
import { describeSourceDrift, isSystemPage, type Wiki } from "./wiki.js";

export type WorklistKind = "rewrite" | "reconcile" | "review" | "parse" | "ingest";
export const WORKLIST_KINDS: readonly WorklistKind[] = ["rewrite", "reconcile", "review", "parse", "ingest"];

export interface WorklistItem {
  kind: WorklistKind;
  /** Higher first. Comparable across kinds. */
  priority: number;
  /** The page to work on; absent for a raw file that no page cites yet. */
  page?: string;
  /** For `reconcile`: the page it disagrees with. */
  other_page?: string;
  /** Raw files concerned, as paths under raw/. */
  raw?: string[];
  /** Why this is on the list, as a sentence. */
  reason: string;
  /** What to do about it. */
  action: string;
  /** Pages that link to, or were derived from, the page: they rest on it. */
  dependents?: number;
}

export interface Worklist {
  summary: Record<WorklistKind, number> & { total: number };
  items: WorklistItem[];
  truncated: boolean;
}

/** Base priority per kind: wrong knowledge before unverified knowledge before missing knowledge. */
/** A code file parsed in an earlier version only ranks with the rewrites: the pages, graph
 *  and lineage built from it describe code that has changed. One never parsed ranks just
 *  below the reviews and above the files to read: parsing it is mechanical. */
const BASE: Record<WorklistKind, number> = { rewrite: 300, reconcile: 200, review: 100, parse: 100, ingest: 0 };
const DRIFT_WEIGHT: Record<string, number> = { missing: 30, changed: 20, superseded: 10 };
/** A page that says otherwise than its source is wrong now, as surely as one whose source
 *  is gone; more urgent than a source that changed, where the page may still hold. */
const MISMATCH_WEIGHT = 25;
/** A figure in none of the sources may be right; it is to be checked, not corrected. */
const NOT_IN_SOURCES_URGENCY = 5;

export function buildWorklist(wiki: Wiki, opts: { limit?: number; kind?: WorklistKind } = {}): Worklist {
  const pages = wiki.buildPageCache();
  const items: WorklistItem[] = [];

  // How many pages rest on each page: inbound links, plus synthesis pages derived from it.
  const graph = computeWikiGraph([...pages.values()], isSystemPage);
  const dependents = new Map<string, Set<string>>();
  const addDependent = (target: string, from: string) => {
    if (target === from) return;
    const set = dependents.get(target) ?? new Set<string>();
    set.add(from);
    dependents.set(target, set);
  };
  for (const [slug, edges] of graph.in) {
    for (const e of edges) {
      if (!isSystemPage(`${e.from}.md`)) addDependent(`${slug}.md`, `${e.from}.md`);
    }
  }
  for (const page of pages.values()) {
    for (const d of page.derivedFrom ?? []) {
      addDependent(d.endsWith(".md") ? d : `${d}.md`, page.path);
    }
  }
  const restingOn = (page: string) => dependents.get(page)?.size ?? 0;
  // Dependents break ties inside a kind; they never lift an item into the next kind.
  const weight = (page: string) => Math.min(restingOn(page), 9);

  // Source files a language plugin of the workspace reads: they are parsed, not read and
  // written up, and a page generated from one is written again by parsing it again.
  // A page the code tools wrote (of type code, or in a plugin's folder: wiki/cobol/, wiki/jcl/)
  // is written again by parsing the file again; one written by hand is not.
  const code = codeChains(wiki);
  const generated = (page: string) =>
    pages.get(page)?.frontmatter.type === "code" || code.pluginIds.some((id) => page.startsWith(`${id}/`));
  const drift = wiki.refreshSourceDriftIndex(pages).pages;
  const toParse = (chain: CodeChain) => chain.parsed !== chain.latest || chain.changedSinceParsed;
  // The drift of a generated page is the parse item's, when there is one: parsing writes it
  // again. Once the file is parsed as it is, a generated page still drifting is one parsing
  // no longer writes (a program renamed, say), and it is listed for rewrite.
  const reparsed = (page: string, source: string, reason: string) => {
    if (reason === "missing" || !generated(page)) return false;
    const chain = code.chainOf.get(source.replace(/^raw\//, ""));
    return chain !== undefined && toParse(chain);
  };

  // ── rewrite: the page was written against a source that has since moved on, or it says
  //    otherwise than a source it cites ──
  const checked = wiki.refreshSourceCheckIndex(pages).pages;
  const supersedingRaw = new Set<string>();
  const rewrites = new Map<string, WorklistItem>();
  for (const [page, all] of Object.entries(drift)) {
    const entries = all.filter((e) => !reparsed(page, e.source, e.reason));
    if (entries.length === 0) continue;
    const worst = Math.max(...entries.map((e) => DRIFT_WEIGHT[e.reason] ?? 0));
    for (const e of entries) if (e.newerVersion) supersedingRaw.add(e.newerVersion.replace(/^raw\//, ""));
    const n = restingOn(page);
    const item: WorklistItem = {
      kind: "rewrite",
      priority: BASE.rewrite + worst + weight(page),
      page,
      raw: entries.map((e) => (e.newerVersion ?? e.source).replace(/^raw\//, "")),
      reason: entries.map((e) => `${e.source} ${describeSourceDrift(e)}`).join("; "),
      action: "Read the current source, correct the page and write it again (wiki_write re-seals it).",
      ...(n > 0 ? { dependents: n } : {}),
    };
    rewrites.set(page, item);
    items.push(item);
  }
  for (const [page, entry] of Object.entries(checked)) {
    if (entry.mismatches.length === 0) continue;
    const said = entry.mismatches.map((m) => `the page says "${m.pageSays}" where ${m.source} says "${m.sourceSays}"`).join("; ");
    const raw = entry.mismatches.map((m) => m.source.replace(/^raw\//, ""));
    const priority = BASE.rewrite + MISMATCH_WEIGHT + weight(page);
    const drifted = rewrites.get(page);
    if (drifted) {
      drifted.priority = Math.max(drifted.priority, priority);
      drifted.reason = `${drifted.reason}; ${said}`;
      drifted.raw = [...new Set([...(drifted.raw ?? []), ...raw])];
      continue;
    }
    const n = restingOn(page);
    items.push({
      kind: "rewrite",
      priority,
      page,
      raw: [...new Set(raw)],
      reason: `${said[0]!.toUpperCase()}${said.slice(1)}.`,
      action: "Read the source and correct the page. If the page is right and the source is out of date, cite the source its value comes from.",
      ...(n > 0 ? { dependents: n } : {}),
    });
  }

  // ── reconcile: two pages state different things ──
  const seenPairs = new Set<string>();
  for (const c of wiki.contradictionState(pages).active) {
    const key = [c.pageA, c.pageB].sort().join("\u0000") + "\u0000" + c.claim;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    const n = restingOn(c.pageA) + restingOn(c.pageB);
    items.push({
      kind: "reconcile",
      priority: BASE.reconcile + (c.severity === "error" ? 20 : 10) + Math.min(n, 9),
      page: c.pageA,
      other_page: c.pageB,
      reason: `${c.pageA} says "${c.excerptA}", ${c.pageB} says "${c.excerptB}".`,
      action: "Check both against their sources, then wiki_admin action:reconcile with the page that is right as winner.",
      ...(n > 0 ? { dependents: n } : {}),
    });
  }
  wiki.refreshContradictionIndex(pages);

  // ── review: the page says of itself that it is due, or its sign-off is of an earlier text ──
  for (const page of pages.values()) {
    if (isSystemPage(page.path)) continue;
    const reasons: string[] = [];
    const steps: string[] = [];
    let urgency = 0;
    const trust = okfTrust(page.frontmatter);
    if (trust?.lapsed) {
      reasons.push(`was ${trust.before_change} before its last change and has not been reviewed since`);
      steps.push("record the review with wiki_admin action:verify");
      urgency = Math.max(urgency, trust.before_change === "human-reviewed" ? 20 : 10);
    }
    const lifecycle = okfLifecycle(page.frontmatter, page.path);
    if (lifecycle.status === "deprecated") continue; // retired on purpose: nothing to review
    // A value the sources do not contain may be right: it is for someone to check, and once
    // a review of the page as it is now is on file, it has been.
    const notIn = checked[page.path]?.notInSources ?? [];
    if (notIn.length > 0 && !(trust && trust.tier !== "unverified")) {
      reasons.push(`states ${notIn.map((v) => v.value).join(", ")}, which none of its sources contains`);
      steps.push("record the review with wiki_admin action:verify");
      urgency = Math.max(urgency, NOT_IN_SOURCES_URGENCY);
    }
    if (lifecycle.staleness === "stale" || lifecycle.staleness === "malformed") {
      reasons.push(...lifecycleConcerns({ ...lifecycle, status: undefined, current: true, supersededBy: undefined }));
      // A review does not move the date: the page stays stale until stale_after is renewed.
      steps.push("write the page again with a new stale_after (or without one)");
      urgency = Math.max(urgency, 15);
    }
    if (reasons.length === 0) continue;
    const n = restingOn(page.path);
    items.push({
      kind: "review",
      priority: BASE.review + urgency + weight(page.path),
      page: page.path,
      reason: `${page.path} ${reasons.join(" and ")}.`,
      action: `Read the page against its sources. If it holds: ${[...new Set(steps)].join(", and ")}. If not: rewrite it.`,
      ...(n > 0 ? { dependents: n } : {}),
    });
  }

  // ── parse: a code file whose latest version is not parsed, or changed since it was ──
  for (const chain of code.chains) {
    if (!toParse(chain)) continue;
    const file = chain.latest;
    const action = `code_parse path:"${file}": it parses the file, writes the pages generated from it and rebuilds the ${chain.plugin.id} graph.`;
    if (chain.parsed === file) {
      const from = [...pages.values()].filter((p) => p.sources.includes(`raw/${file}`)).length;
      items.push({
        kind: "parse",
        priority: BASE.rewrite + DRIFT_WEIGHT.changed! + Math.min(from, 9),
        raw: [file],
        reason: `raw/${file} changed after it was parsed: the pages generated from it, the graph and the lineage describe it as it was.`,
        action,
        ...(from > 0 ? { dependents: from } : {}),
      });
    } else if (chain.parsed) {
      // The pages generated from an earlier version rest on it until it is parsed.
      const earlier = new Set(chain.files.filter((f) => f !== file).map((f) => `raw/${f}`));
      const from = [...pages.values()].filter((p) => p.sources.some((s) => earlier.has(s))).length;
      items.push({
        kind: "parse",
        priority: BASE.rewrite + DRIFT_WEIGHT.superseded! + Math.min(from, 9),
        raw: [file],
        reason: `raw/${file} is a newer version of raw/${chain.parsed}, the version parsed: the pages generated from it, the graph and the lineage describe the earlier one.`,
        action,
        ...(from > 0 ? { dependents: from } : {}),
      });
    } else {
      items.push({
        kind: "parse",
        priority: BASE.parse,
        raw: [file],
        reason: `raw/${file} is ${chain.plugin.languages[0] ?? chain.plugin.id} source and has not been parsed.`,
        action,
      });
    }
  }

  // ── ingest: raw files no page cites yet. A new version of a cited file is already
  //    listed above as the reason to rewrite that page, and a code file as one to parse;
  //    neither is repeated here. ──
  const coverage = wiki.rawCoverage({ limit: Number.MAX_SAFE_INTEGER, sort: "newest" });
  const fresh = coverage.uncovered.filter((r) => !supersedingRaw.has(r.path) && !code.files.has(r.path));
  const ingestOrder = new Map<WorklistItem, number>();
  fresh.forEach((r, i) => {
    const item: WorklistItem = {
      kind: "ingest",
      // newest first, and always below everything that concerns an existing page
      priority: BASE.ingest + Math.max(0, 99 - i),
      raw: [r.path],
      reason: `raw/${r.path} was added ${r.downloadedAt.slice(0, 10)} and no page cites it.`,
      action: "raw_read it, then wiki_write what it adds with the file in sources.",
    };
    ingestOrder.set(item, i);
    items.push(item);
  });

  const wanted = opts.kind ? items.filter((i) => i.kind === opts.kind) : items;
  // Equal priority: unread files keep the newest-first order they were found in (the
  // priority stops counting down after a hundred of them), everything else by name.
  wanted.sort((a, b) =>
    b.priority - a.priority ||
    (ingestOrder.get(a) ?? 0) - (ingestOrder.get(b) ?? 0) ||
    (a.page ?? a.raw?.[0] ?? "").localeCompare(b.page ?? b.raw?.[0] ?? ""));
  const summary = { rewrite: 0, reconcile: 0, review: 0, parse: 0, ingest: 0, total: items.length };
  for (const i of items) summary[i.kind]++;
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
  return { summary, items: wanted.slice(0, limit), truncated: wanted.length > limit };
}

interface CodeChain {
  plugin: CodeAnalysisPlugin;
  /** Every version of the file, under raw/. */
  files: string[];
  latest: string;
  /** The latest version that is parsed, if one is. */
  parsed: string | null;
  /** The latest version is parsed, but its content changed after it was. */
  changedSinceParsed: boolean;
}

/** The workspace's plugins, when they have been loaded: every tool call loads them first. */
function loadedPlugins(wiki: Wiki): PluginSet | null {
  try {
    return workspacePlugins(wiki);
  } catch {
    return null;
  }
}

/** The code files in raw/ a plugin of the workspace reads, by version chain. */
function codeChains(wiki: Wiki): {
  chains: CodeChain[];
  files: Set<string>;
  chainOf: Map<string, CodeChain>;
  pluginIds: string[];
} {
  const files = new Set<string>();
  const plugins = loadedPlugins(wiki);
  if (!plugins || plugins.list().length === 0) return { chains: [], files, chainOf: new Map(), pluginIds: [] };
  const byChain = new Map<string, Omit<CodeChain, "changedSinceParsed"> & { latestVersion: number; parsedVersion: number }>();
  for (const doc of wiki.rawList()) {
    if (doc.path.startsWith("parsed/")) continue;
    const plugin = plugins.forFile(doc.path);
    if (!plugin) continue;
    files.add(doc.path);
    const { chain, version } = rawVersionOf(doc.path);
    const key = `${plugin.id}\u0000${chain}`;
    let c = byChain.get(key);
    if (!c) {
      c = { plugin, files: [], latest: doc.path, latestVersion: version, parsed: null, parsedVersion: 0 };
      byChain.set(key, c);
    }
    c.files.push(doc.path);
    if (version > c.latestVersion) {
      c.latest = doc.path;
      c.latestVersion = version;
    }
    const parsed = join(wiki.config.rawDir, "parsed", plugin.id, `${parsedArtifactStem(plugin, doc.path)}.normalized.json`);
    if (version > c.parsedVersion && existsSync(parsed)) {
      c.parsed = doc.path;
      c.parsedVersion = version;
    }
  }
  const chains = [...byChain.values()]
    .map(({ plugin, files: f, latest, parsed }) => {
      let changedSinceParsed = false;
      if (parsed !== null && parsed === latest) {
        // Recorded by code_parse; an artifact parsed before it was recorded says nothing.
        const was = wiki.parsedArtifactSourceSha(`parsed/${plugin.id}/${parsedArtifactStem(plugin, latest)}.normalized.json`);
        const now = wiki.sourceSeals([`raw/${latest}`])[`raw/${latest}`];
        changedSinceParsed = was !== undefined && now !== undefined && was !== now;
      }
      return { plugin, files: f.sort(), latest, parsed, changedSinceParsed };
    })
    .sort((a, b) => a.latest.localeCompare(b.latest));
  const chainOf = new Map<string, CodeChain>();
  for (const c of chains) for (const f of c.files) chainOf.set(f, c);
  return { chains, files, chainOf, pluginIds: plugins.list().map((p) => p.id) };
}
