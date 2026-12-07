/**
 * Statements the contradiction detector compares, apart from date claims (plan A4):
 * measured numbers with a unit, required versions, statements and their negation, and
 * frontmatter values. Each extractor returns claims with a key; two claims can only
 * contradict each other when their keys are equal, so a key holds everything that has to
 * match (the subject, the predicate, the rest of the sentence) and nothing that may differ.
 *
 * The rules are deliberately strict. A warning that is often wrong teaches people to
 * ignore all of them, so a rule here misses a contradiction sooner than it reports one
 * that is not there. Each one is measured on the labelled set in
 * src/__tests__/fixtures/contradiction-set.yaml.
 */

import {
  claimTokens,
  dateClaimSubject,
  mentionsName,
  resolveReferent,
  sentenceEnd,
  sentenceStart,
  statementTokens,
  SUBJECT_DEMONSTRATIVES,
  SUBJECT_LEADING_WORDS,
  SUBJECT_POSSESSIVES,
  SUBJECT_PRONOUNS,
} from "./claim-text.js";
import { CODE_SPAN_RE, withoutCodeBlocks } from "./okf-compat.js";

// ── What a page is about ─────────────────────────────────────────

/** Words that, at the end of a title, name an aspect of a thing or a kind of document
 *  about it: "Refund Policy FAQ", "YOLO History" and "Storage Defaults" are about the
 *  refund policy, YOLO and storage. */
const ASPECT_WORDS = new Set([
  "faq", "faqs", "notes", "guide", "guides", "overview", "history", "origin", "origins",
  "summary", "card", "evaluation", "benchmark", "benchmarks", "profiling", "setup",
  "internals", "runbook", "timeline", "revisions", "coverage", "checklist", "limitations",
  "limits", "features", "introduction", "intro", "tutorial", "reference", "docs",
  "documentation", "manual", "handbook", "details", "changelog", "readme", "primer",
  "cheatsheet", "troubleshooting", "playbook", "basics", "results", "report", "analysis",
  "sizing", "adoption", "deployment", "configuration", "config", "settings", "defaults",
  "security", "performance", "requirements", "architecture", "design", "specification",
  "spec", "properties", "facts", "release", "releases",
]);

/**
 * What a page is about, from its title, in claim tokens: trailing aspect words are taken
 * off, so "Refund Policy FAQ" and "Refund Policy" are about the same thing and "Product 5"
 * and "Product 6" are not. A title made only of aspect words is kept whole.
 */
export function pageSubject(title: string): string {
  const tokens = claimTokens(title);
  let end = tokens.length;
  while (end > 1 && ASPECT_WORDS.has(tokens[end - 1]!)) end--;
  return tokens.slice(0, end).join(" ");
}

/** Abbreviations that name a kind of thing, not one thing: "the API" of one service is
 *  not the API of another. */
const GENERIC_ACRONYMS = new Set([
  "API", "APIS", "CPU", "GPU", "RAM", "SLA", "SLO", "CDN", "TLS", "SSL", "URL", "URI", "HTTP",
  "HTTPS", "JSON", "XML", "YAML", "CSV", "SQL", "DNS", "VM", "VMS", "OS", "UI", "UX", "CLI",
  "SDK", "KPI", "ROI", "ETA", "FAQ", "TCP", "UDP", "IP", "IO", "ID", "IDS", "PR", "CI", "CD",
  "QA", "PDF", "HTML", "CSS", "JS", "TS", "CEO", "CTO", "UTC", "GMT", "AM", "PM", "TODO",
  "NOTE", "README", "EUR", "USD", "GBP", "JPY", "CHF", "CNY",
]);

/** A token that names one thing: with a digit and at least two letters (YOLOv3, GPT4),
 *  with a capital inside (PostgreSQL), or in capitals (COCO) and not a generic abbreviation. */
export function isNameToken(token: string): boolean {
  if (GENERIC_ACRONYMS.has(token.toUpperCase())) return false;
  const letters = token.match(/\p{L}/gu)?.length ?? 0;
  if (/\p{N}/u.test(token) && letters >= 2) return true;
  if (/\p{Ll}\p{Lu}/u.test(token)) return true;
  return letters >= 2 && /^[\p{Lu}\p{N}]+$/u.test(token);
}

/** Words before a name that make it a common noun: "the API", "a V100". */
const DETERMINERS = new Set(["the", "a", "an", "this", "that", "these", "those", "its", "their", "our", "my", "your", "each", "every"]);

const WORD = /[\p{L}\p{N}]+(?:['’.+-][\p{L}\p{N}]+)*/gu;

function words(text: string): Array<{ word: string; at: number }> {
  return [...text.matchAll(WORD)].map((m) => ({ word: m[0]!, at: m.index ?? 0 }));
}

/**
 * The name nearest before position `end` of `sentence`, lower-cased, or null: the subject
 * of "YOLOv3 achieves 57.9% mAP on COCO". Only before, so that "on COCO" after the number
 * does not make two papers' results one claim. A name after an article is a common noun
 * ("the API"), and gives null.
 */
export function nameBefore(sentence: string, end: number): string | null {
  const ws = words(sentence.slice(0, end));
  for (let i = ws.length - 1; i >= 0; i--) {
    if (!isNameToken(ws[i]!.word)) continue;
    if (i > 0 && DETERMINERS.has(ws[i - 1]!.word.toLowerCase())) return null;
    return ws[i]!.word.toLowerCase();
  }
  return null;
}

// ── Text the rules read ──────────────────────────────────────────

const blank = (m: string) => m.replace(/[^\n]/g, " ");

/** The page body with code blanked out (offsets kept): a statement in a code block is
 *  an example, not a claim. Code blocks are fenced (a fence closes only on one of the same
 *  character at least as long, or at the end of the page) or indented four spaces or a tab
 *  after a blank line outside a list. */
export function proseOf(content: string): string {
  return withoutCodeBlocks(content).replace(CODE_SPAN_RE, blank);
}

/** A line that is a block of its own, which a sentence does not run into or out of: a
 *  heading, a setext underline or thematic break, a table row (any line with a pipe), a
 *  blockquote. A list item is one too, but its wrapped lines carry on the item. */
const OWN_BLOCK = /^ {0,3}(?:#{1,6}(?:\s|$)|=+\s*$|(?:[-*_][ \t]*){3,}$|-+\s*$|>)|\|/;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;

/** The text with the line breaks inside a paragraph read as spaces, as Markdown does, so a
 *  sentence wrapped over lines is read whole (offsets kept). A blank line ends a paragraph;
 *  a heading, a table row, a quote or a rule keeps its breaks, and a list item starts anew. */
function joinWrappedLines(text: string): string {
  const lines = text.split("\n");
  let out = lines[0]!;
  for (let i = 1; i < lines.length; i++) {
    const here = lines[i - 1]!;
    const next = lines[i]!;
    const wrapped = here.trim() !== "" && next.trim() !== "" && !OWN_BLOCK.test(here) && !OWN_BLOCK.test(next) && !LIST_ITEM.test(next);
    out += (wrapped ? " " : "\n") + next;
  }
  return out;
}

/**
 * The page body as the claim rules read it: like proseOf, and with inline code the whole
 * sentence it stands in is blanked too (offsets kept). Without its code a sentence says
 * less than it does: "Tool T can use `Postgres`" and "Tool T cannot use `SQLite`" would be
 * one statement and its denial, and the timeouts of `alpha` and `beta` one number.
 */
export function claimProseOf(content: string): string {
  const fenced = joinWrappedLines(withoutCodeBlocks(content));
  const prose = fenced.replace(CODE_SPAN_RE, blank);
  const spans = [...fenced.matchAll(CODE_SPAN_RE)];
  if (spans.length === 0) return prose;
  const chars = prose.split("");
  for (const m of spans) {
    const from = sentenceStart(prose, m.index!);
    const to = Math.min(sentenceEnd(prose, m.index! + m[0]!.length), prose.length - 1);
    for (let k = from; k <= to; k++) if (chars[k] !== "\n") chars[k] = " ";
  }
  return chars.join("");
}

export interface Sentence {
  at: number;
  text: string;
  /** The mark that ends it: ".", "?", a line break, or "" at the end of the text. */
  mark: string;
  /** Its last word in claim tokens. */
  last: string;
}

/** Each sentence of `text` with its start and the mark that ends it, skipping headings
 *  and table rows. The rules below take this list so that a page is split once. */
export function pageSentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  let i = 0;
  // The start of the line `i` is on, kept up as `i` moves: looking back for it at each
  // sentence would read a long line once per sentence on it.
  let lineStart = 0;
  let scanned = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) break;
    const end = sentenceEnd(text, i);
    for (; scanned < i; scanned++) if (text[scanned] === "\n") lineStart = scanned + 1;
    let k = lineStart;
    while (text[k] === " " || text[k] === "\t") k++;
    if (text[k] !== "#" && text[k] !== "|") {
      const sentence = text.slice(i, end);
      const tokens = statementTokens(sentence);
      out.push({ at: i, text: sentence, mark: text[end] ?? "", last: tokens[tokens.length - 1] ?? "" });
    }
    i = end + 1;
  }
  return out;
}

export interface Heading {
  at: number;
  level: number;
  tokens: string[];
}

/** The headings of a page with their positions and levels, for the headings a claim stands under. */
export function headingsOf(text: string): Heading[] {
  return [...text.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((m) => ({ at: m.index ?? 0, level: m[1]!.length, tokens: claimTokens(m[2]!) }));
}

/** Where a claim stands on its page, by the headings over it. */
export interface Scope {
  /** The heading right above the claim, in claim tokens. */
  heading: string[];
  /** The headings over the claim that state a condition ("On Linux", "With a warm cache"),
   *  outermost first, joined; "" when there are none. */
  conditions: string;
}

/** Words a heading that states a condition starts with: "On Linux", "For admins". */
const CONDITION_HEADING = new Set(["on", "in", "for", "with", "without", "under", "using", "via", "when", "if", "unless", "during", "within", "inside", "outside"]);

/** The headings open at the point `idx`, outermost first: each closes at the next heading
 *  of its level or higher. */
export function openHeadings(headings: readonly Heading[], idx: number): Heading[] {
  const open: Heading[] = [];
  for (const h of headings) {
    if (h.at > idx) break;
    while (open.length > 0 && open[open.length - 1]!.level >= h.level) open.pop();
    open.push(h);
  }
  return open;
}

/** The scope of the point `idx`: the headings that are open there, each closing at the next
 *  heading of its level or higher. */
export function scopeAt(headings: readonly Heading[], idx: number): Scope {
  const open = openHeadings(headings, idx);
  return {
    heading: open[open.length - 1]?.tokens ?? [],
    conditions: open.filter((h) => CONDITION_HEADING.has(h.tokens[0] ?? "")).map((h) => h.tokens.join(" ")).join(" / "),
  };
}

/** Two claims made under different conditions, as their headings tell: different condition
 *  headings over them, or nearest headings that differ as conditions do (headingsDiffer). */
export function scopesDiffer(a: Scope, b: Scope): boolean {
  return a.conditions !== b.conditions || headingsDiffer(a.heading, b.heading);
}

const HEADING_FILLER = new Set(["with", "without", "from", "into", "over", "under", "about", "after", "before", "this", "that", "these", "those", "when", "where", "which", "their", "there", "and", "the", "for", "are", "was", "were", "has", "have"]);

/**
 * Two headings that state different conditions: they differ, and share a word, as "Measured
 * with a cold cache" and "Measured with a warm cache" do. Headings with nothing in common
 * ("Performance", "Benchmarks") are only different section names, and say nothing about
 * whether two numbers under them measure the same thing.
 */
export function headingsDiffer(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0 || a.join(" ") === b.join(" ")) return false;
  const inA = new Set(a.filter((w) => w.length >= 3 && !HEADING_FILLER.has(w)));
  return b.some((w) => inA.has(w));
}

// ── Subjects of a statement ──────────────────────────────────────

/** Sentences starting with these are conditions, not statements of fact. */
const SUBORDINATORS = new Set(["if", "when", "whenever", "unless", "although", "though", "because", "before", "after", "until", "while", "whether", "once", "since", "where"]);
/** A subject that is a person addressed or speaking is about the page's own thing. */
const PERSONAL_SUBJECTS = new Set(["you", "we", "i", "one", "users", "user"]);
const EXPLETIVES = new Set(["there", "here"]);
const MAX_SUBJECT_TOKENS = 6;

export interface StatementSubject {
  /** In claim tokens: "tool t", "public api". */
  subject: string;
  /** The subject holds a name ("Plugin P", "YOLOv3"), so it is one thing wherever it is said. */
  named: boolean;
}

/**
 * The subject of a statement: the words from the start of the sentence to its verb, with a
 * leading article taken off. None (the sentence starts with the verb, as a list item may)
 * means the page; "it" and "this tool" mean what the sentence before is about; "you" means
 * the page's own thing. Null when the words before the verb are not a plain subject: a
 * clause ("In version 1, Tool T"), a condition ("If ..."), or too long.
 */
export function statementSubject(text: string, sentenceAt: number, verbAt: number, page: string): StatementSubject | null {
  const raw = text.slice(sentenceAt, verbAt);
  const plain = raw.replace(/\[\[[^\]]*\]\]/g, "x").replace(/\([^)]*\)/g, " ");
  if (/[,;:—–!?"“”]/.test(plain)) return null;
  const tokens = statementTokens(raw);
  while (tokens.length > 0 && SUBJECT_LEADING_WORDS.has(tokens[0]!)) tokens.shift();
  if (tokens.length === 0) return { subject: page, named: false };
  if (tokens.length > MAX_SUBJECT_TOKENS) return null;
  const first = tokens[0]!;
  if (SUBORDINATORS.has(first) || EXPLETIVES.has(first)) return null;
  if (tokens.length === 1 && PERSONAL_SUBJECTS.has(first)) return { subject: `${page} ${first}`, named: false };
  if ((tokens.length === 1 && SUBJECT_PRONOUNS.has(first)) || SUBJECT_DEMONSTRATIVES.has(first)) {
    return { subject: resolveReferent(text, sentenceAt, page), named: false };
  }
  if (SUBJECT_POSSESSIVES.has(first)) {
    return { subject: `${resolveReferent(text, sentenceAt, page)} ${tokens.slice(1).join(" ")}`.trim(), named: false };
  }
  // A capital is a name only where it is not the first word of the sentence.
  const ws = words(raw);
  const named = ws.some((w, i) => isNameToken(w.word) || (i > 0 && /^\p{Lu}/u.test(w.word) && !GENERIC_ACRONYMS.has(w.word.toUpperCase())));
  return { subject: tokens.join(" "), named };
}

/** Whether two statements with the same subject are about one thing: the subject is a
 *  name, names one of the two pages, or both pages are about the same thing. */
export function sameThing(subject: string, named: boolean, pageA: string, pageB: string): boolean {
  return named || pageA === pageB || mentionsName(subject, pageA) || mentionsName(subject, pageB);
}

// ── Measured numbers ─────────────────────────────────────────────

export interface UnitDef {
  /** As written after a number, matched without regard to case: "ms", "days", "rps". */
  name: string;
  /** What it measures; numbers are compared only within one dimension. */
  dim: string;
  /** Multiplier to the dimension's base unit: 0.001 for "ms" in seconds. */
  factor: number;
}

/** A unit from `lint.units` in the configuration: a name, and optionally the unit it is a
 *  multiple of ("krps" as 1000 "rps"). */
export interface ConfiguredUnit {
  name: string;
  as?: string;
  factor?: number;
}

const unitList = (dim: string, entries: Array<[string, number]>): UnitDef[] => entries.map(([name, factor]) => ({ name, dim, factor }));

/** The units the number rule knows without configuration. */
export const DEFAULT_UNITS: readonly UnitDef[] = [
  ...unitList("%", [["%", 1], ["percent", 1]]),
  ...unitList("time", [
    ["ns", 1e-9], ["µs", 1e-6], ["ms", 1e-3], ["s", 1], ["sec", 1], ["secs", 1], ["second", 1], ["seconds", 1],
    ["min", 60], ["mins", 60], ["minute", 60], ["minutes", 60], ["h", 3600], ["hr", 3600], ["hrs", 3600], ["hour", 3600], ["hours", 3600],
    ["day", 86400], ["days", 86400], ["week", 604800], ["weeks", 604800], ["month", 2592000], ["months", 2592000],
    ["year", 31536000], ["years", 31536000],
  ]),
  ...unitList("size", [
    ["byte", 1], ["bytes", 1], ["kb", 1e3], ["mb", 1e6], ["gb", 1e9], ["tb", 1e12], ["pb", 1e15],
    ["kib", 1024], ["mib", 1024 ** 2], ["gib", 1024 ** 3], ["tib", 1024 ** 4],
  ]),
  ...unitList("count", [["k", 1e3], ["thousand", 1e3], ["million", 1e6], ["billion", 1e9], ["bn", 1e9], ["trillion", 1e12]]),
  ...unitList("eur", [["eur", 1], ["euro", 1], ["euros", 1]]),
  ...unitList("usd", [["usd", 1], ["dollar", 1], ["dollars", 1]]),
  ...unitList("gbp", [["gbp", 1]]),
  ...unitList("jpy", [["jpy", 1], ["yen", 1]]),
  ...unitList("chf", [["chf", 1]]),
  ...unitList("cny", [["cny", 1]]),
  ...unitList("fps", [["fps", 1]]),
  ...unitList("map", [["map", 1]]),
  ...unitList("ap", [["ap", 1]]),
  ...unitList("parameters", [["parameters", 1], ["params", 1]]),
  ...unitList("layers", [["layers", 1]]),
];

/** The unit a dimension is shown in, in a claim label. Counts show none: "has ? users". */
const DIM_LABEL: Record<string, string> = { time: "s", size: "bytes", count: "" };

/** The units the old number rule knew; its claim labels are still accepted by
 *  reconciliation pages written before A4. */
const LEGACY_UNITS = new Set(["%", "fps", "ms", "s", "map", "ap", "parameters", "params", "layers", "million", "billion", "k"]);

const CURRENCY_SYMBOLS: Record<string, string> = { "€": "eur", "$": "usd", "£": "gbp", "¥": "jpy" };
const SCALES: Record<string, number> = { k: 1e3, thousand: 1e3, million: 1e6, billion: 1e9, bn: 1e9, trillion: 1e12 };

const NUMBER = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface UnitTable {
  units: Map<string, UnitDef>;
  postfix: RegExp;
  prefix: RegExp;
}

/** The default units plus those configured. A configured unit with `as` is a multiple of
 *  a known unit and is compared with it; without, it is a dimension of its own. */
export function unitTable(configured: readonly ConfiguredUnit[] = []): UnitTable {
  const units = new Map<string, UnitDef>();
  for (const u of DEFAULT_UNITS) units.set(u.name, u);
  for (const c of configured) {
    const name = c.name.trim().toLowerCase();
    if (!name) continue;
    const base = c.as ? units.get(c.as.trim().toLowerCase()) : undefined;
    const factor = c.factor ?? 1;
    units.set(name, base ? { name, dim: base.dim, factor: factor * base.factor } : { name, dim: (c.as ?? name).trim().toLowerCase(), factor });
  }
  const names = [...units.keys()].sort((a, b) => b.length - a.length).map(escapeRegex);
  const postfix = new RegExp(String.raw`(?<![\p{L}\p{N}.,])(${NUMBER})\s?(${names.join("|")})(?![\p{L}\p{N}])`, "giu");
  const scales = Object.keys(SCALES).join("|");
  const prefix = new RegExp(
    String.raw`(?:([€$£¥])|\b(EUR|USD|GBP|JPY|CHF|CNY)\s)\s?(${NUMBER})(?:\s?(${scales})(?![\p{L}\p{N}]))?`,
    "gu",
  );
  return { units, postfix, prefix };
}

export interface NumberClaim {
  /** The sentence with this number replaced by N and its unit by its dimension. */
  key: string;
  /** The key as shown, with "?" for the number. */
  label: string;
  /** The label the number rule gave this claim before A4, for reconciliation pages that
   *  name it. Undefined for a unit the old rule did not know. */
  legacyLabel?: string;
  /** In the dimension's base unit. */
  value: number;
  /** Half the last written digit, in the base unit: "91%" is anything from 90.5 to 91.5. */
  half: number;
  /** The number and its unit as written: "30 s", "$5k". */
  written: string;
  /** The dimension of the unit: "time", "percent", a currency. */
  dim: string;
  /** Where the number and its unit start and end in the text. */
  at: number;
  end: number;
  excerpt: string;
  /** The sentence in claim tokens, for whether it names a page. */
  sentence: string;
  /** The name written nearest before the number, or null. */
  name: string | null;
  /** The heading the number stands under, in claim tokens. */
  heading: string[];
  /** The condition headings over it (see Scope). */
  conditions: string;
}

/** A comparison sign written just before a number. Claim tokens have no signs, so it is
 *  kept as the words a page would write for it: "< 30 ms" is "less than 30 ms", a bound
 *  that "> 10 ms" does not contradict and "less than 40 ms" does. */
const COMPARISON_SIGN = /(<=|>=|≤|≥|⩽|⩾|<|>)\s*$/;
const COMPARISON_WORDS: Record<string, string[]> = {
  "<": ["less", "than"],
  ">": ["more", "than"],
  "<=": ["at", "most"],
  "≤": ["at", "most"],
  "⩽": ["at", "most"],
  ">=": ["at", "least"],
  "≥": ["at", "least"],
  "⩾": ["at", "least"],
};

/** Every number with a known unit in `text` (which proseOf has been applied to). */
export function numberClaims(text: string, table: UnitTable): NumberClaim[] {
  type Hit = { start: number; end: number; value: number; half: number; dim: string; unit?: string };
  const hits: Hit[] = [];
  const parse = (num: string) => {
    const plain = num.replace(/,/g, "");
    const decimals = plain.includes(".") ? plain.length - plain.indexOf(".") - 1 : 0;
    return { n: parseFloat(plain), half: 0.5 * 10 ** -decimals };
  };
  for (const m of text.matchAll(table.prefix)) {
    const dim = m[1] ? CURRENCY_SYMBOLS[m[1]]! : m[2]!.toLowerCase();
    const { n, half } = parse(m[3]!);
    const scale = m[4] ? SCALES[m[4].toLowerCase()]! : 1;
    hits.push({ start: m.index!, end: m.index! + m[0]!.length, value: n * scale, half: half * scale, dim });
  }
  for (const m of text.matchAll(table.postfix)) {
    const unit = m[2]!.toLowerCase();
    const def = table.units.get(unit)!;
    // "the 1990s" is a decade, not 1990 seconds.
    if (unit === "s" && !/\s/.test(m[0]!) && /^\d{3}0$/.test(m[1]!)) continue;
    const { n, half } = parse(m[1]!);
    const start = m.index!;
    const end = start + m[0]!.length;
    if (hits.some((h) => h.start < end && start < h.end)) continue; // "$5k" is one amount
    hits.push({ start, end, value: n * def.factor, half: half * def.factor, dim: def.dim, unit });
  }

  const headings = headingsOf(text);
  const claims: NumberClaim[] = [];
  for (const h of hits.sort((a, b) => a.start - b.start)) {
    const s0 = Math.max(sentenceStart(text, h.start), h.start - 200);
    const end = sentenceEnd(text, h.end);
    // "Is the timeout 30 s?" asks; it does not say.
    if (text[end] === "?" || text[end] === "？") continue;
    const s1 = Math.min(end, h.end + 200);
    const before = text.slice(s0, h.start);
    const after = text.slice(h.end, s1);
    const dimLabel = DIM_LABEL[h.dim] ?? h.dim;
    const sign = COMPARISON_SIGN.exec(before);
    const beforeTokens = sign ? [...statementTokens(before.slice(0, sign.index)), ...COMPARISON_WORDS[sign[1]!]!] : statementTokens(before);
    const keyTokens = [...beforeTokens, "N", ...(dimLabel ? [dimLabel] : []), ...statementTokens(after)];
    const key = keyTokens.join(" ");
    const claim: NumberClaim = {
      key,
      label: keyTokens.map((t) => (t === "N" ? "?" : t)).join(" ").slice(0, 160),
      value: h.value,
      half: h.half,
      written: text.slice(h.start, h.end).trim(),
      dim: h.dim,
      at: h.start,
      end: h.end,
      excerpt: text.slice(s0, s1).replace(/\s+/g, " ").trim(),
      sentence: statementTokens(text.slice(s0, s1)).join(" "),
      name: nameBefore(text.slice(s0, s1), h.start - s0),
      ...scopeAt(headings, h.start),
    };
    if (h.unit && LEGACY_UNITS.has(h.unit)) claim.legacyLabel = legacyNumberLabel(text, h.start, h.end);
    claims.push(claim);
  }
  return claims;
}

/** The claim label of the number rule before A4: the 30 characters on either side of the
 *  number, units normalised, numbers as "?". */
function legacyNumberLabel(text: string, start: number, end: number): string {
  const context = text.slice(Math.max(0, start - 30), Math.min(text.length, end + 30)).replace(/\n/g, " ").trim();
  const key = context
    .replace(/\bms\b/gi, "s")
    .replace(/\bmillion\b/gi, "count")
    .replace(/\bbillion\b/gi, "count")
    .replace(/\bk\b/g, "count")
    .replace(/\d+\.?\d*/g, "N")
    .toLowerCase()
    .slice(0, 60);
  return key.replace(/\bn\b/gi, "?");
}

/** Two measurements agree when they are equal at the precision the less precise one is
 *  written in: "about 91%" and "91.2%", or "1.5 s" and "1500 ms". */
export function sameMeasure(a: Pick<NumberClaim, "value" | "half">, b: Pick<NumberClaim, "value" | "half">): boolean {
  if (a.value === b.value) return true;
  const tolerance = Math.max(a.half, b.half);
  // A difference of exactly the tolerance disagrees ("2 s" and "2500 ms"). Converting units
  // can leave rounding error of a few units in the last place of the values; take that off
  // the tolerance, but never so much that nothing within it agrees.
  const rounding = Math.min(16 * Number.EPSILON * Math.max(Math.abs(a.value), Math.abs(b.value), 1), tolerance / 2);
  return Math.abs(a.value - b.value) < tolerance - rounding;
}

// ── Dates ────────────────────────────────────────────────────────

/** Two dates agree at the precision both give: two ISO dates must be the same day, a year
 *  and a full date only the same year. */
export function sameDate(a: string, b: string): boolean {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  return iso.test(a) && iso.test(b) ? a === b : a.slice(0, 4) === b.slice(0, 4);
}

// ── Required versions ────────────────────────────────────────────

export interface VersionClaim extends Scope {
  key: string;
  label: string;
  subject: string;
  named: boolean;
  version: string;
  excerpt: string;
  /** Where its sentence starts in the text. */
  at: number;
}

const REQUIREMENT = /\b(requires|require|needs|need|depends on|depend on)\s+(at least\s+)?((?:\.?[A-Z][\w.+#-]*)(?:\s+[A-Z][\w.+#-]*)?)\s+v?(\d+(?:\.\d+){0,3})(?![\w.])/g;
/** A verb denied by what comes right before it: "does not", "doesn't", "no longer". */
const DENIED = /(?:\bnot|\bnever|\bno longer|\bcannot|n['’]t)\s+$/i;
/** A verb said only to be possible by what comes right before it: "may require", "could
 *  also need", "possibly requires". */
const POSSIBLE = /\b(?:may|might|could|would|possibly|perhaps|maybe)\s+(?:(?:also|well|still|even|eventually|soon|then)\s+)?$/i;
const VERB_FORM: Record<string, string> = { requires: "requires", require: "requires", needs: "needs", need: "needs", "depends on": "depends on", "depend on": "depends on" };

/** "Service Z requires Java 17": what needs which version of what. A list or a range of
 *  versions ("Java 17 or 21", "17-21") is not one requirement and is passed over. */
export function versionClaims(text: string, page: string, list: Sentence[] = pageSentences(text)): VersionClaim[] {
  const out: VersionClaim[] = [];
  if (!/\b(?:requires?|needs?|depends? on)\s/.test(text)) return out;
  const headings = headingsOf(text);
  for (const s of list) {
    // "Service Z requires Java 17?" asks; it states no requirement.
    if (s.mark === "?" || s.mark === "？") continue;
    for (const m of s.text.matchAll(REQUIREMENT)) {
      // "does not require Java 17" states no requirement, nor does "may require Java 17";
      // two such never disagree.
      const before = s.text.slice(0, m.index!);
      if (DENIED.test(before) || POSSIBLE.test(before)) continue;
      let tail = s.text.slice(m.index! + m[0]!.length);
      if (/^\s*(?:,|or|and|to|–|-|\/)\s*v?\d/i.test(tail)) continue;
      const atLeast = m[2] ? " at least" : "";
      const later = /^\s*(?:\+|or (?:later|higher|newer|above|greater))/i.exec(tail);
      if (later) tail = tail.slice(later[0].length);
      const orLater = later ? " or later" : "";
      const subject = statementSubject(text, s.at, s.at + m.index!, page);
      if (!subject) continue;
      const verb = VERB_FORM[m[1]!.toLowerCase()]!;
      const name = claimTokens(m[3]!).join(" ");
      const rest = statementTokens(tail).join(" ");
      out.push({
        key: [subject.subject, verb, atLeast, name, orLater, rest].join("\u0000"),
        label: `${verb}${atLeast} ${name} ?${orLater}${rest ? ` ${rest}` : ""}`,
        subject: subject.subject,
        named: subject.named,
        version: m[4]!,
        excerpt: s.text.trim(),
        at: s.at,
        ...scopeAt(headings, s.at),
      });
    }
  }
  return out;
}

/** Two versions agree at the precision both give: "17" and "17.0.2" agree, "17" and "21"
 *  do not. */
export function sameVersion(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return false;
  return true;
}

// ── Statements and their negation ────────────────────────────────

export interface PolarClaim extends Scope {
  key: string;
  label: string;
  subject: string;
  named: boolean;
  positive: boolean;
  excerpt: string;
  /** Where its sentence starts in the text. */
  at: number;
}

/** Auxiliaries a statement can be negated at, and the class two of them must share to be
 *  compared: "is" and "are" are one, "is" and "was" are not (a past state may have ended). */
const AUX_CLASS: Record<string, string> = {
  is: "is", are: "is", "isn't": "is", "aren't": "is", "isn’t": "is", "aren’t": "is",
  was: "was", were: "was", "wasn't": "was", "weren't": "was", "wasn’t": "was", "weren’t": "was",
  can: "can", cannot: "can", "can't": "can", "can’t": "can",
  will: "will", "won't": "will", "won’t": "will",
  must: "must", "mustn't": "must", "mustn’t": "must",
  should: "should", "shouldn't": "should", "shouldn’t": "should",
  has: "has", have: "has", "hasn't": "has", "haven't": "has", "hasn’t": "has", "haven’t": "has",
  does: "do", do: "do", "doesn't": "do", "don't": "do", "doesn’t": "do", "don’t": "do",
  did: "did", "didn't": "did", "didn’t": "did",
};

/** Words that pair with "not" without denying the rest: "not only", "not necessarily". */
const HEDGES = new Set(["only", "just", "merely", "necessarily", "exactly", "quite", "yet"]);

/** Words that are "not" plus another: "disabled" is "not enabled". Only as what the
 *  subject is ("is disabled", "will be disabled", "is currently unsupported"): "has optional
 *  dependencies" says nothing against "has required dependencies". */
const ANTONYMS: Record<string, string> = {
  disabled: "enabled", unavailable: "available", incompatible: "compatible", unsupported: "supported",
  forbidden: "allowed", disallowed: "allowed", optional: "required",
};
const MAX_AUX_INDEX = MAX_SUBJECT_TOKENS + 1;

/**
 * Statements that can be negated: "Tool T supports batch mode", "The public API is not rate
 * limited", "Plugin P cannot run offline", "Encryption at rest is disabled by default". The
 * key is the subject, the auxiliary and the whole rest of the sentence, so "does not support
 * streaming mode" never meets "supports batch mode", and "is not rate limited for internal
 * callers" never meets "is rate limited for external callers".
 *
 * A statement with a full verb and no auxiliary ("Tool T supports batch mode") is found by
 * matching it against the negated statements ("does not support batch mode"): without a
 * parser that is the only safe way to tell where its verb is.
 */
export function polarClaims(text: string, page: string, list: Sentence[] = pageSentences(text)): { claims: PolarClaim[]; doNegatives: PolarClaim[] } {
  const claims: PolarClaim[] = [];
  const doNegatives: PolarClaim[] = [];
  const headings = headingsOf(text);
  for (const s of list) {
    if (s.mark === "?" || s.mark === "？") continue;
    const ws = words(s.text);
    const lower = ws.map((w) => w.word.toLowerCase().replace(/’/g, "'"));
    const auxAt = lower.findIndex((w, i) => i <= MAX_AUX_INDEX && AUX_CLASS[w] !== undefined);
    if (auxAt < 0) continue;
    const aux = lower[auxAt]!;
    const cls = AUX_CLASS[aux]!;
    let positive = !(aux.endsWith("n't") || aux === "cannot");
    let restAt = auxAt + 1;
    if (positive && lower[restAt] === "not") {
      positive = false;
      restAt++;
    }
    if (restAt >= ws.length || HEDGES.has(lower[restAt]!)) continue;
    const subject = statementSubject(text, s.at, s.at + ws[auxAt]!.at, page);
    if (!subject) continue;

    if (cls === "do" || cls === "did") {
      // "does not support batch mode": the verb, then the rest.
      const verb = lower[restAt]!;
      const rest = statementTokens(s.text.slice(ws[restAt]!.at + ws[restAt]!.word.length)).join(" ");
      if (!rest) continue;
      const claim: PolarClaim = {
        key: [subject.subject, cls, verb, rest].join("\u0000"),
        label: `${cls === "did" ? "[did not]" : "[does not]"} ${verb} ${rest}`,
        subject: subject.subject,
        named: subject.named,
        positive,
        excerpt: s.text.trim(),
        at: s.at,
        ...scopeAt(headings, s.at),
      };
      if (!positive) doNegatives.push(claim);
      claims.push(claim);
      continue;
    }

    const rest = statementTokens(s.text.slice(ws[restAt]!.at));
    // The word that says what the subject is: right after "is"/"was", after "be"/"been"
    // ("will be", "has been"), or after an adverb there ("is currently").
    const copula = cls === "is" || cls === "was";
    const predicateAt = copula && !/ly$|^(?:now|still|also|always)$/.test(rest[0] ?? "") ? 0
      : rest[0] === "be" || rest[0] === "been" || copula ? 1
      : -1;
    // Under "can" the antonym is another possibility, not a denial: "can be disabled" says
    // nothing against "can be enabled".
    const plain = predicateAt >= 0 && cls !== "can" ? ANTONYMS[rest[predicateAt] ?? ""] : undefined;
    if (plain) {
      rest[predicateAt] = plain;
      positive = !positive;
    }
    if (rest.length === 0) continue;
    claims.push({
      key: [subject.subject, cls, rest.join(" ")].join("\u0000"),
      label: `${cls} [not] ${rest.join(" ")}`,
      subject: subject.subject,
      named: subject.named,
      positive,
      excerpt: s.text.trim(),
      at: s.at,
      ...scopeAt(headings, s.at),
    });
  }
  return { claims, doNegatives };
}

/** The base forms a verb as written may have: "supports" → support, "processes" →
 *  process, "applies" → apply, "supported" → support, "stopped" → stop. */
function baseForms(word: string): Array<{ base: string; tense: "do" | "did" }> {
  const out: Array<{ base: string; tense: "do" | "did" }> = [{ base: word, tense: "do" }];
  if (word === "has") out.push({ base: "have", tense: "do" });
  if (word === "had") out.push({ base: "have", tense: "did" });
  if (word.endsWith("ies")) out.push({ base: `${word.slice(0, -3)}y`, tense: "do" });
  if (word.endsWith("es")) out.push({ base: word.slice(0, -2), tense: "do" });
  if (word.endsWith("s")) out.push({ base: word.slice(0, -1), tense: "do" });
  if (word.endsWith("ied")) out.push({ base: `${word.slice(0, -3)}y`, tense: "did" });
  if (word.endsWith("ed")) {
    out.push({ base: word.slice(0, -2), tense: "did" }, { base: word.slice(0, -1), tense: "did" });
    if (/(.)\1ed$/.test(word)) out.push({ base: word.slice(0, -3), tense: "did" });
  }
  return out;
}

/** The negated do-statements of a wiki, ready to match plain statements against. */
export interface NegatedIndex {
  byKey: Map<string, PolarClaim>;
  /** The rest of each, after the verb: "batch mode". */
  rests: Set<string>;
  /** The last word of each rest, to pass over most sentences at once. */
  lastWords: Set<string>;
}

export function negatedIndex(negated: Iterable<PolarClaim>): NegatedIndex {
  const index: NegatedIndex = { byKey: new Map(), rests: new Set(), lastWords: new Set() };
  for (const c of negated) {
    const rest = c.key.split("\u0000")[3]!;
    index.byKey.set(c.key, c);
    index.rests.add(rest);
    index.lastWords.add(rest.slice(rest.lastIndexOf(" ") + 1));
  }
  return index;
}

/**
 * The plain statements in `text` that a negated one denies: for "Tool T does not support
 * batch mode", the sentence "Tool T supports batch mode".
 */
export function affirmedClaims(text: string, page: string, negated: NegatedIndex, list: Sentence[] = pageSentences(text)): PolarClaim[] {
  if (negated.byKey.size === 0) return [];
  const out: PolarClaim[] = [];
  let headings: Heading[] | undefined;
  for (const s of list) {
    if (s.mark === "?" || s.mark === "？" || !negated.lastWords.has(s.last)) continue;
    const ws = words(s.text);
    for (let i = 0; i < Math.min(ws.length - 1, MAX_AUX_INDEX + 1); i++) {
      const lower = ws[i]!.word.toLowerCase();
      // An auxiliary ends the subject; "has" may be the verb itself ("does not have").
      if (AUX_CLASS[lower] !== undefined && lower !== "has" && lower !== "have") break;
      const rest = statementTokens(s.text.slice(ws[i]!.at + ws[i]!.word.length)).join(" ");
      if (!negated.rests.has(rest)) continue;
      const subject = statementSubject(text, s.at, s.at + ws[i]!.at, page);
      if (!subject) continue;
      const hit = baseForms(lower)
        .map((f) => negated.byKey.get([subject.subject, f.tense, f.base, rest].join("\u0000")))
        .find((c) => c !== undefined);
      if (hit) {
        headings ??= headingsOf(text);
        out.push({ ...hit, named: subject.named, positive: true, excerpt: s.text.trim(), at: s.at, ...scopeAt(headings, s.at) });
        break;
      }
    }
  }
  return out;
}

// ── Frontmatter ──────────────────────────────────────────────────

/** Keys that say something about the page, not about the thing it describes. */
const BOOKKEEPING_KEYS = new Set([
  "title", "type", "tags", "aliases", "alias", "created", "updated", "date", "sources", "sources_sha",
  "generated", "verified", "synthesis", "unsupported", "legacyUnsupported", "reconciles",
  "reconciled_claims", "decisions", "disputes", "dispute", "derived_from", "okf_version",
  "description", "summary", "status", "id", "slug", "license", "version", "author", "authors",
  "confidence", "draft", "weight", "order", "layout", "links", "related", "parent",
]);

/** Title words that name no thing of their own: "Overview", "Getting Started". */
const GENERIC_TITLE_WORDS = new Set(["home", "index", "about", "contents", "getting", "started", "main", "misc", "todo", "welcome", "start", "here"]);

/** The identities a page describes: its title and its aliases, in claim tokens. A title
 *  made only of generic words ("Overview", "FAQ") names no one thing: two projects may each
 *  have an "Overview" page, and is left out. */
export function pageIdentities(title: string, fm: Record<string, unknown>): string[] {
  const names = [title];
  const aliases = fm.aliases ?? fm.alias;
  for (const a of Array.isArray(aliases) ? aliases : aliases === undefined ? [] : [aliases]) {
    if (typeof a === "string") names.push(a);
  }
  const out = new Set<string>();
  for (const name of names) {
    const tokens = claimTokens(name);
    if (tokens.some((t) => !ASPECT_WORDS.has(t) && !GENERIC_TITLE_WORDS.has(t))) out.add(tokens.join(" "));
  }
  return [...out];
}

/** The frontmatter values that describe the thing: scalars under keys that are not
 *  bookkeeping, as compared and as written. */
export function frontmatterValues(fm: Record<string, unknown>): Map<string, { compare: string; shown: string }> {
  const out = new Map<string, { compare: string; shown: string }>();
  for (const [key, value] of Object.entries(fm)) {
    if (BOOKKEEPING_KEYS.has(key) || /^(x[-_]|okf)/i.test(key)) continue;
    let shown: string;
    if (value instanceof Date) shown = Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);
    else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") shown = String(value);
    else continue;
    const compare = shown.trim().replace(/\s+/g, " ").toLowerCase();
    if (compare) out.set(key, { compare, shown: shown.trim() });
  }
  return out;
}

// ── Dates ────────────────────────────────────────────────────────

/** "published in 2021", "released March 2021", "born 2021-03-15". */
const DATE_CLAIM = /(?:published|released|founded|created|introduced|launched|announced|born|died)\s+(?:in\s+|on\s+)?(?:(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+)?(\d{4}(?:-\d{2}-\d{2})?)/gi;

export interface DateClaim {
  /** The verb phrase with the date as YEAR: "introduced in YEAR". */
  label: string;
  /** What the date is of, in claim tokens. */
  subject: string;
  /** The matched phrase: "introduced in 2019". */
  excerpt: string;
  /** Where the phrase starts in the text. */
  at: number;
  /** The year. */
  value: number;
  /** The date as written: "2019", "2021-03-15". */
  rawValue: string;
}

/** The date claims of `content` (claimProseOf applied). A sentence that names nothing before
 *  the verb ("It was released in 2015") is about what the sentence before is about, else
 *  about `subject`. */
export function dateClaims(content: string, subject: string): DateClaim[] {
  const dates: DateClaim[] = [];
  for (const m of content.matchAll(DATE_CLAIM)) {
    const idx = m.index ?? 0;
    // "Was Kestrel launched in 2017?" asks; it does not say.
    const end = sentenceEnd(content, idx + m[0]!.length);
    if (content[end] === "?" || content[end] === "？") continue;
    const found = dateClaimSubject(content, idx);
    let dateSubject: string;
    if (found !== null && "subject" in found) {
      dateSubject = found.subject;
    } else {
      // "It was released", "Released in": what the sentence before is about, else the page.
      const referent = resolveReferent(content, sentenceStart(content, idx), subject);
      dateSubject = found?.rest ? `${referent} ${found.rest}` : referent;
    }
    const label = m[0]!.replace(/\d{4}(?:-\d{2}-\d{2})?/, "YEAR").toLowerCase().trim();
    dates.push({ label, subject: dateSubject, excerpt: m[0]!, at: idx, value: parseFloat(m[1]!.slice(0, 4)), rawValue: m[1]! });
  }
  return dates;
}

// ── One text ─────────────────────────────────────────────────────

/** The statements the rules read out of one text, a page body or a source file. */
export interface TextClaims {
  /** The text with code blanked out (claimProseOf). */
  content: string;
  sentences: Sentence[];
  dates: DateClaim[];
  numbers: NumberClaim[];
  versions: VersionClaim[];
  polar: { claims: PolarClaim[]; doNegatives: PolarClaim[] };
}

/** Read the statements of `text`; `subject` is what it is about when a sentence does not
 *  say (the page's subject, for a page and for the sources it cites). */
export function textClaims(text: string, subject: string, units: UnitTable): TextClaims {
  const content = claimProseOf(text);
  const sentences = pageSentences(content);
  return {
    content,
    sentences,
    dates: dateClaims(content, subject),
    numbers: numberClaims(content, units),
    versions: versionClaims(content, subject, sentences),
    polar: polarClaims(content, subject, sentences),
  };
}

// ── One page ─────────────────────────────────────────────────────

/** Everything the detector reads out of one page. */
export interface PageClaims extends TextClaims {
  /** What the page is about, from its title (pageSubject). */
  subject: string;
  /** "<type>\u0000<title or alias>" for each identity of a typed page. */
  identities: string[];
}
