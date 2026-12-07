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

/** `index.md` and `log.md` are reserved at every level of an OKF bundle (§3.1). */
export function isOkfReservedFile(pagePath: string): boolean {
  const name = pagePath.replace(/\\/g, "/").split("/").pop();
  return name === "index.md" || name === "log.md";
}

/**
 * agent-wiki's own frontmatter keys and the extension keys an OKF export writes them as
 * (§4.1: producers put their own keys under `x-`).
 */
export const AGENT_WIKI_EXTENSION_KEYS: Readonly<Record<string, string>> = {
  created: "x-agent-wiki-created",
  synthesis: "x-agent-wiki-synthesis",
  unsupported: "x-agent-wiki-unsupported",
  legacyUnsupported: "x-agent-wiki-legacy-unsupported",
  reconciles: "x-agent-wiki-reconciles",
  reconciled_claims: "x-agent-wiki-reconciled-claims",
  decisions: "x-agent-wiki-decisions",
  disputes: "x-agent-wiki-disputes",
  dispute: "x-agent-wiki-dispute",
};

/**
 * Frontmatter as agent-wiki reads it: where a page carries an `x-agent-wiki-*` key and
 * not the native one, the native key is filled in. A page that went out through an OKF
 * export and came back through an import then means what it meant before: a
 * reconciliation page still settles its contradiction, a synthesis page is still one.
 * `pagePath` is the page the frontmatter belongs to: a marked `sources` entry may name
 * its page relative to that one (§6.2).
 * Returns the same object when there is nothing to fill in; the file is never rewritten.
 */
export function withNativeKeys(fm: Record<string, unknown>, pagePath = ""): Record<string, unknown> {
  let out = fm;
  const set = (key: string, value: unknown) => {
    if (out === fm) out = { ...fm };
    out[key] = value;
  };
  for (const [native, extension] of Object.entries(AGENT_WIKI_EXTENSION_KEYS)) {
    if (fm[native] === undefined && fm[extension] !== undefined) set(native, fm[extension]);
  }
  if (fm.derived_from === undefined) {
    const derived = asList(fm.sources)
      .filter((e): e is Record<string, unknown> => !!e && typeof e === "object" && !Array.isArray(e))
      .filter((e) => e["x-agent-wiki-relation"] === "derived_from" && typeof e.resource === "string")
      .map((e) => resolveBundlePath(e.resource as string, pagePath) ?? (e.resource as string).replace(/^\/+/, ""));
    if (derived.length > 0) set("derived_from", derived);
  }
  return out;
}

/**
 * For a page that agent-wiki writes: move every `x-agent-wiki-*` key to its native name,
 * in place. A written page is in native form, so a flag that the write path clears (an
 * imported page that gets sources stops being `legacyUnsupported`) does not come back
 * through the extension key on the next read. A native key that is present wins.
 */
export function moveToNativeKeys(fm: Record<string, unknown>): void {
  for (const [native, extension] of Object.entries(AGENT_WIKI_EXTENSION_KEYS)) {
    if (fm[extension] === undefined) continue;
    if (fm[native] === undefined) fm[native] = fm[extension];
    delete fm[extension];
  }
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

const WIKILINK_RE = /\[\[([^\]]+)\]\]/g;
// Link text: anything but brackets, an escaped character, or one nested [pair].
const LINK_TEXT = String.raw`(?:[^\[\]\\]|\\.|\[(?:[^\[\]\\]|\\.)*\])*`;
// The start of an inline link, up to and including the "(": ![text]( or [text](
const INLINE_START_RE = new RegExp(String.raw`(!?)\[${LINK_TEXT}\]\(`, "g");
// [label]: target  — a reference definition on its own line; the target may be <in angle brackets>.
const REF_DEF_RE = /^ {0,3}\[([^\]]+)\]:\s*(?:<([^<>]*)>|(\S+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/;
// [text][label] or [label][]
const REF_FULL_RE = new RegExp(String.raw`(!?)\[(${LINK_TEXT})\]\[([^\]]*)\]`, "g");
// [label] alone: not the second half of [text][label], not followed by ( [ or :
const REF_SHORTCUT_RE = /(!?)(?<!\])\[((?:[^\]\\]|\\.)+)\](?![[(:])/g;
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const INDENTED_RE = /^(?: {4}|\t)/;
// A fence may sit inside a blockquote or a list item, so the markers of those containers
// are stripped first. Indentation is not limited past that: a line of an indented code
// block is read as one before a fence is looked for.
const CONTAINER_PREFIX_RE = /^(?:\s*>)*\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)?(?:\s*>)*\s*/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
// A code span: a run of backticks, content, the same run again. It may cross a line
// break but not a blank line, which ends the paragraph.
export const CODE_SPAN_RE = /(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?[^`])\1(?!`)/g;
// Backslash escapes: a backslash before ASCII punctuation stands for that character.
const BACKSLASH_ESCAPE_RE = /\\([!-/:-@[-`{-~])/g;

/** Replace every character except newlines with a space: the text keeps its line count. */
function blankOut(text: string, fill = " "): string {
  return text.replace(/[^\n]/g, fill);
}

/** The body with code blocks blanked out, fenced and indented, as `withoutCode` reads them;
 *  code spans are left. Every line keeps its length. */
export function withoutCodeBlocks(body: string, fill = " "): string {
  const lines = body.split("\n");
  let fence: { char: string; length: number } | null = null;
  let inCode = false;
  let inList = false;
  let afterBlank = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const inner = line.replace(CONTAINER_PREFIX_RE, "");
    if (fence) {
      const close = inner.match(/^(`+|~+)\s*$/);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null;
      lines[i] = blankOut(line, fill);
      afterBlank = false;
      continue;
    }
    if (line.trim() === "") {
      afterBlank = true;
      continue;
    }
    const indented = INDENTED_RE.test(line);
    // A line of an indented code block is code whatever it holds: it opens no fence.
    if (indented && (inCode || (afterBlank && !inList))) {
      inCode = true;
      lines[i] = blankOut(line, fill);
      afterBlank = false;
      continue;
    }
    const open = inner.match(FENCE_OPEN_RE);
    // An info string after a backtick fence may not contain a backtick (that is a code span).
    if (open && (open[1]![0] === "~" || !open[2]!.includes("`"))) {
      fence = { char: open[1]![0]!, length: open[1]!.length };
      lines[i] = blankOut(line, fill);
      inCode = false;
      afterBlank = false;
      continue;
    }
    if (!indented) {
      inCode = false;
      if (LIST_ITEM_RE.test(line)) inList = true;
      else if (afterBlank) inList = false;
    }
    afterBlank = false;
  }
  return lines.join("\n");
}

/**
 * The body with code blanked out, line for line.
 *   - Fenced blocks: opened by three or more backticks or tildes, closed by a run of the
 *     same character at least as long. A longer outer fence can therefore hold shorter
 *     fences as text, and a fence that is never closed runs to the end. Fences inside a
 *     blockquote or a list item are recognised.
 *   - Code spans with any number of backticks, also across a line break.
 *   - Indented blocks: a run of lines indented four spaces (or a tab) that starts after a
 *     blank line outside a list. Indented lines inside a paragraph or a list item are
 *     continuation text and are kept.
 */
function withoutCode(body: string, fill = " "): string {
  // Blocks are blank by now, so the backticks that remain delimit code spans.
  return withoutCodeBlocks(body, fill).replace(CODE_SPAN_RE, (m) => blankOut(m, fill));
}

/**
 * Replace every `[[wikilink]]` outside code. `replace` gets the target and the alias (the
 * part after `|`, if any) and returns the text to put in its place. Wikilinks inside
 * fenced blocks, indented blocks and code spans are examples, and are left alone.
 */
export function replaceWikilinks(
  body: string,
  replace: (target: string, alias: string | undefined) => string,
): string {
  const masked = withoutCode(body); // same length as body, code blanked out
  let out = "";
  let last = 0;
  for (const m of masked.matchAll(WIKILINK_RE)) {
    const inner = body.slice(m.index + 2, m.index + m[0].length - 2);
    // In a table cell the separator is written `\|`.
    const bar = inner.search(/\\?\|/);
    const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
    const alias = bar === -1 ? undefined : inner.slice(bar).replace(/^\\?\|/, "").trim();
    if (target === "") continue;
    out += body.slice(last, m.index) + replace(target, alias === "" ? undefined : alias);
    last = m.index + m[0].length;
  }
  return out + body.slice(last);
}

/**
 * Read a link destination and the rest of an inline link, starting just after its "(".
 * Two forms: `<anything but angle brackets>`, or a run without whitespace in which
 * parentheses are balanced. An optional quoted title may follow. Returns the destination
 * and the index just past the closing ")", or null when this is not a link after all.
 */
function readDestination(line: string, start: number): { target: string; end: number } | null {
  let i = start;
  while (line[i] === " " || line[i] === "\t") i++;
  let target: string;
  if (line[i] === "<") {
    const close = line.indexOf(">", i + 1);
    if (close === -1) return null;
    target = line.slice(i + 1, close);
    if (target.includes("<")) return null;
    i = close + 1;
  } else {
    const from = i;
    let depth = 0;
    for (; i < line.length; i++) {
      const c = line[i]!;
      if (c === "\\" && i + 1 < line.length) { i++; continue; }
      if (c === " " || c === "\t") break;
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth === 0) break;
        depth--;
      }
    }
    if (depth !== 0) return null;
    target = line.slice(from, i);
  }
  while (line[i] === " " || line[i] === "\t") i++;
  const quote = line[i];
  if (quote === '"' || quote === "'" || quote === "(") {
    const close = line.indexOf(quote === "(" ? ")" : quote, i + 1);
    if (close === -1) return null;
    i = close + 1;
    while (line[i] === " " || line[i] === "\t") i++;
  }
  if (line[i] !== ")") return null;
  return { target, end: i + 1 };
}

export interface LinkOccurrence {
  /**
   * A `[[wikilink]]` target as written (alias dropped), or, for a Markdown link, the
   * target resolved to a path from the wiki root, written with a leading `/` and without
   * `.md`. The leading slash marks an exact path: a wikilink may be found by basename, a
   * Markdown link names one file and nothing else.
   */
  link: string;
  /** 0-based line of the body the link is on. */
  line: number;
}

/** True for a link that came from a Markdown link and must resolve by exact path. */
export function isExactLink(link: string): boolean {
  return link.startsWith("/");
}

/**
 * Every link in a body, in order of appearance: `[[wikilinks]]` (agent-wiki's own
 * syntax) and standard Markdown links to `.md` files inside the wiki (§6.1), inline,
 * reference-style and shortcut. Wikilinks are taken from the whole body, as before;
 * Markdown links inside code are skipped.
 */
export function scanLinks(body: string, pagePath: string): LinkOccurrence[] {
  const out: LinkOccurrence[] = [];
  const original = body.split("\n");
  for (let i = 0; i < original.length; i++) {
    for (const m of original[i]!.matchAll(WIKILINK_RE)) {
      const link = m[1]!.split("|")[0]!.trim();
      if (link !== "") out.push({ link, line: i });
    }
  }

  const prose = withoutCode(body).replace(WIKILINK_RE, blankOut).split("\n");
  const definitions = new Map<string, string>();
  for (let i = 0; i < prose.length; i++) {
    const def = prose[i]!.match(REF_DEF_RE);
    if (def) {
      definitions.set(def[1]!.trim().toLowerCase(), def[2] ?? def[3]!);
      prose[i] = blankOut(prose[i]!);
    }
  }
  const markdown: LinkOccurrence[] = [];
  const addTarget = (target: string, line: number, column: number) => {
    const resolved = resolveBundlePath(target.replace(BACKSLASH_ESCAPE_RE, "$1"), pagePath);
    if (resolved && resolved.toLowerCase().endsWith(".md")) {
      markdown.push({ link: "/" + resolved.slice(0, -3), line: line + column / 1e6 });
    }
  };
  for (let i = 0; i < prose.length; i++) {
    let line = prose[i]!;
    // Inline links, blanked out as they are read so the reference passes do not see them.
    INLINE_START_RE.lastIndex = 0;
    for (let m = INLINE_START_RE.exec(line); m !== null; m = INLINE_START_RE.exec(line)) {
      const dest = readDestination(line, m.index + m[0].length);
      if (!dest) continue;
      if (m[1] !== "!") addTarget(dest.target, i, m.index);
      line = line.slice(0, m.index) + " ".repeat(dest.end - m.index) + line.slice(dest.end);
      INLINE_START_RE.lastIndex = dest.end;
    }
    if (definitions.size === 0) continue;
    for (const m of line.matchAll(REF_FULL_RE)) {
      if (m[1] === "!") continue;
      const label = (m[3]!.trim() === "" ? m[2]! : m[3]!).trim().toLowerCase();
      const target = definitions.get(label);
      if (target) addTarget(target, i, m.index);
    }
    line = line.replace(REF_FULL_RE, blankOut);
    for (const m of line.matchAll(REF_SHORTCUT_RE)) {
      if (m[1] === "!") continue;
      const target = definitions.get(m[2]!.trim().toLowerCase());
      if (target) addTarget(target, i, m.index);
    }
  }
  // Within a line the three kinds were collected in passes; put them back in reading order.
  markdown.sort((a, b) => a.line - b.line);
  for (const m of markdown) out.push({ link: m.link, line: Math.floor(m.line) });
  return out.sort((a, b) => a.line - b.line);
}

/**
 * The pages a body links to, each once, in order of first appearance. See `scanLinks`
 * for the two forms a link takes.
 */
export function extractLinks(body: string, pagePath: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { link } of scanLinks(body, pagePath)) {
    if (seen.has(link)) continue;
    seen.add(link);
    out.push(link);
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

/** The tiers from lowest to highest (§5.3). */
export const OKF_TRUST_TIERS: readonly OkfTrustTier[] = ["unverified", "machine-confirmed", "human-reviewed"];

/** An actor (§7): `<producer>/<version>` for agents and tools, `<scheme>:<id>` otherwise. */
const ACTOR_RE = /^(?:[^\s/:]+\/\S+|[A-Za-z][A-Za-z0-9+.-]*:\S+)$/;

export function isOkfActor(value: unknown): value is string {
  return typeof value === "string" && ACTOR_RE.test(value);
}

/** `verified` as a list of events; one bare `{ by, at }` mapping is a list of one (§5.2). */
export function readVerified(value: unknown): unknown[] {
  return asList(value);
}

/**
 * True when two page bodies say the same thing: they differ at most in whitespace and in
 * `[[wikilink]]` markup around the same words. §5.2: a trivial edit (format, whitespace,
 * link repair) does not change `generated.at`; agent-wiki's auto-linking is such an edit.
 * Everything else counts as a change, on purpose: a wrongly kept review is worse than a
 * review that has to be given again.
 */
export function sameContent(a: string, b: string): boolean {
  return contentKey(a) === contentKey(b);
}

/**
 * A body reduced to what it says. Prose: links flattened to their text, runs of whitespace
 * to one space. Code is kept character for character, because there whitespace and line
 * breaks carry meaning (an indented Python line that moves out of its block is a change).
 */
const SPAN_LITERALS: Record<string, string> = {
  " ": "\u0001", "\t": "\u0002", "[": "\u0003", "]": "\u0004", "(": "\u0005", ")": "\u0006", "!": "\u0007",
};

function contentKey(body: string): string {
  const CODE = "\u0000";
  const text = replaceWikilinks(body.replace(/\r\n/g, "\n"), (target, alias) => alias ?? target);
  const masked = withoutCode(text, CODE).split("\n");
  const lines = text.split("\n");
  const out: string[] = [];
  let prose = "";
  const flushProse = () => {
    // Wikilinks were flattened above: agent-wiki's auto-linking inserts them, and that is
    // a trivial edit. Markdown links are compared as written, text and destination: where
    // a link points is part of what the page says, and guessing which destinations are
    // "only a repair" would let a changed citation pass as unchanged.
    const flat = prose.replace(/\s+/g, " ").trim();
    if (flat !== "") out.push(flat);
    prose = "";
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const mask = masked[i] ?? "";
    if (mask !== "" && !/[^\u0000]/.test(mask)) {
      // a whole line of code (fenced or indented block): exact, with its line break
      flushProse();
      out.push(`${CODE}${line}`);
      continue;
    }
    // An empty line between two lines of code belongs to the code block.
    if (line === "" && out.length > 0 && prose === "" && out[out.length - 1]!.startsWith(CODE)) {
      let next = i + 1;
      while (next < lines.length && lines[next] === "") next++;
      const nextMask = masked[next] ?? "";
      if (next < lines.length && nextMask !== "" && !/[^\u0000]/.test(nextMask)) {
        out.push(CODE);
        continue;
      }
    }
    // prose, possibly with code spans: the spans exact, the rest as prose
    let piece = "";
    for (let k = 0; k < line.length; k++) {
      if (mask[k] === CODE) {
        if (piece !== "" && !piece.endsWith(CODE) && mask[k - 1] !== CODE) piece += CODE;
        // What is inside a span is literal: its whitespace must survive the collapsing
        // of prose whitespace, and its brackets must not be read as a link to flatten.
        piece += SPAN_LITERALS[line[k]!] ?? line[k];
        if (mask[k + 1] !== CODE) piece += CODE;
      } else {
        piece += line[k];
      }
    }
    prose += `${piece}\n`;
  }
  flushProse();
  return out.join("\n");
}

export interface OkfTrust {
  tier: OkfTrustTier;
  /**
   * True when the tier would be higher but for §5.3: the page has a review that was made
   * before its content last changed, and that review no longer counts.
   */
  lapsed: boolean;
  /** The highest tier the reviews on file would give if they were all current. */
  before_change?: OkfTrustTier;
}

/**
 * The trust tier with what §5.3 lets a consumer show next to it: "verified before the
 * last change". Undefined when the page makes no trust statement at all.
 */
export function okfTrust(fm: Record<string, unknown>): OkfTrust | undefined {
  const tier = okfTrustTier(fm);
  if (tier === undefined) return undefined;
  const { generated: _ignored, ...withoutGenerated } = fm;
  const ever = okfTrustTier(withoutGenerated) ?? "unverified";
  const lapsed = OKF_TRUST_TIERS.indexOf(ever) > OKF_TRUST_TIERS.indexOf(tier);
  return lapsed ? { tier, lapsed, before_change: ever } : { tier, lapsed };
}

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
