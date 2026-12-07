/**
 * Evidence-first phase 1: derive an EvidenceEnvelope from a search result
 * list so wiki_search and wiki_search_read can signal "weak / abstain"
 * instead of treating every BM25 hit as authoritative.
 *
 * See docs/evidence-envelope.md.
 *
 * Confidence rules:
 *   - 0 results                                      → absent + abstain
 *   - top1 below absolute floor (BM25 < 2.0)         → absent + abstain
 *   - top1 ≥ 2× top2                                 → strong
 *   - top1 < 2× top2                                 → weak
 *
 * The original design also had a corpus 30th-percentile cutoff. That was
 * dropped because the percentile would have to come from real query logs
 * to be meaningful — sampling page titles as queries (the only feasible
 * cold-start source) produces a best-case score distribution, not a
 * typical-query one, and so over-flags real queries as abstain. The
 * absolute floor catches the obvious-junk case; relative-confidence
 * signaling lives in the top1/top2 ratio rule.
 */

import type { SearchResult } from "./search.js";
import type { EvidenceEnvelope, EvidenceConfidence } from "./evidence.js";
import type { SearchEvent } from "./evidence-search-log.js";

/** Absolute floor below which any top1 BM25 score is "weak in absolute terms". */
export const ABSOLUTE_FLOOR = 2.0;

/** top1/top2 ratio that splits "strong" from "weak". */
const TOP1_OVER_TOP2_STRONG = 2.0;

/** Provenance fan-out — top N pages cited in the envelope on a non-abstain match. */
export const PROVENANCE_LIMIT = 3;

export function buildSearchEnvelope(
  results: SearchResult[],
  query: string,
  onEvent?: (event: SearchEvent) => void,
): EvidenceEnvelope {
  // Telemetry is optional. Server call sites pass a closure that appends to
  // the search log; tests and non-server callers omit it. Keeps this module
  // free of filesystem knowledge.
  const log = (event: Omit<SearchEvent, "timestamp">) => {
    if (!onEvent) return;
    onEvent({ ...event, timestamp: new Date().toISOString() });
  };

  if (results.length === 0) {
    log({
      abstainReason: "no-results",
      top1Score: null,
      top1Top2Ratio: null,
      confidence: "absent",
    });
    return {
      provenance: [],
      confidence: "absent",
      basis: "unsupported",
      abstain: true,
      rationale: `No matches for "${query}".`,
    };
  }

  const top1 = results[0]!.score;

  if (top1 < ABSOLUTE_FLOOR) {
    // Abstain: provenance stays empty so callers can't accidentally treat
    // the weak hits as supporting evidence. Mention the top hits in the
    // rationale so a debugger can still see what the engine returned.
    const sample = results.slice(0, PROVENANCE_LIMIT).map((r) => r.path).join(", ");
    log({
      abstainReason: "below-floor",
      top1Score: top1,
      top1Top2Ratio: null,
      confidence: "absent",
    });
    return {
      provenance: [],
      confidence: "absent",
      basis: "unsupported",
      abstain: true,
      rationale:
        `Top match score ${top1.toFixed(2)} is below the absolute floor (${ABSOLUTE_FLOOR}). ` +
        `Treat as no usable result. Engine returned weak hits: ${sample}.`,
    };
  }

  const top2 = results[1]?.score ?? 0;
  const ratio = top2 > 0 ? top1 / top2 : Infinity;
  const confidence: EvidenceConfidence = ratio >= TOP1_OVER_TOP2_STRONG ? "strong" : "weak";

  const rationale =
    confidence === "strong"
      ? `Top match clearly dominates (${top1.toFixed(2)} vs ${top2.toFixed(2)}).`
      : `Top matches are close in score (${top1.toFixed(2)} vs ${top2.toFixed(2)}); ` +
        `multiple plausible answers — read several before relying on the top result.`;

  log({
    abstainReason: null,
    top1Score: top1,
    // Infinity is not JSON-serializable; record null when there's only one
    // result (top2 == 0). The dashboard treats null as "single-result match".
    top1Top2Ratio: top2 > 0 ? ratio : null,
    confidence,
  });

  return {
    provenance: results.slice(0, PROVENANCE_LIMIT).map((r) => ({ wikiPage: `wiki/${r.path}` })),
    confidence,
    basis: "synthesized",
    abstain: false,
    rationale,
  };
}

/**
 * For wiki_search_read: take the search envelope and downgrade if the page
 * the agent is about to read shows weak metadata of its own.
 *
 * Rules (per docs/evidence-envelope.md):
 *   - empty `sources: []` AND no `synthesis: true` flag → drop one tier
 *   - `legacyUnsupported: true` (Phase 2a migration marker)  → drop one tier
 *   - last edit > 90 days → no tier change but rationale notes it
 */
export interface ReadPageMetadata {
  sources?: string[];
  synthesis?: boolean;
  legacyUnsupported?: boolean;
  lastEditISO?: string;
}

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

export function downgradeForReadPage(
  envelope: EvidenceEnvelope,
  page: ReadPageMetadata,
  now: Date = new Date(),
): EvidenceEnvelope {
  let confidence = envelope.confidence;
  const reasons: string[] = [];

  const grounded = (page.sources?.length ?? 0) > 0;
  if (!grounded && !page.synthesis) {
    confidence = stepDown(confidence);
    reasons.push("page has no sources and no synthesis flag");
  }
  if (page.legacyUnsupported) {
    confidence = stepDown(confidence);
    reasons.push("page is flagged legacyUnsupported");
  }

  let staleNote = "";
  if (page.lastEditISO) {
    const ageMs = now.getTime() - new Date(page.lastEditISO).getTime();
    if (Number.isFinite(ageMs) && ageMs > NINETY_DAYS_MS) {
      const days = Math.floor(ageMs / (24 * 60 * 60 * 1000));
      staleNote = ` Page last edited ${days} days ago.`;
    }
  }

  if (confidence === envelope.confidence && !staleNote) {
    return envelope; // no change
  }

  // If the downgrade landed at "absent", clear provenance so downstream
  // code doesn't treat the weak hits as supporting evidence.
  const provenance = confidence === "absent" ? [] : envelope.provenance;

  return {
    ...envelope,
    provenance,
    confidence,
    abstain: confidence === "absent" ? true : envelope.abstain,
    rationale:
      reasons.length > 0
        ? `${envelope.rationale} Downgraded: ${reasons.join("; ")}.${staleNote}`
        : `${envelope.rationale}${staleNote}`,
  };
}

/** Counter pages named, and cited, per disputed result. The rest are counted: a page in
 *  dispute with dozens of others would otherwise fill the caller's context with names. */
export const MAX_COUNTER_PAGES_NAMED = 3;

/** A cited result page that the contradiction index lists as disputed. */
export interface DisputedResult {
  /** Path relative to wiki/. */
  page: string;
  disputes: Array<{ page: string; claim: string }>;
}

/**
 * Downgrade a search envelope when a page it cites is in an open contradiction with
 * another page. A `strong` match becomes `weak`: the hit is still the best match, but the
 * wiki says two things. The counter-claim pages are named in the rationale and added to
 * the provenance so the caller can read both sides. Returns the same envelope object when
 * nothing is disputed, and leaves an abstaining envelope alone.
 */
export function downgradeForContradictions(
  envelope: EvidenceEnvelope,
  disputed: DisputedResult[],
): EvidenceEnvelope {
  const open = disputed.filter((d) => d.disputes.length > 0);
  if (open.length === 0 || envelope.abstain) return envelope;

  const notes: string[] = [];
  const provenance = [...envelope.provenance];
  const cited = new Set(provenance.map((p) => p.wikiPage));
  // When both pages of a pair are among the results, the pair is named once.
  const named = new Set<string>();
  const pairKey = (a: string, b: string) => [a, b].sort().join("\u0000");
  for (const d of open) {
    const disputes = d.disputes.filter((x) => !named.has(pairKey(d.page, x.page)));
    if (disputes.length === 0) continue;
    const allCounterPages = [...new Set(disputes.map((x) => x.page))];
    const counterPages = allCounterPages.slice(0, MAX_COUNTER_PAGES_NAMED);
    const unnamed = allCounterPages.length - counterPages.length;
    const claim = disputes[0]!.claim;
    notes.push(
      `wiki/${d.page} conflicts with ${counterPages.map((p) => `wiki/${p}`).join(", ")}` +
        (unnamed > 0 ? ` and ${unnamed} more page(s)` : "") +
        ` on "${claim}"` +
        (disputes.length > 1 ? ` and ${disputes.length - 1} more claim(s)` : ""),
    );
    for (const p of counterPages) named.add(pairKey(d.page, p));
    for (const p of counterPages) {
      if (!cited.has(`wiki/${p}`)) {
        cited.add(`wiki/${p}`);
        provenance.push({ wikiPage: `wiki/${p}` });
      }
    }
  }
  return {
    ...envelope,
    provenance,
    confidence: envelope.confidence === "strong" ? "weak" : envelope.confidence,
    rationale:
      `${envelope.rationale} Disputed: ${notes.join("; ")}. ` +
      `Unreconciled — read both sides, or settle it with wiki_admin action:reconcile.`,
  };
}

/** A cited result page whose raw sources have moved on since it was written. */
export interface DriftedResult {
  /** Path relative to wiki/. */
  page: string;
  /** One entry per drifted source: the source as cited and what happened to it. */
  sources: Array<{ source: string; detail: string }>;
}

/**
 * Downgrade a search envelope when a page it cites was written against a raw source that
 * has since changed, disappeared or been superseded by a newer version. `strong` becomes
 * `weak`: the page still matches, but it is no longer known to say what its source says.
 * Returns the same envelope object when nothing drifted, and leaves an abstaining
 * envelope alone.
 */
export function downgradeForSourceDrift(
  envelope: EvidenceEnvelope,
  drifted: DriftedResult[],
): EvidenceEnvelope {
  const moved = drifted.filter((d) => d.sources.length > 0);
  if (moved.length === 0 || envelope.abstain) return envelope;
  const notes = moved.map(
    (d) => `wiki/${d.page}: ${d.sources.map((x) => `${x.source} ${x.detail}`).join(", ")}`,
  );
  return {
    ...envelope,
    confidence: envelope.confidence === "strong" ? "weak" : envelope.confidence,
    rationale:
      `${envelope.rationale} Source drift: cited raw source has changed since this page was written ` +
      `(${notes.join("; ")}). Check the page against the current source; writing it again re-seals it.`,
  };
}

/** A cited result page that states something otherwise than a raw file it cites. */
export interface MismatchedResult {
  /** Path relative to wiki/. */
  page: string;
  mismatches: Array<{ source: string; pageSays: string; sourceSays: string }>;
}

/**
 * Downgrade a search envelope when a page it cites states something otherwise than a raw
 * file it cites (src/source-check.ts). `strong` becomes `weak`: the page matches, but on
 * at least one point it does not say what its own source says. Returns the same envelope
 * object when no cited page has a mismatch, and leaves an abstaining envelope alone.
 */
export function downgradeForSourceMismatch(
  envelope: EvidenceEnvelope,
  pages: MismatchedResult[],
): EvidenceEnvelope {
  const found = pages.filter((p) => p.mismatches.length > 0);
  if (found.length === 0 || envelope.abstain) return envelope;
  const notes = found.map((p) => {
    const m = p.mismatches[0]!;
    const more = p.mismatches.length > 1 ? ` (and ${p.mismatches.length - 1} more)` : "";
    return `wiki/${p.page} says "${m.pageSays}", ${m.source} says "${m.sourceSays}"${more}`;
  });
  return {
    ...envelope,
    confidence: envelope.confidence === "strong" ? "weak" : envelope.confidence,
    rationale: `${envelope.rationale} Source mismatch: ${notes.join("; ")}. Read the source before relying on the page.`,
  };
}

/**
 * Downgrade a search envelope when a page it cites says of itself that it is not current
 * knowledge: `status` other than stable, or a `stale_after` that has passed or cannot be
 * read (OKF §5.4, §5.5). `strong` becomes `weak`. Returns the same envelope object when
 * no cited page raises a concern, and leaves an abstaining envelope alone.
 */
export function downgradeForLifecycle(
  envelope: EvidenceEnvelope,
  pages: Array<{ page: string; concerns: string[] }>,
): EvidenceEnvelope {
  const flagged = pages.filter((p) => p.concerns.length > 0);
  if (flagged.length === 0 || envelope.abstain) return envelope;
  const notes = flagged.map((p) => `wiki/${p.page} ${p.concerns.join(" and ")}`);
  return {
    ...envelope,
    confidence: envelope.confidence === "strong" ? "weak" : envelope.confidence,
    rationale: `${envelope.rationale} Lifecycle: ${notes.join("; ")}.`,
  };
}

/** A cited result page with what its `generated` and `verified` fields amount to. */
export interface TrustedResult {
  page: string;
  /** Undefined when the page makes no trust statement (neither field is present). */
  tier?: "unverified" | "machine-confirmed" | "human-reviewed";
  /** A review is on file but was made before the content last changed (OKF §5.3). */
  lapsed?: boolean;
  /** The tier those earlier reviews gave. */
  beforeChange?: string;
}

const TIER_RANK = { unverified: 0, "machine-confirmed": 1, "human-reviewed": 2 } as const;

/**
 * Let the OKF trust tier (§5.3) take part in a search envelope. Trust never raises
 * confidence: how well a query matched and who checked the page are different questions.
 *
 *   - A cited page whose review predates its last change is named in the rationale. The
 *     reader of that page may assume a human signed it off; nobody has read this text.
 *   - With `minTrust`, the caller states the tier it needs. When the top cited page is
 *     below it, `strong` becomes `weak` and the rationale says which tier the page has.
 *     A page that makes no trust statement counts as unverified here.
 *
 * Returns the same envelope object when there is nothing to say, and leaves an
 * abstaining envelope alone.
 */
export function applyTrust(
  envelope: EvidenceEnvelope,
  pages: TrustedResult[],
  minTrust?: "machine-confirmed" | "human-reviewed",
): EvidenceEnvelope {
  if (envelope.abstain || pages.length === 0) return envelope;
  const notes: string[] = [];
  let confidence = envelope.confidence;
  const top = pages[0]!;
  if (minTrust && TIER_RANK[top.tier ?? "unverified"] < TIER_RANK[minTrust]) {
    if (confidence === "strong") confidence = "weak";
    notes.push(`wiki/${top.page} is ${top.tier ?? "unverified"}, below the requested ${minTrust}`);
  }
  for (const p of pages) {
    if (p.lapsed) notes.push(`wiki/${p.page} was ${p.beforeChange ?? "reviewed"} before its last change and has not been reviewed since`);
  }
  if (notes.length === 0) return envelope;
  return { ...envelope, confidence, rationale: `${envelope.rationale} Trust: ${notes.join("; ")}.` };
}

function stepDown(c: EvidenceConfidence): EvidenceConfidence {
  if (c === "strong") return "weak";
  if (c === "weak") return "absent";
  return "absent";
}
