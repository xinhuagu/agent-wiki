/**
 * The contradiction detector's score on a labelled set of page pairs (plan A1).
 *
 * Every case is scored alone: its two pages, and a reconciliation page if it has one, are
 * the whole wiki the detector sees. The test prints recall for each labelled kind and
 * precision for each kind of finding, and fails when either falls below the baseline
 * recorded below and in docs/contradictions-and-onboarding-plan.md. When a change does
 * better, raise the baseline in both places, so the gain cannot be lost unnoticed.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import yaml from "js-yaml";
import { Wiki, type Contradiction, type WikiPage } from "../wiki.js";
import { findCandidates } from "../dispute-candidates.js";

type Label = "date" | "number" | "negation" | "attribute" | "none";

interface PageSpec {
  title: string;
  body: string;
  tags?: string[];
  frontmatter?: Record<string, unknown>;
}

interface Case {
  id: string;
  label: Label;
  why: string;
  a: PageSpec;
  b: PageSpec;
  reconciliation?: { claims: string[] };
}

/**
 * Recorded scores. Recall: of the pairs labelled with a kind, the share found. Precision:
 * of the pairs a rule reported, the share that truly contradict.
 */
const BASELINE = {
  recall: { date: 0.9, number: 1, negation: 1, attribute: 0.5, all: 0.88 },
  precision: { date: 1, number: 1, version: 1, negation: 1, attribute: 1, all: 1 },
};

/**
 * Dispute candidates (plan A5), scored with every case in one wiki, where every page shares
 * a tag with almost every other: a page's own pair competes with all the others. Missed:
 * of the true pairs the detector misses, the share among the first three candidates for
 * their page. Ranking: the same for every true pair, with the detector's pairs kept in.
 */
const CANDIDATE_BASELINE = { missed: 1, ranking: 0.94 };
const FIRST = 3;

/** The kinds of finding the detector reports, one per rule. */
const RULES = ["date", "number", "version", "negation", "attribute"];

const CASES = yaml.load(readFileSync(join(import.meta.dirname, "fixtures", "contradiction-set.yaml"), "utf-8")) as Case[];

function pageText(spec: PageSpec): string {
  const fm = { title: spec.title, type: "concept", tags: spec.tags ?? ["topic"], ...spec.frontmatter };
  return `---\n${yaml.dump(fm, { lineWidth: -1 })}---\n${spec.body}\n`;
}

/** What the detector reports between the two pages of a case, open and settled. */
function detect(wiki: Wiki, c: Case): { active: Contradiction[]; reconciled: Contradiction[] } {
  const dir = join(wiki.config.wikiDir, c.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.md"), pageText(c.a));
  writeFileSync(join(dir, "b.md"), pageText(c.b));
  const paths = [`${c.id}/a.md`, `${c.id}/b.md`];
  if (c.reconciliation) {
    const fm = { title: "Reconciliation", type: "synthesis", reconciles: paths, reconciled_claims: c.reconciliation.claims };
    writeFileSync(join(dir, "reconciliation.md"), `---\n${yaml.dump(fm)}---\nBoth sides quoted and settled.\n`);
    paths.push(`${c.id}/reconciliation.md`);
  }
  const pages = new Map<string, WikiPage>();
  for (const p of paths) pages.set(p, wiki.read(p)!);
  const { active, reconciled } = wiki.contradictionState(pages);
  return { active, reconciled };
}

interface Scored {
  case: Case;
  found: Contradiction[];
  settled: Contradiction[];
}

const ratio = (part: number, whole: number) => (whole === 0 ? 1 : Math.round((part / whole) * 100) / 100);

function score(results: Scored[]) {
  const truths: Label[] = ["date", "number", "negation", "attribute"];
  const recall: Record<string, { found: number; total: number }> = {};
  for (const kind of [...truths, "all"]) {
    const labelled = results.filter((r) => (kind === "all" ? r.case.label !== "none" : r.case.label === kind));
    recall[kind] = { found: labelled.filter((r) => r.found.length > 0).length, total: labelled.length };
  }
  const precision: Record<string, { right: number; reported: number }> = {};
  for (const kind of [...RULES, "all"]) {
    const reported = results.filter((r) => r.found.some((f) => kind === "all" || f.kind === kind));
    precision[kind] = { right: reported.filter((r) => r.case.label !== "none").length, reported: reported.length };
  }
  return { recall, precision };
}

describe("contradiction detector on the labelled set", () => {
  let root: string;
  let results: Scored[];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "contradiction-set-"));
    Wiki.init(root);
    const wiki = new Wiki(root);
    results = CASES.map((c) => {
      const { active, reconciled } = detect(wiki, c);
      return { case: c, found: active, settled: reconciled };
    });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("is a set of at least 60 pairs, about half of them tempting non-contradictions", () => {
    const ids = CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(CASES.length).toBeGreaterThanOrEqual(60);
    const none = CASES.filter((c) => c.label === "none").length;
    expect(none / CASES.length).toBeGreaterThanOrEqual(0.45);
    for (const c of CASES) expect(["date", "number", "negation", "attribute", "none"]).toContain(c.label);
  });

  it("scores at least the recorded baseline", () => {
    const { recall, precision } = score(results);
    const lines = ["", "Contradiction detector on the labelled set", "", "Recall (found / labelled)"];
    for (const [kind, r] of Object.entries(recall)) {
      lines.push(`  ${kind.padEnd(10)} ${String(r.found).padStart(2)} / ${String(r.total).padEnd(2)}  ${ratio(r.found, r.total).toFixed(2)}`);
    }
    lines.push("Precision (right / reported)");
    for (const [kind, p] of Object.entries(precision)) {
      lines.push(`  ${kind.padEnd(10)} ${String(p.right).padStart(2)} / ${String(p.reported).padEnd(2)}  ${ratio(p.right, p.reported).toFixed(2)}`);
    }
    const missed = results.filter((r) => r.case.label !== "none" && r.found.length === 0).map((r) => r.case.id);
    const wrong = results.filter((r) => r.case.label === "none" && r.found.length > 0).map((r) => r.case.id);
    lines.push(`Missed: ${missed.join(", ") || "none"}`, `Reported wrongly: ${wrong.join(", ") || "none"}`, "");
    console.log(lines.join("\n"));

    const below: string[] = [];
    const above: string[] = [];
    const check = (what: string, now: number, base: number) => {
      if (now < base) below.push(`${what} ${now.toFixed(2)} < ${base.toFixed(2)}`);
      if (now > base) above.push(`${what} ${now.toFixed(2)} > ${base.toFixed(2)}`);
    };
    for (const [kind, base] of Object.entries(BASELINE.recall)) check(`recall ${kind}`, ratio(recall[kind]!.found, recall[kind]!.total), base);
    for (const [kind, base] of Object.entries(BASELINE.precision)) check(`precision ${kind}`, ratio(precision[kind]!.right, precision[kind]!.reported), base);
    if (above.length) console.log(`Above the baseline; raise it here and in the plan: ${above.join("; ")}`);
    expect(below, "below the recorded baseline").toEqual([]);
  });

  it("leaves a reconciled pair out because it is settled, not because nothing was found", () => {
    const reconciledCases = results.filter((r) => r.case.reconciliation);
    expect(reconciledCases.length).toBeGreaterThan(0);
    for (const r of reconciledCases) {
      expect(r.found).toEqual([]);
      expect(r.settled.map((f) => f.claim)).toEqual(r.case.reconciliation!.claims);
    }
  });

  it("puts the true pairs among the first dispute candidates for their pages", () => {
    // beforeAll wrote every case into the one wiki; candidates read all of it.
    const wiki = new Wiki(root);
    const rankOf = (r: Scored, keepCovered: boolean) => {
      const a = `${r.case.id}/a.md`;
      const list = findCandidates(wiki, { focus: a, keepCovered }).all;
      return list.findIndex((c) => c.page_b === `${r.case.id}/b.md`) + 1;
    };
    const near = (rank: number) => rank >= 1 && rank <= FIRST;
    const truths = results.filter((r) => r.case.label !== "none");
    const missed = truths.filter((r) => r.found.length === 0);
    const missedRanks = missed.map((r) => [r.case.id, rankOf(r, false)] as const);
    const ranks = truths.map((r) => [r.case.id, rankOf(r, true)] as const);
    const all = findCandidates(wiki).all.length;
    const missedRate = ratio(missedRanks.filter(([, k]) => near(k)).length, missed.length);
    const rankingRate = ratio(ranks.filter(([, k]) => near(k)).length, truths.length);
    console.log([
      "", "Dispute candidates on the labelled set, all cases in one wiki", "",
      `Missed by the detector, among the first ${FIRST}: ${missedRanks.filter(([, k]) => near(k)).length} / ${missed.length}  ${missedRate.toFixed(2)}` +
        `  (${missedRanks.map(([id, k]) => `${id} ${k || "-"}`).join(", ")})`,
      `Ranking alone, every true pair among the first ${FIRST}: ${ranks.filter(([, k]) => near(k)).length} / ${truths.length}  ${rankingRate.toFixed(2)}` +
        `  (first: ${ranks.filter(([, k]) => k === 1).length}; not near: ${ranks.filter(([, k]) => !near(k)).map(([id, k]) => `${id} ${k || "-"}`).join(", ") || "none"})`,
      `Candidates in all: ${all}, for ${CASES.length * 2} pages`, "",
    ].join("\n"));
    expect(missedRate, "missed pairs among the first candidates").toBeGreaterThanOrEqual(CANDIDATE_BASELINE.missed);
    expect(rankingRate, "true pairs among the first candidates").toBeGreaterThanOrEqual(CANDIDATE_BASELINE.ranking);
  });

  it("reports each finding between the case's own two pages, with its kind", () => {
    for (const r of results) {
      for (const f of r.found) {
        expect([f.pageA, f.pageB].sort()).toEqual([`${r.case.id}/a.md`, `${r.case.id}/b.md`]);
        expect(RULES).toContain(f.kind);
      }
    }
  });
});
