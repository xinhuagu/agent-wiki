/**
 * `wiki_admin action:dispute-candidates` (plan A5): passage pairs for an agent to judge.
 * Its score on the labelled set is in src/__tests__/contradiction-set.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import yaml from "js-yaml";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { CANDIDATE_VERDICTS_FILE, findCandidates, pagePassages } from "./dispute-candidates.js";

let root: string;
let wiki: Wiki;

const page = (title: string, body: string, extra = "") => `---\ntitle: ${title}\ntype: concept\ntags: [search]\n${extra}---\n${body}\n`;

interface Result {
  candidates: Array<{ id: string; score: number; page_a: string; page_b: string; passage_a: string; passage_b: string; section_a?: string; shared: string[]; related_by: string; truncated?: true }>;
  total: number;
  judged_no_conflict: number;
  recorded_no_conflict?: number;
  how: string;
}

async function candidates(args: Record<string, unknown> = {}): Promise<Result> {
  return JSON.parse(await handleTool(wiki, "wiki_admin", { action: "dispute-candidates", ...args }) as string) as Result;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "candidates-"));
  Wiki.init(root);
  wiki = new Wiki(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Two pages that disagree in a way no detector rule reads. */
function seedDisagreement(): void {
  wiki.write("indexer.md", page("Indexer", "The indexer keeps its segments in Postgres and compacts them every night."));
  wiki.write("storage.md", page("Storage Notes", "The indexer keeps its segments in S3 and compacts them every night."));
}

describe("passages", () => {
  it("are paragraphs and list items, under their heading, without code, tables or short lines", () => {
    const content = [
      "Intro paragraph that says something about the system.",
      "",
      "## Limits",
      "",
      "The gateway accepts at most ten requests per second",
      "from each client, and queues the rest.",
      "",
      "- The first item says one thing about limits.",
      "- The second item says another thing about them.",
      "1. A numbered item about the limits too.",
      "",
      "| a | b |",
      "|---|---|",
      "| table rows are not passages | x |",
      "",
      "```",
      "code is not a passage at all, however long it is",
      "```",
      "",
      "See [[b]].",
    ].join("\n");
    const passages = pagePassages("p.md", content);
    expect(passages.map((p) => [p.text, p.section])).toEqual([
      ["Intro paragraph that says something about the system.", undefined],
      ["The gateway accepts at most ten requests per second\nfrom each client, and queues the rest.", "Limits"],
      ["The first item says one thing about limits.", "Limits"],
      ["The second item says another thing about them.", "Limits"],
      ["A numbered item about the limits too.", "Limits"],
    ]);
    for (const p of passages) expect(content).toContain(p.text);
  });
});

describe("dispute-candidates", () => {
  it("proposes passages of related pages that say nearly the same, both in full", async () => {
    seedDisagreement();
    wiki.write("other.md", `---\ntitle: Other\ntype: concept\ntags: [billing]\n---\nThe indexer keeps its segments in Redis and compacts them every night.\n`);
    expect(wiki.contradictionState().active).toEqual([]); // the detector does not see it

    const result = await candidates();
    expect(result.total).toBe(1); // other.md shares no tag, link or name
    const [c] = result.candidates;
    expect(c).toMatchObject({
      page_a: "indexer.md",
      page_b: "storage.md",
      passage_a: "The indexer keeps its segments in Postgres and compacts them every night.",
      passage_b: "The indexer keeps its segments in S3 and compacts them every night.",
      related_by: "both tagged search",
    });
    expect(c!.id).toMatch(/^[0-9a-f]{16}$/);
    expect(c!.score).toBeGreaterThan(0.5);
    expect(c!.score).toBeLessThan(1);
    expect(c!.shared).toContain("indexer");
    expect(c!.shared).not.toContain("postgres");
    expect(result.how).toContain("wiki_admin action dispute");
  });

  it("relates pages by a link or a shared name as well as a tag", async () => {
    const untagged = (title: string, body: string, extra = "") => `---\ntitle: ${title}\ntype: concept\n${extra}---\n${body}\n`;
    wiki.write("a.md", untagged("Indexer", "The indexer keeps its segments in Postgres and compacts them nightly."));
    wiki.write("b.md", untagged("Search Backend", "The indexer keeps its segments in S3 and compacts them nightly.", "aliases: [Indexer]\n"));
    expect((await candidates()).candidates[0]!.related_by).toBe('both are about "indexer"');
    wiki.write("b.md", untagged("Search Backend", "The indexer keeps its segments in S3 and compacts them nightly. See [[a]]."));
    expect((await candidates()).candidates[0]!.related_by).toBe("one links to the other");
    wiki.write("b.md", untagged("Search Backend", "The indexer keeps its segments in S3 and compacts them nightly."));
    expect((await candidates()).total).toBe(0);
  });

  it("leaves out what the detector reports, recorded and withdrawn disputes, and settled pairs", async () => {
    wiki.write("x.md", page("Product X", "Product X was released in 2019 by the platform team."));
    wiki.write("y.md", page("Product X Notes", "Product X was released in 2021 by the platform team."));
    expect(wiki.contradictionState().active).toHaveLength(1);
    expect((await candidates()).total).toBe(0);

    seedDisagreement();
    const [c] = (await candidates()).candidates;
    const excerpts = { excerpt_a: "keeps its segments in Postgres", excerpt_b: "keeps its segments in S3" };
    await handleTool(wiki, "wiki_admin", { action: "dispute", page_a: c!.page_a, page_b: c!.page_b, ...excerpts, by: "human:ana" });
    expect((await candidates()).total).toBe(0);
    await handleTool(wiki, "wiki_admin", { action: "dispute", page_a: c!.page_a, page_b: c!.page_b, by: "human:ana", withdraw: true });
    expect((await candidates()).total).toBe(0); // withdrawn: someone looked and found no conflict
  });

  it("does not propose a pair judged no conflict until one of its passages changes", async () => {
    seedDisagreement();
    const [c] = (await candidates()).candidates;
    const judged = await candidates({ no_conflict: [c!.id], by: "agent-x/1.0", note: "Postgres before the move, S3 after." });
    expect(judged).toMatchObject({ ok: true, recorded_no_conflict: 1, total: 0, judged_no_conflict: 1, candidates: [] });
    expect((await candidates()).total).toBe(0);
    expect(readFileSync(join(wiki.config.wikiDir, "log.md"), "utf-8")).toContain("agent-x/1.0 judged 1 candidate pair(s) not in conflict: indexer.md / storage.md");
    const stored = JSON.parse(readFileSync(join(wiki.config.workspace, CANDIDATE_VERDICTS_FILE), "utf-8"));
    expect(stored.no_conflict[c!.id]).toMatchObject({ pages: ["indexer.md", "storage.md"], by: "agent-x/1.0", note: "Postgres before the move, S3 after." });

    // Another page, or another part of the same page, does not undo the verdict ...
    wiki.write("storage.md", page("Storage Notes", "The indexer keeps its segments in S3 and compacts them every night.\n\nUnrelated text about backups and their schedule."));
    expect((await candidates()).total).toBe(0);
    // ... a change to one of the two passages does: it is a new pair.
    wiki.write("storage.md", page("Storage Notes", "The indexer keeps its segments in S3 and compacts them every week."));
    const again = await candidates();
    expect(again.total).toBe(1);
    expect(again.candidates[0]!.id).not.toBe(c!.id);
    expect(again.judged_no_conflict).toBe(0);

    // Judging again prunes the verdict whose passage is gone.
    await candidates({ no_conflict: [again.candidates[0]!.id], by: "agent-x/1.0" });
    const pruned = JSON.parse(readFileSync(join(wiki.config.workspace, CANDIDATE_VERDICTS_FILE), "utf-8"));
    expect(Object.keys(pruned.no_conflict)).toEqual([again.candidates[0]!.id]);
  });

  it("records nothing when an id is not a current candidate, and needs by", async () => {
    seedDisagreement();
    const [c] = (await candidates()).candidates;
    await expect(candidates({ no_conflict: [c!.id, "0123456789abcdef"], by: "human:ana" }))
      .rejects.toThrow(/0123456789abcdef is not among the current candidates: .* Nothing was recorded/);
    expect(existsSync(join(wiki.config.workspace, CANDIDATE_VERDICTS_FILE))).toBe(false);
    await expect(candidates({ no_conflict: [c!.id] })).rejects.toThrow(/"by" is required with no_conflict/);
    await expect(candidates({ no_conflict: [c!.id], by: "ana" })).rejects.toThrow(/"by" must say who judged the pairs/);
    await expect(candidates({ no_conflict: "x" })).rejects.toThrow(/must be a list of candidate ids/);
    await expect(candidates({ page: "missing.md" })).rejects.toThrow(/no such page "missing.md"/);
    expect((await candidates()).total).toBe(1);
  });

  it("bounds the answer: limit, one page's pairs, passages cut at a sentence", async () => {
    for (let i = 0; i < 6; i++) {
      wiki.write(`s${i}.md`, page(`Store ${i}`, `The indexer keeps its segments in store number ${i} and compacts them every night.`));
    }
    const all = await candidates({ limit: 2 });
    expect(all.candidates).toHaveLength(2);
    expect(all.total).toBe(15);
    const one = await candidates({ page: "s3.md" });
    expect(one.total).toBe(5);
    expect((await candidates({ page: "./s3.md" })).total).toBe(5);
    expect(one.candidates.every((c) => c.page_a === "s3.md")).toBe(true);

    const long = Array.from({ length: 40 }, (_, k) => `Sentence ${k} says the indexer keeps segments.`).join(" ");
    wiki.write("long-a.md", page("Long A", long));
    wiki.write("long-b.md", page("Long B", long.replace("Sentence 39", "Line 39")));
    const cut = (await candidates({ page: "long-a.md", max_chars: 300 })).candidates.find((c) => c.page_b === "long-b.md")!;
    expect(cut.truncated).toBe(true);
    expect(cut.passage_a.length).toBeLessThanOrEqual(302);
    expect(cut.passage_a).toMatch(/keeps segments\. …$/);
  });

  it("still pairs passages whose shared words are all common to many passages", async () => {
    // Past 25 similar passages every shared word is too common to search by; the passages
    // are still paired through their least common words.
    for (let i = 0; i < 26; i++) {
      wiki.write(`s${i}.md`, page(`Store ${i}`, `The indexer keeps its segments in store number ${i} and compacts them every night.`));
    }
    expect((await candidates({ limit: 1 })).total).toBe(325);
    expect((await candidates({ page: "s3.md", limit: 1 })).total).toBe(25);
  });

  it("records a verdict on a pair that only one page's search returns", async () => {
    // Past 200 similar passages the search over all pages reads a window of each word's
    // list; one page's search reads it all, and its pairs can be judged too.
    const tail = "while the scheduler rotates old snapshots, verifies checksums, rebuilds bloom filters, trims tombstones, warms caches, reports metrics, retries failed uploads, throttles readers and pages the operator";
    for (let i = 0; i < 230; i++) {
      wiki.write(`s${i}.md`, page(`Store ${i}`, `The indexer keeps its segments in store number ${i} and compacts them every night ${tail}.`));
    }
    const everywhere = new Set(findCandidates(wiki).all.map((c) => c.id));
    const focused = findCandidates(wiki, { focus: "s0.md" }).all;
    expect(focused).toHaveLength(229);
    const only = focused.find((c) => !everywhere.has(c.id))!;
    expect(only).toBeDefined();
    const judged = await candidates({ page: "s0.md", no_conflict: [only.id], by: "human:ana" });
    expect(judged.recorded_no_conflict).toBe(1);
    expect(judged.candidates.some((c) => c.id === only.id)).toBe(false);
  }, 60000);

  it("does not take generated, reconciliation or dispute pages as a side", async () => {
    seedDisagreement();
    wiki.write("resolution.md", `---\ntitle: R\ntype: synthesis\ntags: [search]\nreconciles: [indexer.md, storage.md]\nreconciled_claims: [other]\n---\nThe indexer keeps its segments in S3 and compacts them every night.\n`);
    const pages = (await candidates()).candidates.flatMap((c) => [c.page_a, c.page_b]);
    expect(pages).not.toContain("resolution.md");
    expect(pages.some((p) => p.endsWith("index.md"))).toBe(false);
  });

  it("is not offered under tools: core", async () => {
    const path = join(root, ".agent-wiki.yaml");
    const config = yaml.load(readFileSync(path, "utf-8")) as Record<string, unknown>;
    writeFileSync(path, yaml.dump({ ...config, tools: "core" }));
    const { listedTools, notListed } = await import("./server.js");
    const admin = listedTools("core").find((t) => t.name === "wiki_admin")!;
    expect(Object.keys(admin.inputSchema.properties)).not.toContain("no_conflict");
    expect(notListed("core", "wiki_admin", { action: "dispute-candidates" })).toMatch(/not available on this server/);
  });
});
