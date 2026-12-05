import { describe, it, expect } from "vitest";
import {
  computeWikiGraph,
  queryBacklinks,
  queryBrokenLinks,
  queryNeighbors,
  queryOrphans,
  queryShortestPath,
  resolvePageRef,
  runWikiGraphQuery,
  type WikiGraphPage,
} from "./wiki-graph.js";

function page(path: string, content: string, title = path): WikiGraphPage {
  const links = [...content.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]!.split("|")[0]!.trim());
  return { path, title, links, content };
}

const isSystem = (p: string) => p === "index.md" || p.endsWith("/index.md");

// a -> b -> c -> d, e is alone, index links to all of them
const CHAIN: WikiGraphPage[] = [
  page("a.md", "Intro.\nSee [[b]] for the next step.\nAnd again [[b|the same page]]."),
  page("b.md", "Goes on to [[c.md]]."),
  page("c.md", "Ends at [[topic/d]]."),
  page("topic/d.md", "Last page, points at itself: [[d]]."),
  page("e.md", "Nothing links here except the index."),
  page("index.md", "- [[a]]\n- [[b]]\n- [[c]]\n- [[topic/d]]"),
];

describe("computeWikiGraph", () => {
  it("resolves by slug, by .md path and by unique basename, once per page pair", () => {
    const g = computeWikiGraph(CHAIN, isSystem);
    expect(g.out.get("a")!.map((e) => e.to)).toEqual(["b"]);
    expect(g.out.get("b")!.map((e) => e.to)).toEqual(["c"]);
    expect(g.out.get("c")!.map((e) => e.to)).toEqual(["topic/d"]);
    expect(g.out.get("topic/d")).toBeUndefined(); // the self-link is dropped
    expect(g.nodes.get("b")).toMatchObject({ inDegree: 2, outDegree: 1, system: false });
    expect(g.nodes.get("index")!.system).toBe(true);
    expect(g.out.get("a")![0]!.snippet).toBe("See [[b]] for the next step.");
  });

  it("separates broken links from ambiguous ones", () => {
    const g = computeWikiGraph([
      page("x/note.md", "one"),
      page("y/note.md", "two"),
      page("home.md", "[[note]] and [[x/note]] and [[missing-page]]"),
    ]);
    expect(g.out.get("home")!.map((e) => e.to)).toEqual(["x/note"]);
    expect(g.broken).toEqual([{ from: "home", target: "missing-page", snippet: expect.stringContaining("[[missing-page]]") }]);
    expect(g.ambiguous).toHaveLength(1);
    expect(g.ambiguous[0]).toMatchObject({ from: "home", target: "note", candidates: ["x/note", "y/note"] });
  });

  it("takes each link's snippet from the first line it appears on, aliases included", () => {
    const g = computeWikiGraph([
      page("b.md", ""), page("c.md", ""),
      page("a.md", "No links here.\n  Two on one line: [[b|Bee]] and [[ c ]].  \nAgain [[b]] later.\n[[gone]]"),
    ]);
    expect(g.out.get("a")!.map((e) => [e.to, e.snippet])).toEqual([
      ["b", "Two on one line: [[b|Bee]] and [[ c ]]."],
      ["c", "Two on one line: [[b|Bee]] and [[ c ]]."],
    ]);
    expect(g.broken[0]!.snippet).toBe("[[gone]]");
  });

  it("builds a page with thousands of links in one pass", () => {
    const n = 6000;
    const pages = Array.from({ length: n }, (_, i) => page(`p${i}.md`, ""));
    pages.push(page("index.md", pages.map((_, i) => `- [[p${i}]] — page ${i}`).join("\n")));
    const g = computeWikiGraph(pages, isSystem);
    expect(g.out.get("index")).toHaveLength(n);
    expect(g.out.get("index")![n - 1]!.snippet).toBe(`- [[p${n - 1}]] — page ${n - 1}`);
  });

  it("accepts Windows separators in page paths", () => {
    const g = computeWikiGraph([page("topic\\d.md", "x"), page("a.md", "[[topic/d]]")]);
    expect(g.out.get("a")!.map((e) => e.to)).toEqual(["topic/d"]);
  });
});

describe("resolvePageRef", () => {
  const g = computeWikiGraph([page("x/note.md", ""), page("y/note.md", ""), page("solo.md", "")]);
  it("finds a page by slug, path or unique basename", () => {
    expect(resolvePageRef(g, "solo")).toEqual({ slug: "solo" });
    expect(resolvePageRef(g, "solo.md")).toEqual({ slug: "solo" });
    expect(resolvePageRef(g, "x/note")).toEqual({ slug: "x/note" });
  });
  it("reports unknown and ambiguous names", () => {
    expect(resolvePageRef(g, "nope")).toMatchObject({ error: expect.stringContaining("no wiki page") });
    expect(resolvePageRef(g, "note")).toMatchObject({ candidates: ["x/note", "y/note"] });
  });
});

describe("backlinks", () => {
  const g = computeWikiGraph(CHAIN, isSystem);
  it("lists linking pages with the link line, strong and deterministic", () => {
    const r = queryBacklinks(g, "b");
    expect(r.count).toBe(2);
    expect(r.backlinks).toEqual([
      { page: "a.md", title: "a.md", link: "b", snippet: "See [[b]] for the next step." },
      { page: "index.md", title: "index.md", system: true, link: "b", snippet: "- [[b]]" },
    ]);
    expect(r.evidence).toMatchObject({ confidence: "strong", basis: "deterministic", abstain: false });
  });
  it("abstains when nothing links to the page", () => {
    const r = queryBacklinks(g, "e.md");
    expect(r.count).toBe(0);
    expect(r.evidence).toMatchObject({ confidence: "absent", abstain: true });
  });
  it("abstains on an unknown page and honours limit", () => {
    expect(queryBacklinks(g, "ghost")).toMatchObject({ error: expect.any(String), evidence: { abstain: true } });
    const r = queryBacklinks(g, "b", { limit: 1 });
    expect(r.backlinks).toHaveLength(1);
    expect(r.truncated).toBe(true);
    expect(r.count).toBe(2);
  });
});

describe("neighbors", () => {
  const g = computeWikiGraph(CHAIN, isSystem);
  it("depth 1 follows links both ways and leaves system pages out", () => {
    const r = queryNeighbors(g, "b");
    expect((r.neighbors as Array<{ page: string }>).map((n) => n.page)).toEqual(["a.md", "c.md"]);
    expect(r.neighbors).toContainEqual({ page: "a.md", title: "a.md", hops: 1, direction: "incoming", via: "b.md" });
    expect(r.neighbors).toContainEqual({ page: "c.md", title: "c.md", hops: 1, direction: "outgoing", via: "b.md" });
    expect(r.evidence).toMatchObject({ confidence: "strong", basis: "deterministic" });
  });
  it("depth 2 reaches further and is weak / inferred", () => {
    const r = queryNeighbors(g, "b", { depth: 2 });
    expect((r.neighbors as Array<{ page: string; hops: number }>).map((n) => [n.page, n.hops])).toEqual([
      ["a.md", 1], ["c.md", 1], ["topic/d.md", 2],
    ]);
    expect(r.evidence).toMatchObject({ confidence: "weak", basis: "inferred", abstain: false });
  });
  it("include_system walks through the index, and depth is clamped", () => {
    const r = queryNeighbors(g, "a", { includeSystem: true, depth: 99 });
    expect(r.depth).toBe(3);
    expect((r.neighbors as Array<{ page: string }>).map((n) => n.page)).toContain("index.md");
  });
  it("abstains for a page with no neighbours", () => {
    expect(queryNeighbors(g, "e").evidence).toMatchObject({ confidence: "absent", abstain: true });
  });
});

describe("orphans and broken_links", () => {
  it("reports pages without incoming links, counting links from system pages", () => {
    const r = queryOrphans(computeWikiGraph(CHAIN, isSystem));
    expect(r.orphans).toEqual([{ page: "e.md", title: "e.md", outDegree: 0 }]);
    expect(r.evidence).toMatchObject({ confidence: "absent", basis: "unsupported", abstain: true });
  });
  it("is strong when there is nothing to report", () => {
    const g = computeWikiGraph([page("a.md", "[[b]]"), page("b.md", "[[a]]")]);
    expect(queryOrphans(g)).toMatchObject({ count: 0, evidence: { confidence: "strong", abstain: false } });
    expect(queryBrokenLinks(g)).toMatchObject({ count: 0, ambiguous_count: 0, evidence: { confidence: "strong" } });
  });
  it("lists broken and ambiguous links and abstains", () => {
    const g = computeWikiGraph([
      page("x/note.md", ""), page("y/note.md", ""), page("home.md", "see [[note]]\nand [[gone]]"),
    ]);
    const r = queryBrokenLinks(g);
    expect(r.broken_links).toEqual([{ page: "home.md", link: "gone", snippet: "and [[gone]]" }]);
    expect(r.ambiguous_links).toEqual([
      { page: "home.md", link: "note", snippet: "see [[note]]", candidates: ["x/note.md", "y/note.md"] },
    ]);
    expect(r.evidence).toMatchObject({ confidence: "absent", basis: "unsupported", abstain: true });
  });
});

describe("shortest_path", () => {
  const g = computeWikiGraph(CHAIN, isSystem);
  it("a direct link is strong", () => {
    const r = queryShortestPath(g, "a", "b");
    expect(r).toMatchObject({ found: true, hops: 1 });
    expect(r.evidence).toMatchObject({ confidence: "strong", basis: "deterministic" });
  });
  it("a multi-hop path is weak / inferred and returns the sequence with its links", () => {
    const r = queryShortestPath(g, "a", "d");
    expect(r.hops).toBe(3);
    expect((r.path as Array<{ page: string }>).map((p) => p.page)).toEqual(["a.md", "b.md", "c.md", "topic/d.md"]);
    expect((r.links as Array<{ from: string; to: string }>).map((l) => `${l.from}>${l.to}`)).toEqual([
      "a.md>b.md", "b.md>c.md", "c.md>topic/d.md",
    ]);
    expect(r.evidence).toMatchObject({ confidence: "weak", basis: "inferred", abstain: false });
  });
  it("undirected by default, directed on request", () => {
    expect(queryShortestPath(g, "d", "a")).toMatchObject({ found: true, hops: 3 });
    const r = queryShortestPath(g, "d", "a", { directed: true });
    expect(r).toMatchObject({ found: false, depth_cap_reached: false });
    expect(r.evidence).toMatchObject({ confidence: "absent", basis: "deterministic", abstain: true });
  });
  it("does not shortcut through the index unless asked", () => {
    expect(queryShortestPath(g, "a", "e")).toMatchObject({ found: false });
    const viaIndex = computeWikiGraph([...CHAIN.slice(0, 5), page("index.md", "[[a]] [[e]]")], isSystem);
    expect(queryShortestPath(viaIndex, "a", "e")).toMatchObject({ found: false });
    expect(queryShortestPath(viaIndex, "a", "e", { includeSystem: true })).toMatchObject({ found: true, hops: 2 });
  });
  it("abstains as unsupported when the depth cap stops the search", () => {
    const r = queryShortestPath(g, "a", "d", { maxDepth: 2 });
    expect(r).toMatchObject({ found: false, depth_cap_reached: true, max_depth: 2 });
    expect(r.evidence).toMatchObject({ confidence: "absent", basis: "unsupported", abstain: true });
  });
  it("does not blame the cap when everything reachable was searched", () => {
    // a -> b, c is isolated: one hop exhausts what a can reach, so no longer path can exist
    const small = computeWikiGraph([page("a.md", "[[b]]"), page("b.md", ""), page("c.md", "")]);
    const r = queryShortestPath(small, "a", "c", { maxDepth: 1 });
    expect(r).toMatchObject({ found: false, depth_cap_reached: false });
    expect(r.evidence).toMatchObject({ confidence: "absent", basis: "deterministic", abstain: true });
    // the only way on from the last page is a system page, which the walk may not use
    const sys = computeWikiGraph([page("a.md", "[[b]]"), page("b.md", "[[index]]"), page("index.md", "[[c]]"), page("c.md", "")], isSystem);
    expect(queryShortestPath(sys, "a", "c", { maxDepth: 1, directed: true })).toMatchObject({ found: false, depth_cap_reached: false });
    expect(queryShortestPath(sys, "a", "c", { maxDepth: 1, directed: true, includeSystem: true })).toMatchObject({ found: false, depth_cap_reached: true });
  });

  it("handles the same page and unknown pages", () => {
    expect(queryShortestPath(g, "a", "a.md")).toMatchObject({ found: true, hops: 0 });
    expect(queryShortestPath(g, "a", "ghost")).toMatchObject({ error: expect.any(String), evidence: { abstain: true } });
  });
  it("stays bounded on a long chain", () => {
    const pages = Array.from({ length: 5000 }, (_, i) => page(`p${i}.md`, i < 4999 ? `[[p${i + 1}]]` : ""));
    const big = computeWikiGraph(pages);
    const r = queryShortestPath(big, "p0", "p4999", { maxDepth: 999 });
    expect(r).toMatchObject({ found: false, depth_cap_reached: true, max_depth: 10 });
  });
});

describe("runWikiGraphQuery", () => {
  const g = computeWikiGraph(CHAIN, isSystem);
  it("dispatches on query_type", () => {
    expect(runWikiGraphQuery(g, { query_type: "backlinks", page: "b" }).query_type).toBe("backlinks");
    expect(runWikiGraphQuery(g, { query_type: "orphans" }).query_type).toBe("orphans");
    expect(runWikiGraphQuery(g, { query_type: "shortest_path", from: "a", to: "c", directed: true })).toMatchObject({ hops: 2 });
  });
  it("rejects an unknown query_type and missing arguments", () => {
    expect(() => runWikiGraphQuery(g, { query_type: "nope" })).toThrow(/Unknown wiki_graph query_type/);
    expect(() => runWikiGraphQuery(g, {})).toThrow(/Unknown wiki_graph query_type/);
    expect(() => runWikiGraphQuery(g, { query_type: "backlinks" })).toThrow(/"page" is required/);
    expect(() => runWikiGraphQuery(g, { query_type: "shortest_path", from: "a" })).toThrow(/"to" is required/);
  });
});
