/**
 * Wiki-level link graph for agents: the `[[wikilink]]` structure between pages, with
 * backlinks, neighbourhoods, orphans, broken links and shortest paths.
 *
 * `computeWikiGraph` is pure (no I/O) and follows the link-resolution order of
 * `graph-viewer/src/graph.ts` (exact slug, then a unique basename), so the viewer and the
 * `wiki_graph` tool agree on which page a link points to. The viewer stays a standalone
 * package and keeps its own copy; this module is what core and the MCP surface use.
 *
 * Every query returns its result together with an EvidenceEnvelope:
 *   - a direct `[[link]]` edge            → strong / deterministic
 *   - a path or neighbourhood over 2+ hops → weak / inferred (linked pages need not be
 *                                            related in the way the chain suggests)
 *   - nothing found, or the depth cap hit  → absent, abstain: true
 */

import type { EvidenceEnvelope, EvidenceProvenance } from "./evidence.js";
import { absentDeterministic, strongDeterministic } from "./evidence.js";
import { isExactLink, scanLinks } from "./okf-compat.js";

/** What the graph needs from a page. `WikiPage` satisfies this. */
export interface WikiGraphPage {
  /** Relative to wiki/, forward or back slashes, with `.md`. */
  path: string;
  title: string;
  /**
   * `[[wikilink]]` targets as written, without the `|alias` part, and Markdown links as a
   * path from the wiki root with a leading `/` (see `scanLinks` in okf-compat.ts).
   */
  links: string[];
  /** Page body, used only for the snippet around each link. */
  content: string;
}

export interface WikiGraphEdge {
  /** Slug of the page that contains the link. */
  from: string;
  /** Slug of the page the link resolves to. */
  to: string;
  /** The link target as written in the source page. */
  target: string;
  /** The line of the source page that contains the link, trimmed. */
  snippet: string;
}

export interface WikiGraphDanglingLink {
  /** Slug of the page that contains the link. */
  from: string;
  /** The link target as written. */
  target: string;
  snippet: string;
}

export interface WikiGraphAmbiguousLink extends WikiGraphDanglingLink {
  /** Slugs that share the basename the link names. */
  candidates: string[];
}

export interface WikiGraphNode {
  slug: string;
  path: string;
  title: string;
  system: boolean;
  inDegree: number;
  outDegree: number;
}

export interface WikiGraph {
  nodes: Map<string, WikiGraphNode>;
  /** Outgoing resolved edges per slug, one per distinct target page. */
  out: Map<string, WikiGraphEdge[]>;
  /** Incoming resolved edges per slug, one per distinct source page. */
  in: Map<string, WikiGraphEdge[]>;
  /** Links whose target is no page. */
  broken: WikiGraphDanglingLink[];
  /** Links by bare name to a basename that several pages share. */
  ambiguous: WikiGraphAmbiguousLink[];
  basenameIndex: Map<string, string[]>;
}

export const WIKI_GRAPH_DEFAULT_DEPTH = 1;
export const WIKI_GRAPH_MAX_NEIGHBOR_DEPTH = 3;
export const WIKI_GRAPH_DEFAULT_PATH_DEPTH = 6;
export const WIKI_GRAPH_MAX_PATH_DEPTH = 10;
export const WIKI_GRAPH_DEFAULT_LIMIT = 100;
export const WIKI_GRAPH_MAX_LIMIT = 500;

const SNIPPET_MAX = 200;

function toSlug(pagePath: string): string {
  const normalized = pagePath.replace(/\\/g, "/");
  return normalized.endsWith(".md") ? normalized.slice(0, -3) : normalized;
}

function baseOf(slug: string): string {
  return slug.includes("/") ? slug.slice(slug.lastIndexOf("/") + 1) : slug;
}

const SNIPPET_LINK_RE = /\[\[([^\]]+)\]\]/g;

/**
 * For every link target in `content`, the first line it appears on, trimmed and capped.
 * One pass over the body, so a page with thousands of links (the generated index) costs
 * its length once instead of once per link.
 */
function snippetsByTarget(content: string): Map<string, string> {
  const byTarget = new Map<string, string>();
  for (const line of content.split("\n")) {
    if (!line.includes("[[")) continue;
    let snippet: string | undefined;
    for (const m of line.matchAll(SNIPPET_LINK_RE)) {
      const target = m[1]!.split("|")[0]!.trim();
      if (!target || byTarget.has(target)) continue;
      if (snippet === undefined) {
        const trimmed = line.trim();
        snippet = trimmed.length > SNIPPET_MAX ? trimmed.slice(0, SNIPPET_MAX - 1) + "…" : trimmed;
      }
      byTarget.set(target, snippet);
    }
  }
  return byTarget;
}

type Resolution =
  | { kind: "page"; slug: string }
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "none" };

function resolveTarget(
  target: string,
  nodes: Map<string, unknown>,
  basenameIndex: Map<string, string[]>,
): Resolution {
  const trimmed = target.trim();
  if (isExactLink(trimmed)) {
    // A Markdown link, already resolved to a path from the wiki root: that file or nothing.
    const exact = toSlug(trimmed.slice(1));
    return nodes.has(exact) ? { kind: "page", slug: exact } : { kind: "none" };
  }
  const bare = toSlug(trimmed);
  if (nodes.has(bare)) return { kind: "page", slug: bare };
  const candidates = basenameIndex.get(bare);
  if (candidates && candidates.length === 1) return { kind: "page", slug: candidates[0]! };
  if (candidates && candidates.length > 1) return { kind: "ambiguous", candidates: [...candidates] };
  return { kind: "none" };
}

/**
 * Build the link graph. Pure. `isSystem` marks pages such as index.md and log.md, which
 * link to almost everything and are left out of traversals unless asked for.
 */
export function computeWikiGraph(
  pages: WikiGraphPage[],
  isSystem: (pagePath: string) => boolean = () => false,
): WikiGraph {
  const nodes = new Map<string, WikiGraphNode>();
  const basenameIndex = new Map<string, string[]>();
  for (const p of pages) {
    const slug = toSlug(p.path);
    nodes.set(slug, {
      slug,
      path: slug + ".md",
      title: p.title,
      system: isSystem(slug + ".md"),
      inDegree: 0,
      outDegree: 0,
    });
    const base = baseOf(slug);
    const list = basenameIndex.get(base);
    if (list) list.push(slug);
    else basenameIndex.set(base, [slug]);
  }
  for (const list of basenameIndex.values()) list.sort();

  const out = new Map<string, WikiGraphEdge[]>();
  const incoming = new Map<string, WikiGraphEdge[]>();
  const broken: WikiGraphDanglingLink[] = [];
  const ambiguous: WikiGraphAmbiguousLink[] = [];

  for (const p of pages) {
    const from = toSlug(p.path);
    const seenTargets = new Set<string>();
    const seenPages = new Set<string>();
    const snippets = snippetsByTarget(p.content);
    if (p.links.some(isExactLink)) {
      // Markdown links: find the line each one sits on.
      const lines = p.content.split("\n");
      for (const occ of scanLinks(p.content, p.path)) {
        if (!isExactLink(occ.link) || snippets.has(occ.link)) continue;
        const text = (lines[occ.line] ?? "").trim();
        snippets.set(occ.link, text.length > SNIPPET_MAX ? text.slice(0, SNIPPET_MAX - 1) + "…" : text);
      }
    }
    const snippetFor = (target: string) => snippets.get(target) ?? "";
    for (const rawTarget of p.links) {
      const target = rawTarget.trim();
      if (!target || seenTargets.has(target)) continue;
      seenTargets.add(target);
      const resolved = resolveTarget(target, nodes, basenameIndex);
      if (resolved.kind === "none") {
        broken.push({ from, target, snippet: snippetFor(target) });
        continue;
      }
      if (resolved.kind === "ambiguous") {
        ambiguous.push({
          from,
          target,
          snippet: snippetFor(target),
          candidates: resolved.candidates,
        });
        continue;
      }
      const to = resolved.slug;
      if (to === from || seenPages.has(to)) continue; // self-links and repeats add nothing
      seenPages.add(to);
      const edge: WikiGraphEdge = { from, to, target, snippet: snippetFor(target) };
      const o = out.get(from);
      if (o) o.push(edge);
      else out.set(from, [edge]);
      const i = incoming.get(to);
      if (i) i.push(edge);
      else incoming.set(to, [edge]);
      nodes.get(from)!.outDegree++;
      nodes.get(to)!.inDegree++;
    }
  }

  return { nodes, out, in: incoming, broken, ambiguous, basenameIndex };
}

/** Resolve what a caller typed (`foo`, `foo.md`, `topic/foo`) to a page slug. */
export function resolvePageRef(
  graph: WikiGraph,
  ref: string,
): { slug: string } | { error: string; candidates?: string[] } {
  const resolved = resolveTarget(ref, graph.nodes, graph.basenameIndex);
  if (resolved.kind === "page") return { slug: resolved.slug };
  if (resolved.kind === "ambiguous") {
    return {
      error: `"${ref}" names more than one page; use the full path`,
      candidates: resolved.candidates,
    };
  }
  return { error: `no wiki page matches "${ref}"` };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(n, min), max);
}

function pageRef(graph: WikiGraph, slug: string): { page: string; title: string; system?: true } {
  const node = graph.nodes.get(slug)!;
  return { page: node.path, title: node.title, ...(node.system ? { system: true as const } : {}) };
}

function prov(graph: WikiGraph, slugs: Iterable<string>, max = 20): EvidenceProvenance[] {
  const outList: EvidenceProvenance[] = [];
  for (const slug of slugs) {
    const node = graph.nodes.get(slug);
    if (!node) continue;
    outList.push({ wikiPage: node.path });
    if (outList.length >= max) break;
  }
  return outList;
}

function weakInferred(rationale: string, provenance: EvidenceProvenance[]): EvidenceEnvelope {
  return { confidence: "weak", basis: "inferred", abstain: false, rationale, provenance };
}

function absentUnsupported(rationale: string, provenance: EvidenceProvenance[] = []): EvidenceEnvelope {
  return { confidence: "absent", basis: "unsupported", abstain: true, rationale, provenance };
}

export interface WikiGraphQueryResult {
  query_type: string;
  evidence: EvidenceEnvelope;
  [key: string]: unknown;
}

function unknownPage(queryType: string, ref: string, r: { error: string; candidates?: string[] }): WikiGraphQueryResult {
  return {
    query_type: queryType,
    page: ref,
    error: r.error,
    ...(r.candidates ? { candidates: r.candidates.map((c) => c + ".md") } : {}),
    evidence: absentUnsupported(r.error),
  };
}

/** Pages that link to `page`, each with the line the link sits on. */
export function queryBacklinks(
  graph: WikiGraph,
  page: string,
  opts: { limit?: number } = {},
): WikiGraphQueryResult {
  const r = resolvePageRef(graph, page);
  if ("error" in r) return unknownPage("backlinks", page, r);
  const limit = clampInt(opts.limit, WIKI_GRAPH_DEFAULT_LIMIT, 1, WIKI_GRAPH_MAX_LIMIT);
  const edges = [...(graph.in.get(r.slug) ?? [])].sort((a, b) => a.from.localeCompare(b.from));
  const backlinks = edges.slice(0, limit).map((e) => ({
    ...pageRef(graph, e.from),
    link: e.target,
    snippet: e.snippet,
  }));
  const target = graph.nodes.get(r.slug)!;
  const evidence =
    edges.length === 0
      ? absentDeterministic(`No page links to ${target.path}.`, [{ wikiPage: target.path }])
      : strongDeterministic(
          `${edges.length} page(s) contain a [[link]] that resolves to ${target.path}.`,
          prov(graph, edges.map((e) => e.from)),
        );
  return {
    query_type: "backlinks",
    page: target.path,
    count: edges.length,
    backlinks,
    truncated: edges.length > backlinks.length,
    evidence,
  };
}

/** Pages within `depth` hops of `page`, following links in both directions. */
export function queryNeighbors(
  graph: WikiGraph,
  page: string,
  opts: { depth?: number; includeSystem?: boolean; limit?: number } = {},
): WikiGraphQueryResult {
  const r = resolvePageRef(graph, page);
  if ("error" in r) return unknownPage("neighbors", page, r);
  const depth = clampInt(opts.depth, WIKI_GRAPH_DEFAULT_DEPTH, 1, WIKI_GRAPH_MAX_NEIGHBOR_DEPTH);
  const limit = clampInt(opts.limit, WIKI_GRAPH_DEFAULT_LIMIT, 1, WIKI_GRAPH_MAX_LIMIT);
  const includeSystem = opts.includeSystem === true;
  const usable = (slug: string) => includeSystem || !graph.nodes.get(slug)!.system;

  type Found = { slug: string; hops: number; via: string; direction: "outgoing" | "incoming" };
  const found = new Map<string, Found>();
  let frontier = [r.slug];
  const visited = new Set([r.slug]);
  for (let hop = 1; hop <= depth && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const current of frontier) {
      const steps: Array<[string, "outgoing" | "incoming"]> = [
        ...(graph.out.get(current) ?? []).map((e): [string, "outgoing"] => [e.to, "outgoing"]),
        ...(graph.in.get(current) ?? []).map((e): [string, "incoming"] => [e.from, "incoming"]),
      ];
      for (const [slug, direction] of steps) {
        if (visited.has(slug) || !usable(slug)) continue;
        visited.add(slug);
        found.set(slug, { slug, hops: hop, via: current, direction });
        next.push(slug);
      }
    }
    frontier = next;
  }

  const all = [...found.values()].sort((a, b) => a.hops - b.hops || a.slug.localeCompare(b.slug));
  const neighbors = all.slice(0, limit).map((f) => ({
    ...pageRef(graph, f.slug),
    hops: f.hops,
    // The direction of the last link on the way here: "outgoing" means the previous page
    // links to this one, "incoming" means this one links to the previous page.
    direction: f.direction,
    via: graph.nodes.get(f.via)!.path,
  }));
  const start = graph.nodes.get(r.slug)!;
  const direct = all.filter((f) => f.hops === 1).length;
  let evidence: EvidenceEnvelope;
  if (all.length === 0) {
    evidence = absentDeterministic(
      `${start.path} has no linked pages within ${depth} hop(s)` +
        (includeSystem ? "." : " (system pages such as index.md are left out)."),
      [{ wikiPage: start.path }],
    );
  } else if (all.length === direct) {
    evidence = strongDeterministic(
      `${direct} page(s) share a direct [[link]] with ${start.path}.`,
      prov(graph, all.map((f) => f.slug)),
    );
  } else {
    evidence = weakInferred(
      `${direct} page(s) share a direct [[link]] with ${start.path}; ${all.length - direct} more are ` +
        `2 or more hops away, where a chain of links does not show that the pages are related.`,
      prov(graph, all.map((f) => f.slug)),
    );
  }
  return {
    query_type: "neighbors",
    page: start.path,
    depth,
    count: all.length,
    neighbors,
    truncated: all.length > neighbors.length,
    evidence,
  };
}

/** Pages that no other page links to. System pages are not reported, but their links count. */
export function queryOrphans(graph: WikiGraph, opts: { limit?: number } = {}): WikiGraphQueryResult {
  const limit = clampInt(opts.limit, WIKI_GRAPH_DEFAULT_LIMIT, 1, WIKI_GRAPH_MAX_LIMIT);
  const all = [...graph.nodes.values()]
    .filter((n) => !n.system && n.inDegree === 0)
    .sort((a, b) => a.slug.localeCompare(b.slug));
  const orphans = all.slice(0, limit).map((n) => ({ page: n.path, title: n.title, outDegree: n.outDegree }));
  const evidence =
    all.length === 0
      ? strongDeterministic(`Every page has at least one incoming [[link]] (${graph.nodes.size} pages checked).`)
      : absentUnsupported(
          `${all.length} page(s) have no incoming [[link]]: nothing in the wiki points to them, so ` +
            `the graph cannot say what they relate to.`,
          prov(graph, all.map((n) => n.slug)),
        );
  return {
    query_type: "orphans",
    count: all.length,
    orphans,
    truncated: all.length > orphans.length,
    evidence,
  };
}

/** `[[links]]` whose target is no page, and bare links whose name several pages share. */
export function queryBrokenLinks(graph: WikiGraph, opts: { limit?: number } = {}): WikiGraphQueryResult {
  const limit = clampInt(opts.limit, WIKI_GRAPH_DEFAULT_LIMIT, 1, WIKI_GRAPH_MAX_LIMIT);
  const byFrom = <T extends { from: string; target: string }>(a: T, b: T) =>
    a.from.localeCompare(b.from) || a.target.localeCompare(b.target);
  const broken = [...graph.broken].sort(byFrom);
  const ambiguous = [...graph.ambiguous].sort(byFrom);
  const evidence =
    broken.length === 0 && ambiguous.length === 0
      ? strongDeterministic(`Every [[link]] resolves to exactly one page (${graph.nodes.size} pages checked).`)
      : absentUnsupported(
          `${broken.length} [[link]](s) point to no page` +
            (ambiguous.length > 0 ? ` and ${ambiguous.length} name a page that is not unique` : "") +
            `; what they refer to is not in the wiki.`,
          prov(graph, new Set([...broken, ...ambiguous].map((b) => b.from))),
        );
  return {
    query_type: "broken_links",
    count: broken.length,
    broken_links: broken.slice(0, limit).map((b) => ({
      page: graph.nodes.get(b.from)!.path,
      link: b.target,
      snippet: b.snippet,
    })),
    ambiguous_count: ambiguous.length,
    ambiguous_links: ambiguous.slice(0, limit).map((a) => ({
      page: graph.nodes.get(a.from)!.path,
      link: a.target,
      snippet: a.snippet,
      candidates: a.candidates.map((c) => c + ".md"),
    })),
    truncated: broken.length > limit || ambiguous.length > limit,
    evidence,
  };
}

/**
 * Shortest chain of links between two pages, by breadth-first search with a hard depth cap.
 * `directed: false` (the default) follows links both ways; `directed: true` only from a page
 * to the pages it links to.
 */
export function queryShortestPath(
  graph: WikiGraph,
  from: string,
  to: string,
  opts: { maxDepth?: number; directed?: boolean; includeSystem?: boolean } = {},
): WikiGraphQueryResult {
  const a = resolvePageRef(graph, from);
  if ("error" in a) return { ...unknownPage("shortest_path", from, a), from, to };
  const b = resolvePageRef(graph, to);
  if ("error" in b) return { ...unknownPage("shortest_path", to, b), from, to };
  const maxDepth = clampInt(opts.maxDepth, WIKI_GRAPH_DEFAULT_PATH_DEPTH, 1, WIKI_GRAPH_MAX_PATH_DEPTH);
  const directed = opts.directed === true;
  const includeSystem = opts.includeSystem === true;
  const start = graph.nodes.get(a.slug)!;
  const goal = graph.nodes.get(b.slug)!;
  const base = { query_type: "shortest_path", from: start.path, to: goal.path, directed, max_depth: maxDepth };

  if (a.slug === b.slug) {
    return {
      ...base,
      found: true,
      hops: 0,
      path: [pageRef(graph, a.slug)],
      evidence: strongDeterministic(`${start.path} is both ends of the path.`, [{ wikiPage: start.path }]),
    };
  }

  // The two ends are always usable; system pages in between only when asked for.
  const usable = (slug: string) => includeSystem || slug === b.slug || !graph.nodes.get(slug)!.system;
  type Step = { prev: string; edge: WikiGraphEdge };
  const stepsFrom = (current: string): Array<[string, WikiGraphEdge]> => [
    ...(graph.out.get(current) ?? []).map((e): [string, WikiGraphEdge] => [e.to, e]),
    ...(directed ? [] : (graph.in.get(current) ?? []).map((e): [string, WikiGraphEdge] => [e.from, e])),
  ];
  const cameFrom = new Map<string, Step>();
  const visited = new Set([a.slug]);
  let frontier = [a.slug];
  let reached = false;
  for (let hop = 1; hop <= maxDepth && frontier.length > 0 && !reached; hop++) {
    const next: string[] = [];
    for (const current of frontier) {
      const steps = stepsFrom(current);
      steps.sort((x, y) => x[0].localeCompare(y[0])); // same graph, same path
      for (const [slug, edge] of steps) {
        if (visited.has(slug) || !usable(slug)) continue;
        visited.add(slug);
        cameFrom.set(slug, { prev: current, edge });
        if (slug === b.slug) { reached = true; break; }
        next.push(slug);
      }
      if (reached) break;
    }
    frontier = next;
  }

  if (!reached) {
    // The cap only cut the search short if the last pages reached still lead somewhere new.
    // When they do not, everything reachable was searched and "no path" is certain.
    const capHit = frontier.some((current) =>
      stepsFrom(current).some(([slug]) => !visited.has(slug) && usable(slug)));
    const rationale = capHit
      ? `No path from ${start.path} to ${goal.path} within ${maxDepth} hop(s); the search stopped at the ` +
        `depth cap, so a longer path may exist.`
      : `No chain of ${directed ? "outgoing " : ""}[[links]] connects ${start.path} and ${goal.path}` +
        (includeSystem ? "." : " (system pages such as index.md are left out).");
    return {
      ...base,
      found: false,
      depth_cap_reached: capHit,
      evidence: capHit
        ? absentUnsupported(rationale, [{ wikiPage: start.path }, { wikiPage: goal.path }])
        : absentDeterministic(rationale, [{ wikiPage: start.path }, { wikiPage: goal.path }]),
    };
  }

  const slugs: string[] = [b.slug];
  const edges: WikiGraphEdge[] = [];
  for (let cur = b.slug; cur !== a.slug; ) {
    const step = cameFrom.get(cur)!;
    edges.unshift(step.edge);
    slugs.unshift(step.prev);
    cur = step.prev;
  }
  const hops = edges.length;
  const rationale =
    hops === 1
      ? `${graph.nodes.get(edges[0]!.from)!.path} links directly to ${graph.nodes.get(edges[0]!.to)!.path}.`
      : `${hops} links connect the two pages. Each link is real, but a chain of links does not show ` +
        `that the two ends are related.`;
  return {
    ...base,
    found: true,
    hops,
    path: slugs.map((s) => pageRef(graph, s)),
    links: edges.map((e) => ({
      from: graph.nodes.get(e.from)!.path,
      to: graph.nodes.get(e.to)!.path,
      link: e.target,
      snippet: e.snippet,
    })),
    evidence: hops === 1 ? strongDeterministic(rationale, prov(graph, slugs)) : weakInferred(rationale, prov(graph, slugs)),
  };
}

export const WIKI_GRAPH_QUERY_TYPES = ["backlinks", "neighbors", "orphans", "broken_links", "shortest_path"] as const;
export type WikiGraphQueryType = (typeof WIKI_GRAPH_QUERY_TYPES)[number];

/** Dispatch a `wiki_graph` call. Throws on a bad `query_type` or a missing argument. */
export function runWikiGraphQuery(graph: WikiGraph, args: Record<string, unknown>): WikiGraphQueryResult {
  const queryType = args.query_type as string | undefined;
  const need = (name: string): string => {
    const v = args[name];
    if (typeof v !== "string" || v.trim() === "") {
      throw new Error(`wiki_graph ${queryType}: "${name}" is required`);
    }
    return v;
  };
  const limit = args.limit as number | undefined;
  const includeSystem = args.include_system === true;
  switch (queryType) {
    case "backlinks":
      return queryBacklinks(graph, need("page"), { limit });
    case "neighbors":
      return queryNeighbors(graph, need("page"), { depth: args.depth as number | undefined, includeSystem, limit });
    case "orphans":
      return queryOrphans(graph, { limit });
    case "broken_links":
      return queryBrokenLinks(graph, { limit });
    case "shortest_path":
      return queryShortestPath(graph, need("from"), need("to"), {
        maxDepth: args.max_depth as number | undefined,
        directed: args.directed === true,
        includeSystem,
      });
    default:
      throw new Error(
        `Unknown wiki_graph query_type: "${queryType}". Expected: ${WIKI_GRAPH_QUERY_TYPES.join(" | ")}`,
      );
  }
}
