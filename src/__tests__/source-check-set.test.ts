/**
 * The source check's score on a labelled set of pages and their sources
 * (docs/source-check.md).
 *
 * Every case is one page and the sources it cites. The test prints recall for each
 * labelled finding and precision for each kind of finding reported, and fails when either
 * falls below the baseline recorded below and in docs/source-check.md. When a change does
 * better, raise the baseline in both places, so the gain cannot be lost unnoticed.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { pageSubject, textClaims, unitTable } from "../claims.js";
import { checkAgainstSources, type SourceCheck } from "../source-check.js";

interface Case {
  id: string;
  expect: string[];
  why: string;
  complete?: boolean;
  page: { title: string; body: string; synthesis?: boolean };
  sources: Record<string, string>;
}

/**
 * Recorded scores. Recall: of the findings a case is labelled with, the share made.
 * Precision: of the findings made, the share the case is labelled with.
 */
const BASELINE = {
  recall: { "mismatch:date": 1, "mismatch:number": 1, "mismatch:version": 1, "mismatch:negation": 1, "not-in-sources:date": 1, "not-in-sources:number": 1, "not-in-sources:version": 1 },
  precision: { mismatch: 1, "not-in-sources": 1 },
};

const CASES = yaml.load(readFileSync(join(import.meta.dirname, "fixtures", "source-check-set.yaml"), "utf-8")) as Case[];
const UNITS = unitTable();

function run(c: Case): SourceCheck {
  const subject = pageSubject(c.page.title);
  return checkAgainstSources(
    { subject, claims: textClaims(c.page.body, subject, UNITS), absence: c.complete !== false && !c.page.synthesis },
    Object.entries(c.sources).map(([source, text]) => ({ source, text })),
    UNITS,
  );
}

function labels(result: SourceCheck): string[] {
  return [
    ...result.mismatches.map((m) => `mismatch:${m.kind}`),
    ...result.notInSources.map((n) => `not-in-sources:${n.kind}`),
  ].sort();
}

describe("source check on the labelled set", () => {
  const results = CASES.map((c) => ({ case: c, found: labels(run(c)) }));

  it.each(results.map((r) => [r.case.id, r] as const))("%s", (_id, r) => {
    expect(r.found, r.case.why).toEqual([...r.case.expect].sort());
  });

  it("keeps recall and precision at or above the baseline", () => {
    const recall: Record<string, { found: number; total: number }> = {};
    const precision: Record<string, { right: number; reported: number }> = {};
    for (const { case: c, found } of results) {
      const expected = [...c.expect];
      for (const label of c.expect) {
        const r = (recall[label] ??= { found: 0, total: 0 });
        r.total++;
        if (found.includes(label)) r.found++;
      }
      for (const label of found) {
        const finding = label.split(":")[0]!;
        const p = (precision[finding] ??= { right: 0, reported: 0 });
        p.reported++;
        const at = expected.indexOf(label);
        if (at >= 0) {
          p.right++;
          expected.splice(at, 1);
        }
      }
    }
    const share = (a: number, b: number) => (b === 0 ? 1 : a / b);
    const report = [
      ...Object.entries(recall).map(([k, v]) => `recall ${k}: ${v.found}/${v.total}`),
      ...Object.entries(precision).map(([k, v]) => `precision ${k}: ${v.right}/${v.reported}`),
    ];
    console.log(report.join("\n"));
    for (const [label, min] of Object.entries(BASELINE.recall)) {
      const r = recall[label];
      expect(r, `no case is labelled ${label}`).toBeDefined();
      expect(share(r!.found, r!.total), `recall ${label}`).toBeGreaterThanOrEqual(min);
    }
    for (const [finding, min] of Object.entries(BASELINE.precision)) {
      const p = precision[finding] ?? { right: 0, reported: 0 };
      expect(share(p.right, p.reported), `precision ${finding}`).toBeGreaterThanOrEqual(min);
    }
  });
});
