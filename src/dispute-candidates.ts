/**
 * `wiki_admin action:dispute-candidates` (plan A5): pairs of passages from related pages
 * that are likely to be about the same thing, for an agent to judge.
 *
 * The server does not judge. It ranks passage pairs by how much they overlap: the cosine
 * of their term vectors, each term weighted by how rare it is among all passages (the
 * search tokenizer, so a page reads the same here as in search). Pages are related as for
 * the contradiction detector (a shared tag or a link), or by a shared name (title or
 * alias). Left out: pairs the detector or a recorded dispute already covers, pairs that
 * are settled, and pairs judged "no conflict".
 *
 * A verdict of "no conflict" is kept in the workspace with a hash of both passages. The
 * pair is not proposed again until one of the two passages changes; then its hash is
 * different, and it is a new pair. "These disagree" is recorded with `action:dispute`.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isOkfActor } from "./okf-compat.js";
import { pageIdentities, proseOf } from "./claims.js";
import { tokenize } from "./search.js";
import {
  isDisputePage,
  isReconciliationPage,
  isSystemPage,
  normalizePassage,
  pagesRelated,
  disputeSides,
  type Contradiction,
  type Wiki,
  type WikiPage,
} from "./wiki.js";

/** Where "no conflict" verdicts are kept, in the workspace next to the contradiction index. */
export const CANDIDATE_VERDICTS_FILE = ".dispute-verdicts.json";

/** Candidates scoring below this overlap are not proposed. Set on the labelled set: at
 *  0.25 one more true pair is proposed than at 0.3, for a fifth more candidates; lower
 *  adds candidates and no true pair. */
export const MIN_CANDIDATE_SCORE = 0.25;
/** A passage that the search by rare words pairs with fewer passages than this is also
 *  searched by its FALLBACK_TERMS least common words, reading FALLBACK_READ passages of each. */
const FALLBACK_BELOW = 3;
const FALLBACK_TERMS = 3;
const FALLBACK_READ = 200;
/** Passages with fewer words than this say too little to disagree with anything. */
const MIN_PASSAGE_TOKENS = 4;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_MAX_CHARS = 1000;

const fail = (message: string): never => {
  throw new Error(`wiki_admin dispute-candidates: ${message}`);
};

export interface Passage {
  page: string;
  /** The passage as the page has it (a list item without its marker), so that an excerpt
   *  copied from it is found in the page. */
  text: string;
  section?: string;
  hash: string;
}

/** The passages of a page: its paragraphs and list items, without headings, tables and
 *  code. Each carries the heading it is under. */
export function pagePassages(page: string, content: string): Passage[] {
  const prose = proseOf(content); // code blanked out, offsets kept
  const out: Passage[] = [];
  let section: string | undefined;
  let start = -1;
  let end = -1;
  const flush = () => {
    if (start < 0) return;
    const text = content.slice(start, end).replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
    start = -1;
    if (tokenize(text).length < MIN_PASSAGE_TOKENS) return;
    out.push({ page, text, ...(section ? { section } : {}), hash: passageHash(text) });
  };
  let at = 0;
  for (const line of prose.split("\n")) {
    const lineStart = at;
    at += line.length + 1;
    const trimmed = line.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(trimmed);
    if (trimmed === "" || heading || trimmed.startsWith("|")) {
      flush();
      if (heading) section = heading[1]!.replace(/#+\s*$/, "").trim();
      continue;
    }
    if (/^(?:[-*+]|\d+[.)])\s+/.test(trimmed)) flush(); // each list item is a passage
    if (start < 0) start = lineStart;
    end = lineStart + line.length;
  }
  flush();
  return out;
}

function passageHash(text: string): string {
  return createHash("sha256").update(normalizePassage(text)).digest("hex").slice(0, 16);
}

/** The id of a pair: a hash of both pages and both passages, in a fixed order. */
export function candidateId(a: Passage, b: Passage): string {
  const [x, y] = [a, b].sort((p, q) => (p.page === q.page ? p.hash.localeCompare(q.hash) : p.page.localeCompare(q.page)));
  return createHash("sha256").update(`${x!.page}\u0000${x!.hash}\u0000${y!.page}\u0000${y!.hash}`).digest("hex").slice(0, 16);
}

export interface Candidate {
  id: string;
  score: number;
  page_a: string;
  page_b: string;
  passage_a: string;
  passage_b: string;
  section_a?: string;
  section_b?: string;
  /** The words both passages use that weigh most, rarest first. */
  shared: string[];
  /** Why the two pages are compared at all. */
  related_by: string;
  truncated?: true;
}

interface Verdict {
  pages: [string, string];
  passages: [string, string];
  by: string;
  at: string;
  note?: string;
}

interface VerdictFile {
  version: 1;
  no_conflict: Record<string, Verdict>;
}

function readVerdicts(wiki: Wiki): VerdictFile {
  const file = join(wiki.config.workspace, CANDIDATE_VERDICTS_FILE);
  if (!existsSync(file)) return { version: 1, no_conflict: {} };
  try {
    const data = JSON.parse(readFileSync(file, "utf-8")) as Partial<VerdictFile>;
    return { version: 1, no_conflict: data.no_conflict && typeof data.no_conflict === "object" ? data.no_conflict : {} };
  } catch {
    return { version: 1, no_conflict: {} };
  }
}

/** Writes the verdicts, dropping those whose pages or passages are gone: they can never
 *  match again, so the file does not grow with every edit. */
function writeVerdicts(wiki: Wiki, verdicts: VerdictFile, passages: Map<string, Passage[]>): void {
  const kept: Record<string, Verdict> = {};
  for (const [id, v] of Object.entries(verdicts.no_conflict)) {
    const alive = v.pages.every((p, i) => passages.get(p)?.some((x) => x.hash === v.passages[i]));
    if (alive) kept[id] = v;
  }
  writeFileSync(join(wiki.config.workspace, CANDIDATE_VERDICTS_FILE), JSON.stringify({ version: 1, no_conflict: kept }, null, 1));
}

/** Pages whose passages can disagree with another page's: not generated pages, and not
 *  reconciliation or dispute pages, which quote both sides. */
function statingPages(pages: Map<string, WikiPage>): Map<string, WikiPage> {
  const out = new Map<string, WikiPage>();
  for (const [path, page] of pages) {
    if (isSystemPage(path) || isReconciliationPage(page) || isDisputePage(page)) continue;
    out.set(path, page);
  }
  return out;
}

/** A page's passages with their word counts, kept while the page is unchanged: the page
 *  cache hands out the same object until the file changes. */
const passageCache = new WeakMap<WikiPage, { path: string; passages: Passage[]; terms: Array<Map<string, number>>; normalized: string[] }>();

function passagesOf(path: string, page: WikiPage): { passages: Passage[]; terms: Array<Map<string, number>>; normalized: string[] } {
  let entry = passageCache.get(page);
  if (!entry || entry.path !== path) {
    const passages = pagePassages(path, page.content);
    const terms = passages.map((p) => {
      const tf = new Map<string, number>();
      for (const t of tokenize(p.text)) tf.set(t, (tf.get(t) ?? 0) + 1);
      return tf;
    });
    entry = { path, passages, terms, normalized: passages.map((p) => normalizePassage(p.text)) };
    passageCache.set(page, entry);
  }
  return entry;
}

type Covered = Pick<Contradiction, "pageA" | "pageB" | "excerptA" | "excerptB">;
const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/** Contradictions found or recorded, settled or not, and disputes withdrawn, by page pair:
 *  a passage pair that holds the two excerpts of one of them has been looked at already. */
function coveredExcerpts(wiki: Wiki, all: Map<string, WikiPage>, focus: string | undefined): Map<string, Covered[]> {
  const state = wiki.contradictionState(all, focus !== undefined ? { around: focus } : undefined);
  const out = new Map<string, Covered[]>();
  const add = (c: Covered) => {
    const key = pairKey(c.pageA, c.pageB);
    const list = out.get(key);
    if (list) list.push(c);
    else out.set(key, [c]);
  };
  for (const c of [...state.active, ...state.reconciled]) add(c);
  for (const page of all.values()) {
    const meta = (page.frontmatter.dispute ?? {}) as Record<string, unknown>;
    if (!isDisputePage(page) || !meta.withdrawn) continue;
    const sides = disputeSides(page);
    if (sides) add({ pageA: sides[0]!.page, excerptA: sides[0]!.excerpt, pageB: sides[1]!.page, excerptB: sides[1]!.excerpt });
  }
  return out;
}

function covers(c: Covered, a: Passage, aText: string, b: Passage, bText: string): boolean {
  const holds = (text: string, excerpt: string) => text.includes(normalizePassage(excerpt));
  if (c.pageA === a.page) return holds(aText, c.excerptA) && holds(bText, c.excerptB);
  return holds(bText, c.excerptA) && holds(aText, c.excerptB);
}

function relatedBy(a: string, pA: WikiPage, b: string, pB: WikiPage, ids: Map<string, string[]>): string | null {
  const tag = pA.tags.find((t) => pB.tags.includes(t));
  if (tag !== undefined) return `both tagged ${tag}`;
  if (pagesRelated(a, { tags: [], links: pA.links }, b, { tags: [], links: pB.links })) return "one links to the other";
  const shared = ids.get(a)!.find((n) => ids.get(b)!.includes(n));
  return shared !== undefined ? `both are about "${shared}"` : null;
}

interface Vector {
  weights: Map<string, number>;
  norm: number;
}

/** Every candidate, best first. `focus` limits them to pairs with that page.
 *  `keepCovered` keeps the pairs the detector reports, to measure the ranking on its own. */
export function findCandidates(wiki: Wiki, opts: { focus?: string; keepCovered?: boolean } = {}): { all: Array<Candidate & { _a: Passage; _b: Passage }>; judged: number; passages: Map<string, Passage[]> } {
  const allPages = wiki.buildPageCache();
  const pages = statingPages(allPages);
  const passages = new Map<string, Passage[]>();
  const flat: Passage[] = [];
  const terms: Array<Map<string, number>> = [];
  const normalized: string[] = [];
  for (const [path, page] of pages) {
    const entry = passagesOf(path, page);
    passages.set(path, entry.passages);
    flat.push(...entry.passages);
    terms.push(...entry.terms);
    normalized.push(...entry.normalized);
  }
  const n = flat.length;

  // Term weights: rarer among passages weighs more.
  const df = new Map<string, number>();
  for (const tf of terms) for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string) => Math.log(1 + n / df.get(t)!);
  const vectors: Vector[] = terms.map((tf) => {
    const weights = new Map<string, number>();
    let sq = 0;
    for (const [t, c] of tf) {
      const w = (1 + Math.log(c)) * idf(t);
      weights.set(t, w);
      sq += w * w;
    }
    return { weights, norm: Math.sqrt(sq) };
  });

  // Pairs are found through the words they share, leaving out words so common that
  // sharing them says nothing (and would make the search quadratic).
  const commonAt = Math.max(25, Math.ceil(n * 0.02));
  const postings = new Map<string, number[]>();
  const commonPostings = new Map<string, number[]>();
  flat.forEach((_, i) => {
    for (const t of terms[i]!.keys()) {
      const into = df.get(t)! > commonAt ? commonPostings : postings;
      const list = into.get(t);
      if (list) list.push(i);
      else into.set(t, [i]);
    }
  });
  const seen = new Set<number>();
  const pairs: Array<[number, number]> = [];
  const partners = new Array<number>(n).fill(0);
  const pairWith = (i: number, j: number): void => {
    if (j === i || flat[j]!.page === flat[i]!.page) return;
    const key = Math.min(i, j) * n + Math.max(i, j);
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push([i, j]);
    partners[i]!++;
    partners[j]!++;
  };
  const searched = (i: number) => opts.focus === undefined || flat[i]!.page === opts.focus;
  for (let i = 0; i < n; i++) {
    if (!searched(i)) continue;
    for (const t of terms[i]!.keys()) {
      for (const j of postings.get(t) ?? []) {
        if (opts.focus === undefined && j < i) continue;
        pairWith(i, j);
      }
    }
  }
  // A passage of a topic with many similar passages shares only common words with them, so
  // the search above finds it few partners or none. It is paired through its least common
  // words as well, reading the passages nearest it in each word's list (all of them when one
  // page's pairs are asked for), so that the search stays bounded. Partners counted before
  // this search decide: pairs it makes do not stop the passages after from searching.
  const byRareWords = partners.slice();
  for (let i = 0; i < n; i++) {
    if (!searched(i) || byRareWords[i]! >= FALLBACK_BELOW) continue;
    const common = [...terms[i]!.keys()].filter((t) => commonPostings.has(t)).sort((x, y) => df.get(x)! - df.get(y)!);
    for (const t of common.slice(0, FALLBACK_TERMS)) {
      const list = commonPostings.get(t)!;
      let from = 0;
      let to = list.length;
      if (opts.focus === undefined && list.length > FALLBACK_READ) {
        // The list is in passage order, so i's place in it is found by halving.
        let lo = 0;
        let hi = list.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (list[mid]! < i) lo = mid + 1;
          else hi = mid;
        }
        const at = lo;
        from = Math.max(0, Math.min(at - FALLBACK_READ / 2, list.length - FALLBACK_READ));
        to = from + FALLBACK_READ;
      }
      for (let k = from; k < to; k++) pairWith(i, list[k]!);
    }
  }

  const ids = new Map<string, string[]>();
  for (const [path, page] of pages) ids.set(path, pageIdentities(page.title, page.frontmatter));
  let covered: Map<string, Covered[]> | undefined; // read only when a pair needs it
  const verdicts = readVerdicts(wiki).no_conflict;
  let judged = 0;
  const all: Array<Candidate & { _a: Passage; _b: Passage }> = [];
  for (const [i, j] of pairs) {
    const [a, b] = [flat[i]!, flat[j]!];
    const [va, vb] = [vectors[i]!, vectors[j]!];
    let dot = 0;
    const shared: Array<[string, number]> = [];
    const [small, large] = va.weights.size <= vb.weights.size ? [va, vb] : [vb, va];
    for (const [t, w] of small.weights) {
      const other = large.weights.get(t);
      if (other === undefined) continue;
      dot += w * other;
      shared.push([t, idf(t)]);
    }
    const score = dot / (va.norm * vb.norm);
    if (score < MIN_CANDIDATE_SCORE || normalized[i] === normalized[j]) continue;
    const why = relatedBy(a.page, pages.get(a.page)!, b.page, pages.get(b.page)!, ids);
    if (why === null) continue;
    covered ??= opts.keepCovered ? new Map() : coveredExcerpts(wiki, allPages, opts.focus);
    if (covered.get(pairKey(a.page, b.page))?.some((c) => covers(c, a, normalized[i]!, b, normalized[j]!))) continue;
    const id = candidateId(a, b);
    if (verdicts[id]) {
      judged++;
      continue;
    }
    const [first, second] = opts.focus !== undefined && b.page === opts.focus ? [b, a] : [a, b];
    all.push({
      id,
      score: Math.round(score * 1000) / 1000,
      page_a: first.page,
      page_b: second.page,
      passage_a: first.text,
      passage_b: second.text,
      ...(first.section ? { section_a: first.section } : {}),
      ...(second.section ? { section_b: second.section } : {}),
      shared: shared.sort((x, y) => y[1] - x[1]).slice(0, 8).map(([t]) => t),
      related_by: why,
      _a: first,
      _b: second,
    });
  }
  all.sort((x, y) => y.score - x.score || x.id.localeCompare(y.id));
  return { all, judged, passages };
}

function cut(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const head = text.slice(0, max);
  const stop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("\n"));
  return { text: `${(stop > max / 2 ? head.slice(0, stop + 1) : head).trimEnd()} …`, cut: true };
}

function numberArg(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number {
  const v = args[name];
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v)) fail(`"${name}" must be a number, from ${min} to ${max}`);
  return Math.min(max, Math.max(min, Math.floor(v as number)));
}

const HOW =
  "Read each pair. If the two passages disagree, record it: wiki_admin action dispute with page_a, page_b, excerpt_a and excerpt_b " +
  "(the sentences that disagree, copied word for word) and by. If they do not, say so: wiki_admin action dispute-candidates with " +
  "no_conflict: [the ids] and by; those pairs are not proposed again until one of their passages changes.";

/** List candidates, after recording any "no conflict" verdicts the call carries. */
export function disputeCandidates(wiki: Wiki, args: Record<string, unknown>): Record<string, unknown> {
  const limit = numberArg(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);
  const maxChars = numberArg(args, "max_chars", DEFAULT_MAX_CHARS, 200, 4000);
  let focus: string | undefined;
  if (args.page !== undefined) {
    const page = typeof args.page === "string" ? wiki.read(args.page) : null;
    if (!page) fail(`no such page "${String(args.page)}". Give the path relative to wiki/, as wiki_search or the worklist shows it.`);
    focus = page!.path.replace(/\\/g, "/");
  }

  let recorded = 0;
  if (args.no_conflict !== undefined) {
    const given = args.no_conflict;
    if (!Array.isArray(given) || given.length === 0 || given.some((id) => typeof id !== "string" || id.trim() === "")) {
      fail('"no_conflict" must be a list of candidate ids, as a previous call returned them');
    }
    const by = typeof args.by === "string" ? args.by.trim() : "";
    if (!by) fail('"by" is required with no_conflict: who judged the pairs, as an OKF actor (human:<id>, process:<id> or <producer>/<version>)');
    if (!isOkfActor(by)) fail(`"by" must say who judged the pairs: human:<id> for a person, process:<id> for an automated check, or <producer>/<version> for an agent; got "${by}"`);
    // The ids come from a call with or without a page, and one page's search reads further
    // than the search over all pages: look in the one this call names first, then in the other.
    const ids = [...new Set((given as string[]).map((id) => id.trim()))];
    const first = findCandidates(wiki, { focus });
    const byId = new Map(first.all.map((c) => [c.id, c]));
    const passages = first.passages;
    if (focus !== undefined && ids.some((id) => !byId.has(id))) {
      for (const c of findCandidates(wiki).all) if (!byId.has(c.id)) byId.set(c.id, c);
    }
    const unknown = ids.filter((id) => !byId.has(id));
    if (unknown.length > 0) {
      fail(`${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not among the current candidates: a passage has changed since, ` +
        "the pair was judged already, or the id is mistyped (ids a call with page returned are judged with the same page). " +
        "Nothing was recorded; call dispute-candidates again for the current ids.");
    }
    const note = typeof args.note === "string" && args.note.trim() ? args.note.trim() : undefined;
    const verdicts = readVerdicts(wiki);
    const at = new Date().toISOString();
    for (const id of ids) {
      const c = byId.get(id)!;
      verdicts.no_conflict[id] = { pages: [c._a.page, c._b.page], passages: [c._a.hash, c._b.hash], by, at, ...(note ? { note } : {}) };
    }
    writeVerdicts(wiki, verdicts, passages);
    recorded = ids.length;
    const pairs = ids.map((id) => `${byId.get(id)!.page_a} / ${byId.get(id)!.page_b}`);
    wiki.log("dispute", "—", `${by} judged ${recorded} candidate pair(s) not in conflict: ${pairs.join("; ")}`);
  }

  const { all, judged } = findCandidates(wiki, { focus });
  const candidates: Candidate[] = all.slice(0, limit).map(({ _a, _b, ...c }) => {
    const a = cut(c.passage_a, maxChars);
    const b = cut(c.passage_b, maxChars);
    return { ...c, passage_a: a.text, passage_b: b.text, ...(a.cut || b.cut ? { truncated: true as const } : {}) };
  });
  return {
    ...(recorded > 0 ? { ok: true, recorded_no_conflict: recorded } : {}),
    ...(focus ? { page: focus } : {}),
    candidates,
    total: all.length,
    judged_no_conflict: judged,
    how: candidates.length > 0 ? HOW : "Nothing to judge: no passages of related pages overlap enough that are not settled, disputed or judged already.",
  };
}
