/**
 * Reading statements out of Markdown for the contradiction detector: sentences, their
 * subjects, and what "it" refers to. Kept apart from wiki.ts so that the claim rules
 * (claims.ts) can use them without importing the Wiki class.
 */

/** Words between a subject and its verb: "Kubernetes was first released". */
export const SUBJECT_TRAILING_WORDS = new Set([
  "was", "were", "is", "are", "be", "been", "being", "has", "have", "had",
  "first", "originally", "initially", "officially", "publicly", "formally", "commercially",
  "also", "later", "then", "eventually", "finally", "only", "reportedly", "actually",
  "which", "that", "who", "and",
]);
export const SUBJECT_LEADING_WORDS = new Set(["the", "a", "an"]);
/** A subject that is only one of these points back to something named earlier. */
export const SUBJECT_PRONOUNS = new Set(["it", "they", "he", "she", "we", "i"]);
/** A subject that starts with one of these is the thing named earlier ("this paper"). */
export const SUBJECT_DEMONSTRATIVES = new Set(["this", "these", "that", "those", "our", "my"]);
/** A subject that starts with one of these is a part of the thing named earlier
 *  ("its successor"): the earlier name, then the rest. */
export const SUBJECT_POSSESSIVES = new Set(["its", "their", "his", "her"]);

/** Lower-cased word tokens of Markdown text. Link targets become their visible text and
 *  parenthesised asides are dropped, so "[[k8s|Kubernetes]] (K8s)" reads as "kubernetes". */
export function claimTokens(text: string): string[] {
  return wordTokens(text, true);
}

/** The tokens of what a statement says: as claimTokens, but a parenthesised aside is kept,
 *  since it may be a condition ("can run offline (on Linux)") that two statements differ by. */
export function statementTokens(text: string): string[] {
  return wordTokens(text, false);
}

function wordTokens(text: string, dropAsides: boolean): string[] {
  let plain = text
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, label?: string) =>
      label ?? (target.split("/").pop() ?? target).replace(/[-_]/g, " "))
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  if (dropAsides) plain = plain.replace(/\([^)]*\)/g, " ");
  return (plain.match(/[\p{L}\p{N}]+(?:[.'’+-][\p{L}\p{N}]+)*\+*/gu) ?? []).map((t) => t.toLowerCase());
}

/** Start of the sentence that contains `idx`: just after the last line break or
 *  sentence-ending mark before it. */
export function sentenceStart(text: string, idx: number): number {
  for (let i = idx - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "。" || ch === "！" || ch === "？") return i + 1;
    if ((ch === "." || ch === "!" || ch === "?") && i + 1 < idx && /\s/.test(text[i + 1]!)) return i + 1;
  }
  return 0;
}

/** End of the sentence that contains `idx` (exclusive). */
export function sentenceEnd(text: string, idx: number): number {
  for (let i = idx; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "。" || ch === "！" || ch === "？") return i;
    if ((ch === "." || ch === "!" || ch === "?") && (i + 1 === text.length || /\s/.test(text[i + 1]!))) return i;
  }
  return text.length;
}

/**
 * What a date claim is about: the words between the start of its clause and its verb, with
 * auxiliaries ("was first") and a leading article taken off. When the clause before the verb
 * holds nothing ("YOLO, which was released in 2015"), the first clause that holds something
 * is used.
 *
 * Returns `{ refers: true }` when the subject points back ("It", "This paper") and
 * `{ refers: true, rest }` for a part of something named earlier ("Its successor").
 * Returns null when the sentence names nothing before the verb ("Released in 2015.").
 */
export function dateClaimSubject(
  text: string,
  verbIdx: number,
): { subject: string } | { refers: true; rest?: string } | null {
  const before = text.slice(sentenceStart(text, verbIdx), verbIdx).replace(/\([^)]*\)/g, " ");
  const segments = before.split(/[,;:|()–—]|\s-\s/);
  const clean = (segment: string): string[] => {
    const tokens = claimTokens(segment);
    while (tokens.length > 0 && SUBJECT_TRAILING_WORDS.has(tokens[tokens.length - 1]!)) tokens.pop();
    while (tokens.length > 0 && SUBJECT_LEADING_WORDS.has(tokens[0]!)) tokens.shift();
    return tokens;
  };
  let tokens = clean(segments[segments.length - 1] ?? "");
  for (let i = 0; tokens.length === 0 && i < segments.length - 1; i++) tokens = clean(segments[i]!);
  if (tokens.length === 0) return null;
  if (tokens.length === 1 && SUBJECT_PRONOUNS.has(tokens[0]!)) return { refers: true };
  if (SUBJECT_DEMONSTRATIVES.has(tokens[0]!)) return { refers: true };
  if (SUBJECT_POSSESSIVES.has(tokens[0]!)) {
    return tokens.length > 1 ? { refers: true, rest: tokens.slice(1).join(" ") } : { refers: true };
  }
  return { subject: tokens.join(" ") };
}

/** Verbs that end the subject of an ordinary sentence: auxiliaries, copulas, modals and the
 *  date-claim verbs. A sentence without one of these is not read for a subject. */
export const SENTENCE_VERB = /\b(?:is|are|was|were|has|have|had|will|would|can|could|may|might|must|shall|should|does|did|became|becomes|remains|remained|published|released|founded|created|introduced|launched|announced|born|died)\b/i;

/** Sentences looked back over to find what "it" refers to. */
const REFERENT_LOOKBACK = 3;

/**
 * What "it" (or "this paper", or nothing) refers to in the sentence starting at
 * `sentenceAt`: the subject of the sentence before it. A sentence that itself only points
 * back is passed over, up to REFERENT_LOOKBACK sentences. The search stops at a heading,
 * at the start of the text, and at a sentence whose subject cannot be read; `fallback`
 * (the page) is the answer then. A sentence passed over that names a part ("Its
 * successor") keeps that part: the answer is then the successor of what it points to. Stopping there, instead of reaching further back, keeps a
 * subject from an older sentence from being taken for the current one.
 */
export function resolveReferent(text: string, sentenceAt: number, fallback: string): string {
  // "Its successor ..." on the way back: the referent is the successor of what that
  // sentence points to. Parts are collected nearest last: "yolo successor paper".
  const parts: string[] = [];
  const withParts = (base: string) => [base, ...parts].join(" ");
  let end = sentenceAt;
  for (let n = 0; n < REFERENT_LOOKBACK; n++) {
    let last = end - 1;
    while (last >= 0 && /\s/.test(text[last]!)) last--;
    if (last < 0) break;
    const start = sentenceStart(text, last);
    const sentence = text.slice(start, last + 1);
    if (/^\s*#{1,6}\s/.test(sentence)) break;
    if (claimTokens(sentence).length === 0) {
      // A list marker or stray punctuation, not a sentence: step over it.
      end = start;
      n--;
      continue;
    }
    const verb = SENTENCE_VERB.exec(sentence);
    if (!verb) break;
    const found = dateClaimSubject(sentence, verb.index);
    if (found === null) break;
    if ("subject" in found) return withParts(found.subject);
    if (found.rest) parts.unshift(found.rest);
    end = start;
  }
  return withParts(fallback);
}

/** True when `tokens` contains the words of `name` in a row. */
export function mentionsName(tokens: string, name: string): boolean {
  return name !== "" && ` ${tokens} `.includes(` ${name} `);
}
