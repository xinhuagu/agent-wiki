import { describe, it, expect } from "vitest";
import {
  buildSearchEnvelope,
  downgradeForContradictions,
  downgradeForReadPage,
  downgradeForSourceDrift,
  downgradeForSourceMismatch,
  ABSOLUTE_FLOOR,
  MAX_COUNTER_PAGES_NAMED,
} from "./evidence-search.js";
import type { SearchResult } from "./search.js";

function r(path: string, score: number): SearchResult {
  return { path, score, snippet: "" };
}

describe("buildSearchEnvelope", () => {
  it("returns absent + abstain on empty result list, with empty provenance", () => {
    const env = buildSearchEnvelope([], "anything");
    expect(env.confidence).toBe("absent");
    expect(env.abstain).toBe(true);
    expect(env.basis).toBe("unsupported");
    expect(env.provenance).toEqual([]);
  });

  it("abstains when top1 is below the absolute floor and clears provenance", () => {
    const env = buildSearchEnvelope(
      [r("a.md", ABSOLUTE_FLOOR - 0.1), r("b.md", 0.1)],
      "weak query",
    );
    expect(env.confidence).toBe("absent");
    expect(env.abstain).toBe(true);
    expect(env.provenance).toEqual([]);
    // Rationale still mentions what came back so a debugger can see it.
    expect(env.rationale).toMatch(/a\.md/);
    expect(env.rationale).toMatch(/absolute floor/);
  });

  it("returns strong when top1 dominates top2 (≥ 2× ratio)", () => {
    const env = buildSearchEnvelope([r("a.md", 10), r("b.md", 4)], "clear winner");
    expect(env.confidence).toBe("strong");
    expect(env.abstain).toBe(false);
    expect(env.basis).toBe("synthesized");
  });

  it("returns weak when top1 is close to top2 (< 2× ratio)", () => {
    const env = buildSearchEnvelope([r("a.md", 5), r("b.md", 4)], "ambiguous");
    expect(env.confidence).toBe("weak");
    expect(env.abstain).toBe(false);
    expect(env.rationale).toMatch(/multiple plausible/);
  });

  it("returns strong when there is only one result above the floor", () => {
    const env = buildSearchEnvelope([r("a.md", 5)], "single result");
    expect(env.confidence).toBe("strong");
  });

  it("populates provenance with up to top 3 wiki pages on non-abstain", () => {
    const results = [r("a.md", 10), r("b.md", 4), r("c.md", 3), r("d.md", 2)];
    const env = buildSearchEnvelope(results, "x");
    expect(env.provenance).toHaveLength(3);
    expect(env.provenance.map((p) => p.wikiPage)).toEqual([
      "wiki/a.md",
      "wiki/b.md",
      "wiki/c.md",
    ]);
  });
});

describe("downgradeForReadPage", () => {
  const baseEnvelope = buildSearchEnvelope(
    [{ path: "p.md", score: 10, snippet: "" }, { path: "q.md", score: 4, snippet: "" }],
    "test",
  );

  it("leaves envelope unchanged for grounded pages with sources", () => {
    const env = downgradeForReadPage(baseEnvelope, { sources: ["raw/x.md"] });
    expect(env.confidence).toBe(baseEnvelope.confidence);
    expect(env.rationale).toBe(baseEnvelope.rationale);
    expect(env.provenance).toEqual(baseEnvelope.provenance);
  });

  it("leaves envelope unchanged for explicit synthesis pages without sources", () => {
    const env = downgradeForReadPage(baseEnvelope, { sources: [], synthesis: true });
    expect(env.confidence).toBe(baseEnvelope.confidence);
  });

  it("drops one tier for unsupported pages (no sources, no synthesis)", () => {
    const env = downgradeForReadPage(baseEnvelope, { sources: [] });
    expect(env.confidence).toBe("weak"); // strong → weak
    expect(env.rationale).toMatch(/no sources/);
  });

  it("drops one tier for legacyUnsupported pages", () => {
    const env = downgradeForReadPage(baseEnvelope, {
      sources: ["raw/x.md"],
      legacyUnsupported: true,
    });
    expect(env.confidence).toBe("weak");
    expect(env.rationale).toMatch(/legacyUnsupported/);
  });

  it("drops two tiers when both flags fire (strong → absent), clearing provenance", () => {
    const env = downgradeForReadPage(baseEnvelope, { sources: [], legacyUnsupported: true });
    expect(env.confidence).toBe("absent");
    expect(env.abstain).toBe(true);
    expect(env.provenance).toEqual([]);
  });

  it("notes stale page in rationale without changing tier", () => {
    const oldDate = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
    const env = downgradeForReadPage(baseEnvelope, {
      sources: ["raw/x.md"],
      lastEditISO: oldDate,
    });
    expect(env.confidence).toBe(baseEnvelope.confidence);
    expect(env.rationale).toMatch(/last edited \d+ days ago/);
  });

  it("ignores malformed lastEditISO and does not add a stale note", () => {
    const env = downgradeForReadPage(baseEnvelope, {
      sources: ["raw/x.md"],
      lastEditISO: "not-a-date",
    });
    expect(env.rationale).toBe(baseEnvelope.rationale);
  });
});

describe("downgradeForContradictions", () => {
  const strong = () => buildSearchEnvelope([r("a.md", 10), r("b.md", 4)], "q");
  const dispute = (page: string, claim = "released in year") => ({ page, claim });

  it("returns the same envelope object when nothing is disputed", () => {
    const env = strong();
    expect(downgradeForContradictions(env, [])).toBe(env);
    expect(downgradeForContradictions(env, [{ page: "a.md", disputes: [] }])).toBe(env);
  });

  it("drops strong to weak, names the counter page and cites it", () => {
    const env = strong();
    const out = downgradeForContradictions(env, [{ page: "a.md", disputes: [dispute("c.md")] }]);
    expect(out.confidence).toBe("weak");
    expect(out.abstain).toBe(false);
    expect(out.basis).toBe(env.basis);
    expect(out.rationale).toContain(env.rationale);
    expect(out.rationale).toMatch(/wiki\/a\.md conflicts with wiki\/c\.md on "released in year"/);
    expect(out.provenance).toContainEqual({ wikiPage: "wiki/c.md" });
    expect(env.confidence).toBe("strong"); // the input is not mutated
  });

  it("names a pair once when both of its pages are among the results", () => {
    const out = downgradeForContradictions(strong(), [
      { page: "a.md", disputes: [dispute("b.md")] },
      { page: "b.md", disputes: [dispute("a.md"), dispute("c.md")] },
    ]);
    expect(out.rationale).toMatch(/Disputed: wiki\/a\.md conflicts with wiki\/b\.md on "released in year"; wiki\/b\.md conflicts with wiki\/c\.md on "released in year"\./);
    expect(out.rationale.match(/conflicts with/g)).toHaveLength(2);
  });

  it("keeps weak at weak and does not cite a page twice", () => {
    const env = buildSearchEnvelope([r("a.md", 5), r("b.md", 4)], "q");
    expect(env.confidence).toBe("weak");
    const out = downgradeForContradictions(env, [{ page: "a.md", disputes: [dispute("b.md"), dispute("b.md", "N fps")] }]);
    expect(out.confidence).toBe("weak");
    expect(out.rationale).toMatch(/and 1 more claim\(s\)/);
    expect(out.provenance.filter((p) => p.wikiPage === "wiki/b.md")).toHaveLength(1);
  });

  it("leaves an abstaining envelope alone", () => {
    const env = buildSearchEnvelope([], "q");
    expect(downgradeForContradictions(env, [{ page: "a.md", disputes: [dispute("c.md")] }])).toBe(env);
  });

  it("names and cites only the first few counter pages, and counts the rest", () => {
    const env = strong();
    const counter = ["c.md", "d.md", "e.md", "f.md", "g.md"];
    const out = downgradeForContradictions(env, [{ page: "a.md", disputes: counter.map((p) => dispute(p)) }]);
    expect(MAX_COUNTER_PAGES_NAMED).toBe(3);
    expect(out.rationale).toMatch(/wiki\/a\.md conflicts with wiki\/c\.md, wiki\/d\.md, wiki\/e\.md and 2 more page\(s\) on "released in year"/);
    expect(out.rationale).not.toContain("wiki/f.md");
    const cited = out.provenance.map((p) => p.wikiPage);
    expect(cited).toEqual(expect.arrayContaining(["wiki/c.md", "wiki/d.md", "wiki/e.md"]));
    expect(cited).not.toContain("wiki/f.md");
    expect(cited).not.toContain("wiki/g.md");
  });
});

describe("downgradeForSourceDrift", () => {
  const strong = () => buildSearchEnvelope([r("a.md", 10), r("b.md", 4)], "q");
  const moved = { source: "raw/report.xlsx", detail: "has changed since this page was written" };

  it("returns the same envelope object when nothing drifted", () => {
    const env = strong();
    expect(downgradeForSourceDrift(env, [])).toBe(env);
    expect(downgradeForSourceDrift(env, [{ page: "a.md", sources: [] }])).toBe(env);
  });

  it("drops strong to weak and says which source moved", () => {
    const env = strong();
    const out = downgradeForSourceDrift(env, [{ page: "a.md", sources: [moved] }]);
    expect(out.confidence).toBe("weak");
    expect(out.abstain).toBe(false);
    expect(out.provenance).toEqual(env.provenance);
    expect(out.rationale).toContain("cited raw source has changed since this page was written");
    expect(out.rationale).toContain("wiki/a.md: raw/report.xlsx has changed");
    expect(env.confidence).toBe("strong");
  });

  it("keeps weak at weak and leaves an abstaining envelope alone", () => {
    const weak = buildSearchEnvelope([r("a.md", 5), r("b.md", 4)], "q");
    expect(downgradeForSourceDrift(weak, [{ page: "a.md", sources: [moved] }]).confidence).toBe("weak");
    const none = buildSearchEnvelope([], "q");
    expect(downgradeForSourceDrift(none, [{ page: "a.md", sources: [moved] }])).toBe(none);
  });
});

describe("downgradeForSourceMismatch", () => {
  const strong = () => buildSearchEnvelope([r("a.md", 10), r("b.md", 4)], "q");
  const said = (n: number) => ({ source: "raw/runbook.md", pageSays: `Snapshots are kept for ${n} days`, sourceSays: "Snapshots are kept for 30 days" });

  it("returns the same envelope object when no cited page has a mismatch", () => {
    const env = strong();
    expect(downgradeForSourceMismatch(env, [])).toBe(env);
    expect(downgradeForSourceMismatch(env, [{ page: "a.md", mismatches: [] }])).toBe(env);
  });

  it("drops strong to weak and quotes the page and the source", () => {
    const env = strong();
    const out = downgradeForSourceMismatch(env, [{ page: "a.md", mismatches: [said(14), said(7)] }]);
    expect(out.confidence).toBe("weak");
    expect(out.abstain).toBe(false);
    expect(out.provenance).toEqual(env.provenance);
    expect(out.rationale).toContain('Source mismatch: wiki/a.md says "Snapshots are kept for 14 days", raw/runbook.md says "Snapshots are kept for 30 days" (and 1 more).');
    expect(env.confidence).toBe("strong");
  });

  it("leaves an abstaining envelope alone", () => {
    const none = buildSearchEnvelope([], "q");
    expect(downgradeForSourceMismatch(none, [{ page: "a.md", mismatches: [said(14)] }])).toBe(none);
  });
});
