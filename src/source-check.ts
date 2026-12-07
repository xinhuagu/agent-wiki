/**
 * Does a page say what the raw files it cites say? (docs/source-check.md)
 *
 * The page and each source it cites are read with the same claim rules the contradiction
 * detector uses (src/claims.ts), with the page's subject as what a sentence of either is
 * about when it does not say. Two findings:
 *
 * - mismatch: the page and a source state the same thing (same claim key, same scope) with
 *   different values, and no source states it with the page's value. A source that gives
 *   one value per section ("## Aero 3", "## Aero 4") is compared only in the sections that
 *   name the page's subject; when none does, that source is about other things and is left
 *   out.
 * - not in sources: the page gives a year, a measured number or a required version that no
 *   source contains in any words. Only when every source the page cites could be read and
 *   the page is not a synthesis (`absence`): a figure may come from a URL the check did not
 *   read, and a synthesis draws its own conclusions.
 *
 * Both are cheap and deterministic: what the check says it found is there to be seen in
 * the two texts. It does not judge whether a figure is right, only whether the sources say
 * it.
 */

import {
  affirmedClaims,
  headingsOf,
  negatedIndex,
  numberClaims,
  openHeadings,
  sameDate,
  sameMeasure,
  sameVersion,
  scopeAt,
  scopesDiffer,
  textClaims,
  type DateClaim,
  type NumberClaim,
  type PolarClaim,
  type Scope,
  type TextClaims,
  type UnitTable,
  type VersionClaim,
} from "./claims.js";
import { claimTokens, mentionsName } from "./claim-text.js";

/** The text of one source a page cites. */
export interface SourceText {
  /** As the page cites it: "raw/limits.md". */
  source: string;
  text: string;
}

export interface SourceMismatch {
  kind: "date" | "number" | "version" | "negation";
  /** The claim as a label: "uploads larger than ? bytes are refused". */
  claim: string;
  /** What the claim is about, when the rule knows. */
  subject?: string;
  /** The page's sentence. */
  pageSays: string;
  /** The page's value as written: "100 MB", "2019", "Node 18", "supports". */
  pageValue: string;
  source: string;
  sourceSays: string;
  sourceValue: string;
}

export interface NotInSources {
  kind: "date" | "number" | "version";
  claim: string;
  pageSays: string;
  /** The value no source contains, as the page writes it. */
  value: string;
}

export interface SourceCheck {
  mismatches: SourceMismatch[];
  notInSources: NotInSources[];
}

export interface CheckedPage {
  /** What the page is about (pageSubject of its title). */
  subject: string;
  claims: TextClaims;
  /** Whether a figure missing from the sources may be reported: every source the page
   *  cites was read, and the page is not a synthesis. */
  absence: boolean;
}

interface ReadSource {
  source: string;
  claims: TextClaims;
  /** The text as written. Claims are read from its prose only (a sentence with code in it
   *  says less than it does), but whether a value is there at all is looked up here: "Build
   *  with `Node 20`" contains Node 20. */
  text: string;
  /** The measured numbers of `text`, code included, read on demand. */
  allNumbers: () => NumberClaim[];
  /** The text's title heading, in claim tokens joined, or null. */
  title: string | null;
  /** Sections each point of the text stands in, read on demand. */
  sectionAt: (idx: number) => string;
  /** The scope of a point of the text (scopeAt). */
  scopeAt: (idx: number) => Scope;
}

function readSource(s: SourceText, subject: string, units: UnitTable): ReadSource {
  const claims = textClaims(s.text, subject, units);
  const headings = headingsOf(claims.content);
  let all: NumberClaim[] | undefined;
  return {
    source: s.source,
    claims,
    text: s.text,
    allNumbers: () => (all ??= numberClaims(s.text, units)),
    title: titleOf(headings),
    sectionAt: (idx) => openHeadings(headings, idx).map((h) => h.tokens.join(" ")).join(" "),
    scopeAt: (idx) => scopeAt(headings, idx),
  };
}

/** The title of a text: its first heading, when that is of level 1 ("# Runbook: nightly
 *  backup"). */
function titleOf(headings: ReturnType<typeof headingsOf>): string | null {
  const first = headings[0];
  return first && first.level === 1 ? first.tokens.join(" ") : null;
}

/**
 * Whether a statement of the page and one of a source are made under different conditions
 * (scopesDiffer). A page and its source each have a title of their own ("# Nightly Backup",
 * "# Runbook: nightly backup"); a statement right under its text's title stands in no
 * section, and two titles that share a word are no two conditions.
 */
function scopesDifferAcross(a: Scope, titleA: string | null, b: Scope, titleB: string | null): boolean {
  const local = (x: Scope, title: string | null): Scope => (title !== null && x.heading.join(" ") === title ? { ...x, heading: [] } : x);
  return scopesDiffer(local(a, titleA), local(b, titleB));
}

/** Compare a page with the sources it cites. */
export function checkAgainstSources(page: CheckedPage, sources: readonly SourceText[], units: UnitTable): SourceCheck {
  const read = sources.map((s) => readSource(s, page.subject, units));
  const pageHeadings = headingsOf(page.claims.content);
  const title = titleOf(pageHeadings);
  const mismatches: SourceMismatch[] = [];
  const notInSources: NotInSources[] = [];
  const reported = new Set<string>();
  const report = <T extends { kind: string; claim: string; pageSays: string }>(list: T[], finding: T) => {
    const once = `${finding.kind}\u0000${finding.claim}\u0000${finding.pageSays}`;
    if (reported.has(once)) return;
    reported.add(once);
    list.push(finding);
  };

  for (const d of page.claims.dates) {
    const mismatch = dateMismatch(d, scopeAt(pageHeadings, d.at), title, page.subject, page.claims, read);
    if (mismatch) report(mismatches, mismatch);
    else if (page.absence && !read.some((s) => hasYear(s.text, d.rawValue.slice(0, 4)))) {
      report(notInSources, { kind: "date", claim: dateLabel(d), pageSays: sentenceOf(page.claims, d.at), value: d.rawValue });
    }
  }

  for (const n of page.claims.numbers) {
    const mismatch = numberMismatch(n, title, page.subject, read);
    if (mismatch) report(mismatches, mismatch);
    else if (page.absence && !read.some((s) => hasMeasure(s, n, units))) {
      report(notInSources, { kind: "number", claim: n.label, pageSays: n.excerpt, value: n.written });
    }
  }

  for (const v of page.claims.versions) {
    const mismatch = versionMismatch(v, title, page.subject, read);
    if (mismatch) report(mismatches, mismatch);
    else if (page.absence && !read.some((s) => hasVersion(s.text, v.version))) {
      report(notInSources, { kind: "version", claim: v.label, pageSays: v.excerpt, value: v.version });
    }
  }

  for (const m of polarMismatches(page, title, read)) report(mismatches, m);

  return { mismatches, notInSources };
}

// ── Which source statements are about the page ───────────────────

/** A statement of a source the page's claim is compared with. */
interface Candidate<C extends { at: number }> {
  source: ReadSource;
  claim: C;
}

/**
 * Of the source statements of a claim, those about the page's subject. A source that gives
 * the claim in several sections gives it for several things ("## Aero 3", "## Aero 4"), and
 * only the statements whose section or own sentence names the subject are about the page
 * ("## History: Kestrel was released in 2018"); a source that gives it in one section, or in
 * none, gives it for what it is about. Each source is read so on its own: two sources that
 * each state the claim once are two statements of it.
 */
function aboutSubject<C extends { at: number }>(candidates: ReadonlyArray<Candidate<C>>, subject: string): Array<Candidate<C>> {
  const bySource = new Map<ReadSource, Array<Candidate<C>>>();
  for (const c of candidates) bySource.set(c.source, [...(bySource.get(c.source) ?? []), c]);
  const pool: Array<Candidate<C>> = [];
  for (const [s, own] of bySource) {
    const sections = own.map((c) => s.sectionAt(c.claim.at));
    const names = (c: Candidate<C>, i: number) =>
      mentionsName(sections[i]!, subject) || mentionsName(claimTokens(sentenceOf(s.claims, c.claim.at)).join(" "), subject);
    if (new Set(sections).size > 1) pool.push(...own.filter(names));
    else pool.push(...own);
  }
  return pool;
}

// ── Dates ────────────────────────────────────────────────────────

/** "released in ?", as the other claims are labelled. */
const dateLabel = (d: DateClaim) => d.label.replace(/\byear\b/, "?");

function dateMismatch(d: DateClaim, scope: Scope, title: string | null, subject: string, page: TextClaims, read: readonly ReadSource[]): SourceMismatch | null {
  const candidates: Array<Candidate<DateClaim>> = [];
  for (const s of read) {
    for (const c of s.claims.dates) {
      if (c.label !== d.label || c.subject !== d.subject) continue;
      // "## On Linux: released in 2017" and "## On Windows: released in 2018" are two dates.
      if (scopesDifferAcross(scope, title, s.scopeAt(c.at), s.title)) continue;
      candidates.push({ source: s, claim: c });
    }
  }
  const pool = aboutSubject(candidates, subject);
  if (pool.length === 0 || pool.some((c) => sameDate(c.claim.rawValue, d.rawValue))) return null;
  const first = pool[0]!;
  return {
    kind: "date",
    claim: dateLabel(d),
    subject: d.subject,
    pageSays: sentenceOf(page, d.at),
    pageValue: d.rawValue,
    source: first.source.source,
    sourceSays: sentenceOf(first.source.claims, first.claim.at),
    sourceValue: first.claim.rawValue,
  };
}

/** The year as a number of its own in `text`: "2015" in "started work in 2015". */
function hasYear(text: string, year: string): boolean {
  return new RegExp(`(?<![\\p{N}])${year}(?![\\p{N}])`, "u").test(text);
}

// ── Measured numbers ─────────────────────────────────────────────

function numberMismatch(n: NumberClaim, title: string | null, subject: string, read: readonly ReadSource[]): SourceMismatch | null {
  // The source statements of this claim in the page's scope: the same sentence, and no
  // other condition ("On Linux" against "On Windows").
  const candidates: Array<Candidate<NumberClaim>> = [];
  for (const s of read) {
    for (const c of s.claims.numbers) {
      if (c.key !== n.key || scopesDifferAcross(n, title, c, s.title)) continue;
      candidates.push({ source: s, claim: c });
    }
  }
  const pool = aboutSubject(candidates, subject);
  if (pool.length === 0 || pool.some((c) => sameMeasure(c.claim, n))) return null;
  const first = pool[0]!;
  return {
    kind: "number",
    claim: n.label,
    subject,
    pageSays: n.excerpt,
    pageValue: n.written,
    source: first.source.source,
    sourceSays: first.claim.excerpt,
    sourceValue: first.claim.written,
  };
}

/** Numbers in a text the number rule reads no unit for: "40" in a table whose header says
 *  "(minutes)", "15" in "every 15 to 20 minutes". */
const BARE_NUMBER = /(?<![\p{L}\p{N}.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?![\p{L}\p{N}]|[.,]\p{N})/gu;

/** Whether a source states the measure `n`: a number of its dimension that agrees, or a
 *  number without a unit that agrees in some unit of the dimension. */
function hasMeasure(s: ReadSource, n: NumberClaim, units: UnitTable): boolean {
  const measured = s.allNumbers();
  if (measured.some((c) => c.dim === n.dim && sameMeasure(c, n))) return true;
  const factors = [...units.units.values()].filter((u) => u.dim === n.dim).map((u) => u.factor);
  if (factors.length === 0) factors.push(1);
  for (const m of s.text.matchAll(BARE_NUMBER)) {
    const at = m.index!;
    if (measured.some((c) => c.at <= at && at < c.end)) continue;
    const plain = m[1]!.replace(/,/g, "");
    const decimals = plain.includes(".") ? plain.length - plain.indexOf(".") - 1 : 0;
    const value = parseFloat(plain);
    const half = 0.5 * 10 ** -decimals;
    if (factors.some((f) => sameMeasure({ value: value * f, half: half * f }, n))) return true;
  }
  return false;
}

// ── Required versions ────────────────────────────────────────────

function versionMismatch(v: VersionClaim, title: string | null, subject: string, read: readonly ReadSource[]): SourceMismatch | null {
  const candidates: Array<Candidate<VersionClaim>> = [];
  for (const s of read) {
    for (const c of s.claims.versions) {
      if (c.key !== v.key || scopesDifferAcross(v, title, c, s.title)) continue;
      candidates.push({ source: s, claim: c });
    }
  }
  const pool = aboutSubject(candidates, subject);
  if (pool.length === 0 || pool.some((c) => sameVersion(c.claim.version, v.version))) return null;
  const first = pool[0]!;
  return {
    kind: "version",
    claim: v.label,
    subject: v.subject,
    pageSays: v.excerpt,
    pageValue: v.version,
    source: first.source.source,
    sourceSays: first.claim.excerpt,
    sourceValue: first.claim.version,
  };
}

/** Whether `text` holds the version as a number of its own, at least as precise: "20" and
 *  "20.11" for "20", but only "3.11" or "3.11.4" for "3.11". */
function hasVersion(text: string, version: string): boolean {
  const parts = version.split(".").length;
  for (const m of text.matchAll(/(?<![\p{L}\p{N}.])v?(\d+(?:\.\d+){0,3})(?![\p{L}\p{N}]|\.\p{N})/gu)) {
    const found = m[1]!;
    if (found.split(".").length >= parts && sameVersion(found, version)) return true;
  }
  return false;
}

// ── Statements and their negation ────────────────────────────────

function polarMismatches(page: CheckedPage, title: string | null, read: readonly ReadSource[]): SourceMismatch[] {
  const out: SourceMismatch[] = [];
  const pageNegated = negatedIndex(page.claims.polar.doNegatives);
  // "Tool T supports batch mode" is read as a statement only against a negated one, so the
  // page's plain statements are read against the sources' denials and the other way round.
  const pageClaims: PolarClaim[] = [...page.claims.polar.claims];
  const sourceClaims = read.map((s) => [...s.claims.polar.claims, ...affirmedClaims(s.claims.content, page.subject, pageNegated, s.claims.sentences)]);
  const sourceNegated = negatedIndex(read.flatMap((s) => s.claims.polar.doNegatives));
  pageClaims.push(...affirmedClaims(page.claims.content, page.subject, sourceNegated, page.claims.sentences));

  const seen = new Set<string>();
  for (const p of pageClaims) {
    const once = `${p.key}\u0000${p.positive}\u0000${p.excerpt}`;
    if (seen.has(once)) continue;
    seen.add(once);
    const candidates: Array<Candidate<PolarClaim>> = [];
    read.forEach((s, i) => {
      for (const c of sourceClaims[i]!) {
        if (c.key !== p.key || scopesDifferAcross(p, title, c, s.title)) continue;
        candidates.push({ source: s, claim: c });
      }
    });
    const pool = aboutSubject(candidates, page.subject);
    const found = pool.find((c) => c.claim.positive !== p.positive);
    if (!found || pool.some((c) => c.claim.positive === p.positive)) continue;
    out.push({
      kind: "negation",
      claim: p.label,
      subject: p.subject,
      pageSays: p.excerpt,
      pageValue: p.positive ? "yes" : "no",
      source: found.source.source,
      sourceSays: found.claim.excerpt,
      sourceValue: found.claim.positive ? "yes" : "no",
    });
  }
  return out;
}

// ── Tables ───────────────────────────────────────────────────────

/**
 * A spreadsheet or CSV file as the claim rules can read it: each cell a paragraph of its
 * own, so that a cell is a sentence and two rows never run into one, and each sheet of an
 * extracted workbook ("--- Sheet: Aero 4 ---") a heading, so that what a sheet says is
 * scoped to it as what a section says is. Quoted cells may hold commas, doubled quotes and
 * line breaks.
 */
export function tableAsText(csv: string): string {
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  let atStart = true;
  const flush = () => {
    const t = cell.trim();
    if (t) out.push(t);
    cell = "";
    atStart = true;
  };
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!;
    if (quoted) {
      if (ch === '"' && csv[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (atStart && ch === "-" && csv.startsWith("--- Sheet: ", i)) {
      const end = csv.indexOf("\n", i);
      const line = csv.slice(i, end < 0 ? csv.length : end);
      const sheet = /^--- Sheet: (.*) ---\s*$/.exec(line);
      if (sheet) {
        out.push(`# ${sheet[1]}`);
        i = end < 0 ? csv.length : end;
        continue;
      }
    }
    if (ch === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
      atStart = false;
    } else if (ch === "," || ch === "\n" || ch === "\r") {
      flush();
    } else {
      cell += ch;
      atStart = false;
    }
  }
  flush();
  return out.join("\n\n");
}

/** Tags that end a block of text: what is on either side of them is no one sentence. */
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "body", "br", "caption", "dd", "details", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "footer", "form", "head", "header", "hr", "html", "li", "main", "nav",
  "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "title", "tr", "ul",
]);
/** Tags inside a sentence: they come out and leave the words as they were. */
const INLINE_TAGS = new Set([
  "a", "abbr", "b", "bdi", "bdo", "cite", "data", "del", "dfn", "em", "font", "i", "ins", "kbd", "mark", "q",
  "s", "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var", "wbr",
]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…" };

/**
 * The text of an HTML source (a fetched page, a Confluence page) as prose for the check:
 * a paragraph, a list item or a table cell a sentence of its own, a heading a Markdown
 * heading so that what a section says is scoped to it, inline markup taken out without
 * cutting the sentence it is in, code in backticks as on a page, entities read.
 */
export function htmlProse(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(\/?)([a-zA-Z][\w:-]*)\b[^>]*>/g, (_, close: string, tag: string) => {
      const name = tag.toLowerCase();
      const heading = /^h([1-6])$/.exec(name);
      if (heading) return close ? "\n\n" : `\n\n${"#".repeat(Number(heading[1]))} `;
      if (name === "code" || name === "tt") return "`";
      if (BLOCK_TAGS.has(name)) return "\n\n";
      if (INLINE_TAGS.has(name)) return "";
      return " "; // anything else (a Confluence macro): no word runs into the next
    })
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name[0] === "#") {
        const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      return ENTITIES[name.toLowerCase()] ?? whole;
    });
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ── Helpers ──────────────────────────────────────────────────────

/** The sentence of `claims` that holds the point `idx`, as written. */
function sentenceOf(claims: TextClaims, idx: number): string {
  let found = claims.sentences[0];
  for (const s of claims.sentences) {
    if (s.at > idx) break;
    found = s;
  }
  return (found?.text ?? "").replace(/\s+/g, " ").trim();
}
