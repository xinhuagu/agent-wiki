/**
 * Reading Open Knowledge Format (OKF) v0.3 shapes.
 *
 * OKF here is the upstream specification
 * (https://github.com/open-knowledge-format/open-knowledge-format, SPEC.md), not
 * agent-wiki's own package profile in okf.ts. Section numbers (§) refer to that spec.
 *
 * Everything in this file is pure: it turns frontmatter and body text into values and
 * reads nothing from disk. agent-wiki's native shapes (string sources, [[wikilinks]])
 * keep working; these helpers make the reader accept the OKF shapes next to them.
 */

import { posix } from "node:path";

/** A value that §11.2 says is the same as an absent key. */
function isAbsent(v: unknown): boolean {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

/** §11.2 rule 2: where a field is a list, one item is a list with one item. */
function asList(v: unknown): unknown[] {
  if (isAbsent(v)) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * `tags` as a list of strings. A scalar is one tag and is not split at commas (§11.2).
 */
export function readTags(value: unknown): string[] {
  return asList(value)
    .filter((t) => !isAbsent(t) && typeof t !== "object")
    .map(String);
}

/**
 * `sources` as a list of strings, whichever shape the page uses:
 *   - agent-wiki: a string per source (`raw/report.md`, a URL)
 *   - OKF §5.1: a mapping per source with a required `resource`
 * A mapping contributes its `resource`. An entry without one is ignored, as §11.2 rule 3
 * asks. One mapping without the list dash counts as a list of one.
 */
export function readSources(value: unknown): string[] {
  const out: string[] = [];
  for (const entry of asList(value)) {
    if (isAbsent(entry)) continue;
    if (typeof entry === "object") {
      const resource = (entry as Record<string, unknown>).resource;
      if (typeof resource === "string" && resource.trim() !== "") out.push(resource.trim());
      continue;
    }
    const s = String(entry).trim();
    if (s !== "") out.push(s);
  }
  return out;
}

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Resolve an in-bundle link target or path field (§6) to a path relative to the bundle
 * root, without leading slash. Returns null for a URL, for a target that leaves the root
 * (external, never read), and for an empty target. `#fragment` and `?query` are dropped
 * and percent-encoding is decoded.
 */
export function resolveBundlePath(target: string, fromPage: string): string | null {
  let t = target.trim();
  if (t === "" || HAS_SCHEME.test(t) || t.startsWith("//")) return null;
  t = t.split("#", 1)[0]!.split("?", 1)[0]!;
  if (t === "") return null; // a bare #fragment points into the same page
  try {
    t = decodeURIComponent(t);
  } catch {
    /* keep the raw text when it is not valid percent-encoding */
  }
  const fromDir = posix.dirname(fromPage.replace(/\\/g, "/"));
  const joined = t.startsWith("/") ? t.slice(1) : posix.join(fromDir === "." ? "" : fromDir, t);
  const normalized = posix.normalize(joined);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return null;
  }
  return normalized;
}

// Fenced blocks and inline code are not prose: a link written there is an example.
const CODE_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g;
const WIKILINK_RE = /\[\[([^\]]+)\]\]/g;
// [text](target) or [text](target "title"); an image (![alt](src)) is not a link to a concept.
const INLINE_LINK_RE = /(!?)\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
// [label]: target  — a reference definition on its own line.
const REF_DEF_RE = /^ {0,3}\[([^\]]+)\]:\s*<?(\S+?)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/gm;
// [text][label] or [label][]
const REF_USE_RE = /(!?)\[((?:[^\]\\]|\\.)*)\]\[([^\]]*)\]/g;

/**
 * The pages a body links to: `[[wikilinks]]` as written (agent-wiki's own syntax, alias
 * part dropped), plus standard Markdown links to `.md` files inside the wiki (§6.1),
 * inline and reference-style, resolved against `pagePath` and returned without the `.md`
 * suffix. Wikilinks are taken from the whole body, as before; Markdown links inside code
 * are skipped. Order of first appearance; a target is listed once per spelling.
 */
export function extractLinks(body: string, pagePath: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (link: string) => {
    if (link === "" || seen.has(link)) return;
    seen.add(link);
    out.push(link);
  };

  for (const m of body.matchAll(WIKILINK_RE)) add(m[1]!.split("|")[0]!.trim());

  const prose = body.replace(CODE_RE, " ").replace(WIKILINK_RE, " ");
  const addTarget = (target: string) => {
    const resolved = resolveBundlePath(target, pagePath);
    if (resolved && resolved.toLowerCase().endsWith(".md")) add(resolved.slice(0, -3));
  };
  const definitions = new Map<string, string>();
  for (const m of prose.matchAll(REF_DEF_RE)) definitions.set(m[1]!.trim().toLowerCase(), m[2]!);
  for (const m of prose.matchAll(INLINE_LINK_RE)) {
    if (m[1] !== "!") addTarget(m[2]!);
  }
  if (definitions.size > 0) {
    for (const m of prose.matchAll(REF_USE_RE)) {
      if (m[1] === "!") continue;
      const label = (m[3]!.trim() === "" ? m[2]! : m[3]!).trim().toLowerCase();
      const target = definitions.get(label);
      if (target) addTarget(target);
    }
  }
  return out;
}

/**
 * Parse an OKF timestamp (§5): an RFC 3339 date-time with an offset, or a date only,
 * which means the start of that day in UTC. A YAML-native date arrives as a Date. A
 * date-time without an offset is not valid. Returns epoch milliseconds, or null.
 */
export function parseOkfTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value !== "string") return null;
  const s = value.trim();
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(s) ||
    /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(s);
  if (!valid) return null;
  const t = Date.parse(s.length === 10 ? s + "T00:00:00Z" : s.replace(" ", "T"));
  return Number.isFinite(t) ? t : null;
}

export type OkfTrustTier = "unverified" | "machine-confirmed" | "human-reviewed";

/**
 * Trust tier from `generated` and `verified` (§5.3), or undefined when the page carries
 * neither family: a native agent-wiki page makes no trust statement, which is different
 * from an OKF concept that says nobody has verified it.
 *
 * Only current events count: those at or after `generated.at`, or all of them when
 * `generated` is absent. An event without both `by` and `at` is ignored.
 */
export function okfTrustTier(fm: Record<string, unknown>): OkfTrustTier | undefined {
  const hasGenerated = !isAbsent(fm.generated);
  const events = asList(fm.verified);
  if (!hasGenerated && events.length === 0) return undefined;

  let generatedAt: number | null = null;
  if (hasGenerated && typeof fm.generated === "object") {
    generatedAt = parseOkfTimestamp((fm.generated as Record<string, unknown>).at);
  }
  let tier: OkfTrustTier = "unverified";
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    const { by, at } = e as Record<string, unknown>;
    if (typeof by !== "string" || by.trim() === "") continue;
    const when = parseOkfTimestamp(at);
    if (when === null) continue;
    if (generatedAt !== null && when < generatedAt) continue; // verified before the last change
    if (by.trim().startsWith("human:")) return "human-reviewed";
    tier = "machine-confirmed";
  }
  return tier;
}

export interface OkfLifecycle {
  /** The `status` value as written, or undefined when absent (which means stable). */
  status?: string;
  /** False for `deprecated`, `draft` and any value outside the vocabulary (§5.4). */
  current: boolean;
  /** Where `superseded_by` points, relative to the wiki root; only for a deprecated page. */
  supersededBy?: string;
  /** "stale" when now >= stale_after, "malformed" when the value cannot be parsed. */
  staleness: "fresh" | "stale" | "malformed" | "unset";
  /** The `stale_after` value as written. */
  staleAfter?: string;
}

/**
 * Lifecycle from `status`, `superseded_by` and `stale_after` (§5.4, §5.5). A page with
 * none of these is current and has no staleness statement.
 */
export function okfLifecycle(fm: Record<string, unknown>, pagePath: string, now: number = Date.now()): OkfLifecycle {
  const out: OkfLifecycle = { current: true, staleness: "unset" };
  if (!isAbsent(fm.status)) {
    out.status = String(fm.status);
    out.current = out.status === "stable";
  }
  if (out.status === "deprecated" && typeof fm.superseded_by === "string") {
    const target = resolveBundlePath(fm.superseded_by, pagePath);
    if (target) out.supersededBy = target;
  }
  if (!isAbsent(fm.stale_after)) {
    const raw = fm.stale_after;
    out.staleAfter = raw instanceof Date ? raw.toISOString() : String(raw);
    const at = parseOkfTimestamp(raw);
    out.staleness = at === null ? "malformed" : now >= at ? "stale" : "fresh";
  }
  return out;
}

/**
 * Why a page should not be relied on as current knowledge, as short clauses for an
 * envelope rationale; empty when its lifecycle fields raise nothing.
 */
export function lifecycleConcerns(lc: OkfLifecycle): string[] {
  const out: string[] = [];
  if (!lc.current) {
    if (lc.status === "deprecated") {
      out.push(lc.supersededBy ? `is deprecated, superseded by wiki/${lc.supersededBy}` : "is deprecated");
    } else if (lc.status === "draft") {
      out.push("is a draft, not yet reviewed");
    } else {
      out.push(`has status "${lc.status}", which is not stable`);
    }
  }
  if (lc.staleness === "stale") out.push(`is past its stale_after (${lc.staleAfter}) and needs checking again`);
  if (lc.staleness === "malformed") out.push(`has a stale_after that cannot be read ("${lc.staleAfter}"), so it is not treated as fresh`);
  return out;
}
