/**
 * `wiki_admin action:dispute`: record that two passages disagree, when the detector does
 * not see it ("supports batch mode" against "does not support batch mode").
 *
 * A dispute is a page, `dispute-<a>-vs-<b>-<hash>.md`, like a reconciliation page: it can
 * be read, it carries who recorded it and why, and it survives a rebuild and an export.
 * Contradiction state reads it like a detected contradiction, so search lowers confidence,
 * the worklist lists it under `reconcile`, export writes `x-agent-wiki-disputed-by`, and
 * `reconcile` settles it.
 *
 * Each excerpt must occur in its page. The dispute ends by itself when either passage
 * changes, and can be withdrawn when it was recorded by mistake; the page stays as a record.
 */

import { createHash } from "node:crypto";
import matter from "gray-matter";
import { isOkfActor } from "./okf-compat.js";
import {
  DEFAULT_DISPUTE_CLAIM,
  disputeSides,
  isDisputePage,
  isReconciliationPage,
  isSystemPage,
  normalizePassage,
  type Wiki,
  type WikiPage,
  pageKey,
} from "./wiki.js";

const fail = (message: string): never => {
  throw new Error(`wiki_admin dispute: ${message}`);
};

function text(args: Record<string, unknown>, name: string, required: boolean): string {
  const v = args[name];
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  if (required) fail(`"${name}" is required`);
  return "";
}

function loadPage(wiki: Wiki, args: Record<string, unknown>, name: string): WikiPage {
  const given = text(args, name, true);
  const page = wiki.read(given);
  if (!page) return fail(`no such page "${given}". Give the path relative to wiki/, as wiki_search or the worklist shows it.`);
  const path = pageKey(page.path);
  if (isSystemPage(path)) fail(`${path} is a generated page; a dispute is between two pages that state something`);
  if (isReconciliationPage(page) || isDisputePage(page)) {
    fail(`${path} records a decision or a dispute itself; name the two pages it is about`);
  }
  return { ...page, path };
}

/** Where the dispute about `claim` between two pages is kept. The readable part can be the
 *  same for different pairs (a/b.md and a-b.md), so the name carries a hash as well. */
export function disputePagePath(pair: [string, string], claim: string): string {
  const [first, second] = [...pair].sort() as [string, string];
  const flat = (p: string) => p.replace(/\.md$/, "").replace(/\//g, "-");
  const hash = createHash("sha256").update(`${first}\u0000${second}\u0000${claim}`).digest("hex").slice(0, 8);
  return `dispute-${flat(first)}-vs-${flat(second)}-${hash}.md`;
}

function slug(path: string): string {
  return path.replace(/\.md$/, "");
}

/** The dispute page for this pair and claim, checked to be one. */
function existingDispute(wiki: Wiki, path: string, pair: [string, string]): WikiPage | null {
  const page = wiki.read(path);
  if (!page) return null;
  const sides = isDisputePage(page) ? disputeSides(page) : null;
  const pages = sides?.map((s) => s.page).sort();
  if (!pages || pages[0] !== [...pair].sort()[0] || pages[1] !== [...pair].sort()[1]) {
    fail(`${path}, where this dispute would be written, already exists and is about other pages; it was left alone. Rename or move that page, then record the dispute again.`);
  }
  return page;
}

export interface DisputeResult {
  ok: true;
  dispute_page: string;
  claim: string;
  pages: [string, string];
  [key: string]: unknown;
}

/** Record a dispute, or replace the one already recorded for this pair and claim. */
export function recordDispute(wiki: Wiki, args: Record<string, unknown>): DisputeResult {
  const a = loadPage(wiki, args, "page_a");
  const b = loadPage(wiki, args, "page_b");
  if (a.path === b.path) fail("page_a and page_b are the same page");
  const by = text(args, "by", true);
  if (!isOkfActor(by)) {
    fail(`"by" must say who records it: human:<id> for a person, process:<id> for an automated check, or <producer>/<version> for an agent; got "${by}"`);
  }
  const excerptA = text(args, "excerpt_a", true);
  const excerptB = text(args, "excerpt_b", true);
  for (const [name, excerpt, page] of [["excerpt_a", excerptA, a], ["excerpt_b", excerptB, b]] as const) {
    if (!normalizePassage(page.content).includes(normalizePassage(excerpt))) {
      fail(`${name} does not occur in ${page.path}. Copy the passage from the page as it stands: the dispute stays attached to that text and closes by itself when it changes.`);
    }
  }
  const claim = text(args, "claim", false) || DEFAULT_DISPUTE_CLAIM;
  const note = text(args, "note", false);
  const path = disputePagePath([a.path, b.path], claim);
  const replaced = existingDispute(wiki, path, [a.path, b.path]) !== null;

  const [first, second] = [a, b].sort((x, y) => x.path.localeCompare(y.path)) as [WikiPage, WikiPage];
  const excerptOf = (p: WikiPage) => (p === a ? excerptA : excerptB);
  const recordedAt = new Date().toISOString();
  const frontmatter = {
    title: `Dispute: ${first.title} vs ${second.title}`,
    type: "synthesis",
    synthesis: true,
    disputes: [first, second].map((p) => ({ page: p.path, excerpt: excerptOf(p) })),
    dispute: { claim, recorded_by: by, recorded_at: recordedAt, ...(note ? { note } : {}) },
    derived_from: [first.path, second.path],
    sources: [...new Set([...a.sources, ...b.sources])],
    tags: ["dispute"],
  };
  const body = [
    `# Dispute: ${first.title} vs ${second.title}`,
    "",
    `[[${slug(first.path)}]] and [[${slug(second.path)}]] say different things about ${claim === DEFAULT_DISPUTE_CLAIM ? "the same matter" : `"${claim}"`}. ` +
      `Recorded by ${by} on ${recordedAt.slice(0, 10)}.`,
    "",
    ...[first, second].map((p) => `- [[${slug(p.path)}]]: "${excerptOf(p)}"`),
    "",
    ...(note ? [`Note: ${note}`, ""] : []),
    "The dispute is open until it is reconciled (wiki_admin action:reconcile) or one of the two passages changes.",
    "",
  ].join("\n");
  wiki.write(path, matter.stringify(body, frontmatter), "dispute");
  wiki.log("dispute", path, `Recorded by ${by}: ${a.path} vs ${b.path} (${claim})`);
  const index = wiki.refreshContradictionIndex();

  return {
    ok: true,
    dispute_page: path,
    claim,
    pages: [a.path, b.path],
    replaced,
    still_disputed: Object.keys(index.pages).length,
    next: `Check both pages against their sources, then wiki_admin action:reconcile with page_a, page_b and the page that is right as winner.`,
  };
}

/** Withdraw a dispute recorded by mistake. The page stays, marked withdrawn. */
export function withdrawDispute(wiki: Wiki, args: Record<string, unknown>): DisputeResult {
  const a = loadPage(wiki, args, "page_a");
  const b = loadPage(wiki, args, "page_b");
  const by = text(args, "by", true);
  if (!isOkfActor(by)) fail(`"by" must be an OKF actor such as human:<id>; got "${by}"`);
  const claim = text(args, "claim", false) || DEFAULT_DISPUTE_CLAIM;
  const path = disputePagePath([a.path, b.path], claim);
  const page = existingDispute(wiki, path, [a.path, b.path]);
  if (!page) fail(`no dispute is recorded between ${a.path} and ${b.path} about "${claim}". Give the claim it was recorded with (without one: "recorded dispute").`);
  const note = text(args, "note", false);
  const meta = (page!.frontmatter.dispute ?? {}) as Record<string, unknown>;
  const withdrawn = { by, at: new Date().toISOString(), ...(note ? { note } : {}) };
  const data = { ...page!.frontmatter, dispute: { ...meta, withdrawn } };
  wiki.write(path, matter.stringify(page!.content, data), "dispute");
  wiki.log("dispute", path, `Withdrawn by ${by}: ${a.path} vs ${b.path} (${claim})`);
  const index = wiki.refreshContradictionIndex();
  return { ok: true, dispute_page: path, claim, pages: [a.path, b.path], withdrawn: true, still_disputed: Object.keys(index.pages).length };
}
