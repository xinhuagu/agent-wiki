/**
 * Let what is known about a page's currency decide its place among search results.
 *
 * Relevance ranking (BM25, optionally with vectors) does not know that one of two matching
 * pages was retired, or that the report it summarises has been replaced. It also has no
 * reason to put the newer of two equally good matches first.
 *
 * This is not an age decay. A page is not worse for being old: a three-year-old page whose
 * source has not changed is better evidence than last week's page whose source has. Two
 * things are used, in this order:
 *
 *   1. Known reasons why a page is not current knowledge. Each multiplies the page's score
 *      by a fixed factor, so a clearly better match still wins and a comparable one does
 *      not. The reasons are stated facts, not guesses: the page says it is deprecated, its
 *      stale_after has passed, a source it cites has changed, is gone or has a newer version.
 *   2. Among results that are then as good as tied, the one whose content changed last
 *      comes first.
 */

import type { SearchResult } from "./search.js";

export interface PageCurrency {
  /** `status: deprecated` (OKF §5.4): the page was retired on purpose. */
  deprecated?: boolean;
  /** `stale_after` has passed or cannot be read (§5.5). */
  stale?: boolean;
  /** A cited raw source has changed, is missing, or has a newer version. */
  drifted?: boolean;
  /** When the content last changed: `generated.at`, else `updated`. Epoch milliseconds. */
  changedAt?: number;
}

/** Score factors. A retired page needs twice the match to stay ahead of a current one. */
export const CURRENCY_FACTORS = { deprecated: 0.5, stale: 0.8, drifted: 0.85 } as const;

/** Two scores within this share of the higher one are treated as a tie. */
export const TIE_TOLERANCE = 0.03;

/**
 * Reorder `results` in place and return them. A result that was moved down carries
 * `demoted` with the reasons and keeps its original score in `relevance`; `score` is the
 * adjusted value, which is what the evidence envelope compares.
 */
export function rankByCurrency(
  results: SearchResult[],
  currencyOf: (path: string) => PageCurrency | undefined,
): SearchResult[] {
  if (results.length < 2) {
    applyFactors(results, currencyOf);
    return results;
  }
  const changedAt = applyFactors(results, currencyOf);
  const order = results.map((r, i) => ({ r, i }));
  order.sort((a, b) => b.r.score - a.r.score || a.i - b.i);
  // Near-ties: newer content first. One pass over neighbours keeps this a small, local
  // correction that cannot carry a result far from where its score put it.
  for (let k = 0; k + 1 < order.length; k++) {
    const hi = order[k]!;
    const lo = order[k + 1]!;
    if (hi.r.path === lo.r.path) continue;
    if (hi.r.score <= 0 || hi.r.score - lo.r.score > TIE_TOLERANCE * hi.r.score) continue;
    const a = changedAt.get(hi.r.path);
    const b = changedAt.get(lo.r.path);
    if (a !== undefined && b !== undefined && b > a) {
      order[k] = lo;
      order[k + 1] = hi;
      // keep scores in rank order, so the envelope still sees top1 >= top2
      const s = lo.r.score;
      lo.r.score = hi.r.score;
      hi.r.score = s;
      lo.r.promoted = "newer content than the next result, at an equal match";
    }
  }
  for (let k = 0; k < order.length; k++) results[k] = order[k]!.r;
  return results;
}

function applyFactors(
  results: SearchResult[],
  currencyOf: (path: string) => PageCurrency | undefined,
): Map<string, number> {
  const changedAt = new Map<string, number>();
  const seen = new Map<string, PageCurrency | undefined>();
  for (const r of results) {
    if (!seen.has(r.path)) seen.set(r.path, currencyOf(r.path));
    const c = seen.get(r.path);
    if (!c) continue;
    if (c.changedAt !== undefined && Number.isFinite(c.changedAt)) changedAt.set(r.path, c.changedAt);
    const reasons: string[] = [];
    let factor = 1;
    if (c.deprecated) { factor *= CURRENCY_FACTORS.deprecated; reasons.push("deprecated"); }
    if (c.stale) { factor *= CURRENCY_FACTORS.stale; reasons.push("past its stale_after"); }
    if (c.drifted) { factor *= CURRENCY_FACTORS.drifted; reasons.push("cited source has moved on"); }
    if (reasons.length === 0) continue;
    r.relevance = r.score;
    r.score = r.score * factor;
    r.demoted = reasons;
  }
  return changedAt;
}
