import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import matter from "gray-matter";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { disputePagePath } from "./disputes.js";

let root: string;
let wiki: Wiki;

const call = async (tool: string, args: Record<string, unknown>) => JSON.parse((await handleTool(wiki, tool, args)) as string);
const admin = (args: Record<string, unknown>) => call("wiki_admin", args);
const search = (query = "zebrafish") => call("wiki_search", { query });
const worklist = async () => (await admin({ action: "worklist", kind: "reconcile" })).items as Array<Record<string, unknown>>;

const FEATURES = "Zebrafish notes. Tool T keeps its index in Postgres.";
const LIMITS = "Tool T keeps its index in S3.";
const dispute = (extra: Record<string, unknown> = {}) => admin({
  action: "dispute",
  page_a: "tool-t.md",
  page_b: "tool-t-limits.md",
  excerpt_a: "Tool T keeps its index in Postgres.",
  excerpt_b: "Tool T keeps its index in S3.",
  by: "human:ana",
  note: "The release notes for 2.0 name Postgres.",
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "disputes-"));
  Wiki.init(root);
  wiki = new Wiki(root);
  wiki.write("tool-t.md", `---\ntitle: Tool T\ntype: concept\ntags: [tool-t]\nsources: [raw/notes.md]\n---\n${FEATURES}`);
  wiki.write("tool-t-limits.md", `---\ntitle: Tool T Limits\ntype: concept\ntags: [tool-t]\nsources: [raw/faq.md]\n---\n${LIMITS}`);
  for (let i = 0; i < 4; i++) {
    wiki.write(`filler-${i}.md`, `---\ntitle: Filler ${i}\ntype: note\ntags: [misc]\nsources: [raw/x.md]\n---\nGardening text ${i}.`);
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("wiki_admin dispute", () => {
  it("counts a disagreement the detector does not see: search, worklist, rebuild, then closes when a page changes", async () => {
    await admin({ action: "lint" });
    expect((await admin({ action: "lint" })).contradictions).toEqual([]); // the detector sees nothing here
    expect((await search()).evidence.confidence).toBe("strong");

    const recorded = await dispute();
    expect(recorded).toMatchObject({ ok: true, claim: "recorded dispute", pages: ["tool-t.md", "tool-t-limits.md"], replaced: false, still_disputed: 2 });

    // Search: the hit on tool-t.md is now disputed.
    const hit = await search();
    expect(hit.evidence.confidence).toBe("weak");
    expect(hit.evidence.rationale).toMatch(/wiki\/tool-t\.md conflicts with wiki\/tool-t-limits\.md/);

    // Worklist and lint list it.
    const items = await worklist();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "reconcile" });
    expect([items[0]!.page, items[0]!.other_page].sort()).toEqual(["tool-t-limits.md", "tool-t.md"]);
    const lint = await admin({ action: "lint" });
    expect(lint.contradictions).toEqual([expect.objectContaining({ kind: "recorded", claim: "recorded dispute", severity: "error" })]);

    // A rebuild keeps it.
    await admin({ action: "rebuild" });
    expect((await search()).evidence.confidence).toBe("weak");

    // Correcting one of the two passages closes it; the dispute page stays as a record.
    await call("wiki_write", { page: "tool-t-limits.md", content: "---\ntitle: Tool T Limits\ntype: concept\ntags: [tool-t]\nsources: [raw/faq.md]\n---\nTool T has no streaming mode." });
    expect(await worklist()).toEqual([]);
    await admin({ action: "rebuild" });
    expect((await search()).evidence.confidence).toBe("strong");
    expect(existsSync(join(wiki.config.wikiDir, recorded.dispute_page))).toBe(true);
  });

  it("takes a page however its path is spelled", async () => {
    const recorded = await dispute({ page_a: "./tool-t.md", page_b: "sub/../tool-t-limits" });
    expect(recorded).toMatchObject({ ok: true, pages: ["tool-t.md", "tool-t-limits.md"] });
    expect(await worklist()).toHaveLength(1);
    expect((await search()).evidence.confidence).toBe("weak");
  });

  it("writes a readable page that says who recorded it and why, and is not read as a third claim", async () => {
    const { dispute_page } = await dispute({ excerpt_a: "Tool T keeps its index in Postgres", claim: "index store" });
    expect(dispute_page).toBe(disputePagePath(["tool-t.md", "tool-t-limits.md"], "index store"));
    const page = matter(readFileSync(join(wiki.config.wikiDir, dispute_page), "utf-8"));
    expect(page.data).toMatchObject({
      type: "synthesis",
      disputes: [
        { page: "tool-t-limits.md", excerpt: "Tool T keeps its index in S3." },
        { page: "tool-t.md", excerpt: "Tool T keeps its index in Postgres" },
      ],
      dispute: { claim: "index store", recorded_by: "human:ana", note: "The release notes for 2.0 name Postgres." },
      derived_from: ["tool-t-limits.md", "tool-t.md"],
    });
    expect(page.content).toContain('[[tool-t]]: "Tool T keeps its index in Postgres"');
    const state = wiki.contradictionState();
    expect(state.active.map((c) => [c.pageA, c.pageB].sort())).toEqual([["tool-t-limits.md", "tool-t.md"]]);
    expect(readFileSync(join(root, "wiki", "log.md"), "utf-8")).toMatch(/dispute.*Recorded by human:ana/);
  });

  it("matches an excerpt across a line break in the page", async () => {
    wiki.write("tool-t.md", "---\ntitle: Tool T\ntype: concept\ntags: [tool-t]\n---\nZebrafish notes. Tool T keeps its index\nin Postgres.");
    expect((await dispute()).ok).toBe(true);
    expect(wiki.contradictionState().active).toHaveLength(1);
  });

  it("is settled by reconcile, like a detected contradiction", async () => {
    await dispute();
    const shown = await admin({ action: "reconcile", page_a: "tool-t.md", page_b: "tool-t-limits.md" });
    expect(shown.contradictions).toEqual([expect.objectContaining({ claim: "recorded dispute" })]);
    expect(shown.evidence.rationale).toMatch(/recorded with wiki_admin action:dispute/);
    const decided = await admin({ action: "reconcile", page_a: "tool-t.md", page_b: "tool-t-limits.md", winner: "tool-t.md", note: "2.0 release notes." });
    expect(decided).toMatchObject({ ok: true, reconciled_claims: ["recorded dispute"], still_disputed: 0 });
    expect(await worklist()).toEqual([]);
    expect((await search()).evidence.confidence).toBe("strong");
  });

  it("is not settled by a decision on other passages: a new recording after the text changed stays open", async () => {
    await dispute();
    await admin({ action: "reconcile", page_a: "tool-t.md", page_b: "tool-t-limits.md", winner: "tool-t.md", note: "2.0 release notes." });
    expect(await worklist()).toEqual([]);

    // Both pages change, and the new passages disagree again.
    wiki.write("tool-t.md", `---\ntitle: Tool T\ntype: concept\ntags: [tool-t]\nsources: [raw/notes.md]\n---\nZebrafish notes. Tool T keeps its index in MySQL.`);
    wiki.write("tool-t-limits.md", `---\ntitle: Tool T Limits\ntype: concept\ntags: [tool-t]\nsources: [raw/faq.md]\n---\nTool T keeps its index in Redis.`);
    const again = await dispute({ excerpt_a: "Tool T keeps its index in MySQL.", excerpt_b: "Tool T keeps its index in Redis." });
    expect(again).toMatchObject({ ok: true, still_disputed: 2 });
    const open = wiki.contradictionState().active;
    expect(open).toEqual([expect.objectContaining({ kind: "recorded" })]);
    expect([open[0]!.excerptA, open[0]!.excerptB].sort()).toEqual(["Tool T keeps its index in MySQL.", "Tool T keeps its index in Redis."]);
    expect(await worklist()).toHaveLength(1);
    expect((await search()).evidence.confidence).toBe("weak");

    // Deciding it again settles it.
    const decided = await admin({ action: "reconcile", page_a: "tool-t.md", page_b: "tool-t-limits.md", winner: "tool-t-limits.md", note: "3.0 moved to Redis." });
    expect(decided).toMatchObject({ ok: true, reconciled_claims: ["recorded dispute"], still_disputed: 0 });
    expect(await worklist()).toEqual([]);
  });

  it("can be withdrawn, keeping the page as a record, and recorded again", async () => {
    const { dispute_page } = await dispute();
    const withdrawn = await admin({ action: "dispute", page_a: "tool-t-limits.md", page_b: "tool-t.md", withdraw: true, by: "human:ana", note: "Misread the FAQ." });
    expect(withdrawn).toMatchObject({ ok: true, withdrawn: true, dispute_page, still_disputed: 0 });
    expect(wiki.contradictionState().active).toEqual([]);
    const page = matter(readFileSync(join(wiki.config.wikiDir, dispute_page), "utf-8"));
    expect(page.data.dispute.withdrawn).toMatchObject({ by: "human:ana", note: "Misread the FAQ." });

    const again = await dispute();
    expect(again).toMatchObject({ dispute_page, replaced: true });
    expect(wiki.contradictionState().active).toHaveLength(1);
  });

  it("keeps one dispute per pair and claim", async () => {
    const first = await dispute({ claim: "index store" });
    const second = await dispute({ claim: "index store", excerpt_a: "Tool T keeps its index in Postgres" });
    expect(second).toMatchObject({ dispute_page: first.dispute_page, replaced: true });
    const other = await dispute({ claim: "something else" });
    expect(other.dispute_page).not.toBe(first.dispute_page);
    expect(wiki.contradictionState().active.map((c) => c.claim).sort()).toEqual(["index store", "something else"]);
  });

  it.each([
    [{ excerpt_a: "Tool T keeps its index in Redis." }, /excerpt_a does not occur in tool-t\.md\. Copy the passage from the page as it stands/],
    [{ excerpt_b: undefined }, /"excerpt_b" is required/],
    [{ by: "ana" }, /"by" must say who records it: human:<id>/],
    [{ page_b: "tool-t.md" }, /page_a and page_b are the same page/],
    [{ page_b: "nope.md" }, /no such page "nope\.md"/],
    [{ page_b: "index.md" }, /index\.md is a generated page/],
  ])("refuses %o", async (bad, message) => {
    await expect(dispute(bad)).rejects.toThrow(message);
    expect(readdirSync(wiki.config.wikiDir).filter((f) => f.startsWith("dispute-"))).toEqual([]);
  });

  it("refuses to withdraw a dispute that was never recorded", async () => {
    await expect(admin({ action: "dispute", page_a: "tool-t.md", page_b: "tool-t-limits.md", withdraw: true, by: "human:ana" }))
      .rejects.toThrow(/no dispute is recorded between tool-t\.md and tool-t-limits\.md about "recorded dispute"/);
  });

  it("refuses a dispute page or a reconciliation page as one of the two pages", async () => {
    const { dispute_page } = await dispute();
    await expect(dispute({ page_b: dispute_page, excerpt_b: "Tool T" })).rejects.toThrow(/records a decision or a dispute itself/);
  });

  it("goes out in an OKF export as disputed-by on both concepts, and the dispute keys come back on import", async () => {
    await dispute();
    const out = join(root, "bundle");
    const report = await admin({ action: "export", out });
    expect(report.ok).toBe(true);
    const concept = matter(readFileSync(join(out, "tool-t.md"), "utf-8")).data;
    expect(concept["x-agent-wiki-disputed-by"]).toEqual(["/tool-t-limits.md"]);
    const exported = readdirSync(out).find((f) => f.startsWith("dispute-"))!;
    const data = matter(readFileSync(join(out, exported), "utf-8")).data;
    expect(data["x-agent-wiki-disputes"]).toHaveLength(2);
    expect(data["x-agent-wiki-dispute"]).toMatchObject({ claim: "recorded dispute", recorded_by: "human:ana" });
    expect(data.disputes).toBeUndefined();

    const back = mkdtempSync(join(tmpdir(), "disputes-import-"));
    try {
      Wiki.init(back);
      const imported = new Wiki(back);
      const r = JSON.parse((await handleTool(imported, "wiki_admin", { action: "import", path: out })) as string);
      expect(r.ok).toBe(true);
      expect(imported.contradictionState().active).toEqual([expect.objectContaining({ kind: "recorded", claim: "recorded dispute" })]);
    } finally {
      rmSync(back, { recursive: true, force: true });
    }
  });

  it("stays settled through an OKF export and import when an excerpt holds a wikilink", async () => {
    wiki.write("postgres.md", "---\ntitle: PostgreSQL\ntype: concept\ntags: [db]\nsources: [raw/pg.md]\n---\nA database.");
    wiki.write("tool-t.md", "---\ntitle: Tool T\ntype: concept\ntags: [tool-t]\nsources: [raw/notes.md]\n---\nZebrafish notes. Tool T keeps its index in [[postgres]].");
    wiki.write("tool-t-limits.md", "---\ntitle: Tool T Limits\ntype: concept\ntags: [tool-t]\nsources: [raw/faq.md]\n---\nTool T keeps its index in [[postgres|S3]].");
    await dispute({ excerpt_a: "Tool T keeps its index in [[postgres]].", excerpt_b: "Tool T keeps its index in [[postgres|S3]]." });
    await admin({ action: "reconcile", page_a: "tool-t.md", page_b: "tool-t-limits.md", winner: "tool-t.md", note: "2.0 release notes." });
    expect(wiki.contradictionState().active).toEqual([]);
    const out = join(root, "bundle");
    expect((await admin({ action: "export", out })).ok).toBe(true);
    const exported = readdirSync(out).find((f) => f.startsWith("reconciliation-"))!;
    const [decision] = matter(readFileSync(join(out, exported), "utf-8")).data["x-agent-wiki-decisions"] as Array<Record<string, string>>;
    // Each excerpt is written the way its own page is.
    expect(decision!.kept_excerpt).toBe("Tool T keeps its index in [PostgreSQL](postgres.md).");
    expect(decision!.superseded_excerpt).toBe("Tool T keeps its index in [S3](postgres.md).");
    expect(readFileSync(join(out, "tool-t-limits.md"), "utf-8")).toContain(decision!.superseded_excerpt);

    const back = mkdtempSync(join(tmpdir(), "disputes-import-"));
    try {
      Wiki.init(back);
      const imported = new Wiki(back);
      expect(JSON.parse((await handleTool(imported, "wiki_admin", { action: "import", path: out })) as string).ok).toBe(true);
      const state = imported.contradictionState();
      expect(state.active).toEqual([]);
      expect(state.reconciled).toEqual([expect.objectContaining({ kind: "recorded", claim: "recorded dispute" })]);
    } finally {
      rmSync(back, { recursive: true, force: true });
    }
  });

  it("stays open through an OKF export and import when an excerpt holds a wikilink", async () => {
    wiki.write("postgres.md", "---\ntitle: PostgreSQL\ntype: concept\ntags: [db]\nsources: [raw/pg.md]\n---\nA database.");
    wiki.write("tool-t.md", "---\ntitle: Tool T\ntype: concept\ntags: [tool-t]\nsources: [raw/notes.md]\n---\nZebrafish notes. Tool T keeps its index in [[postgres]].");
    await dispute({ excerpt_a: "Tool T keeps its index in [[postgres]]." });
    const out = join(root, "bundle");
    expect((await admin({ action: "export", out })).ok).toBe(true);
    const exported = readdirSync(out).find((f) => f.startsWith("dispute-"))!;
    const sides = matter(readFileSync(join(out, exported), "utf-8")).data["x-agent-wiki-disputes"] as Array<{ page: string; excerpt: string }>;
    const side = sides.find((x) => x.page === "tool-t.md")!;
    // The excerpt is written the way its page is: the wikilink is a Markdown link in both.
    expect(side.excerpt).toBe("Tool T keeps its index in [PostgreSQL](postgres.md).");
    expect(readFileSync(join(out, "tool-t.md"), "utf-8")).toContain(side.excerpt);

    const back = mkdtempSync(join(tmpdir(), "disputes-import-"));
    try {
      Wiki.init(back);
      const imported = new Wiki(back);
      expect(JSON.parse((await handleTool(imported, "wiki_admin", { action: "import", path: out })) as string).ok).toBe(true);
      expect(imported.contradictionState().active).toEqual([expect.objectContaining({ kind: "recorded", claim: "recorded dispute" })]);
    } finally {
      rmSync(back, { recursive: true, force: true });
    }
  });
});
