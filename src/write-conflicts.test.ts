import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";

let root: string;
let wiki: Wiki;

const call = async (tool: string, args: Record<string, unknown>) => JSON.parse((await handleTool(wiki, tool, args)) as string);
const page = (title: string, body: string, tags = ["yolo"]) =>
  `---\ntitle: ${title}\ntype: concept\ntags: [${tags.join(", ")}]\nsources: [raw/notes.md]\n---\n${body}`;
const write = (name: string, content: string) => call("wiki_write", { page: name, content });
const indexed = () => wiki.contradictionIndex()?.pages ?? {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "write-conflicts-"));
  Wiki.init(root);
  wiki = new Wiki(root);
  wiki.write("yolo-origin.md", page("YOLO Origin", "Zebrafish detector notes. YOLO was released in 2015."));
  for (let i = 0; i < 4; i++) wiki.write(`filler-${i}.md`, page(`Filler ${i}`, `Gardening text ${i}.`, ["misc"]));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("wiki_write possible_conflicts", () => {
  it("returns the tagged neighbour that states a different year, with both excerpts, and still writes", async () => {
    const r = await write("yolo-history.md", page("YOLO History", "YOLO was released in 2016."));
    expect(r.ok).toBe(true);
    expect(r.possible_conflicts).toEqual([
      expect.objectContaining({ page: "yolo-origin.md", kind: "date", subject: "yolo", severity: "warning" }),
    ]);
    expect(r.possible_conflicts[0].excerpt).toMatch(/2016/);
    expect(r.possible_conflicts[0].counter_excerpt).toMatch(/2015/);
    expect(r.next).toMatch(/disagrees with 1 other page\(s\) on 1 point\(s\).*wiki_admin action:reconcile/);
    expect(existsSync(join(wiki.config.wikiDir, "yolo-history.md"))).toBe(true);
  });

  it.each([
    ["agrees", page("YOLO History", "YOLO was released in 2015.")],
    ["is unrelated (no shared tag, no link)", page("YOLO History", "YOLO was released in 2016.", ["history"])],
    ["is about something else", page("SSD History", "SSD was released in 2016.")],
  ])("leaves the field out when the page %s", async (_why, content) => {
    const r = await write("yolo-history.md", content);
    expect(r.ok).toBe(true);
    expect(r).not.toHaveProperty("possible_conflicts");
    expect(r).not.toHaveProperty("next");
  });

  it("finds a neighbour through a link as well as a tag", async () => {
    const r = await write("yolo-history.md", page("YOLO History", "See [[yolo-origin]]. YOLO was released in 2016.", ["history"]));
    expect(r.possible_conflicts?.map((c: { page: string }) => c.page)).toEqual(["yolo-origin.md"]);
  });

  it("lists only what the written page disagrees with, not disagreements between its neighbours", async () => {
    wiki.write("yolo-history.md", page("YOLO History", "YOLO was released in 2016."));
    await call("wiki_admin", { action: "lint" });
    expect(Object.keys(indexed()).sort()).toEqual(["yolo-history.md", "yolo-origin.md"]);

    const r = await write("yolo-survey.md", page("YOLO Survey", "YOLO was released in 2015."));
    expect(r.possible_conflicts.map((c: { page: string }) => c.page)).toEqual(["yolo-history.md"]);
    // The index keeps the pair the write did not touch and gains the new one.
    expect(indexed()["yolo-origin.md"]!.map((e) => e.page)).toEqual(["yolo-history.md"]);
    expect(indexed()["yolo-history.md"]!.map((e) => e.page).sort()).toEqual(["yolo-origin.md", "yolo-survey.md"]);
  });

  it("brings the contradiction index up to date, so search sees the conflict at once and stops when it is corrected", async () => {
    await call("wiki_admin", { action: "lint" }); // creates the index
    expect((await call("wiki_search", { query: "zebrafish" })).evidence.confidence).toBe("strong");

    await write("yolo-history.md", page("YOLO History", "YOLO was released in 2016."));
    const hit = await call("wiki_search", { query: "zebrafish" });
    expect(hit.evidence.confidence).toBe("weak");
    expect(hit.evidence.rationale).toMatch(/conflicts with wiki\/yolo-history\.md/);

    const fixed = await write("yolo-history.md", page("YOLO History", "YOLO was released in 2015."));
    expect(fixed).not.toHaveProperty("possible_conflicts");
    expect(indexed()).toEqual({});
    expect((await call("wiki_search", { query: "zebrafish" })).evidence.confidence).toBe("strong");
  });

  it("drops a deleted page from the index", async () => {
    await write("yolo-history.md", page("YOLO History", "YOLO was released in 2016."));
    await call("wiki_admin", { action: "lint" });
    expect(Object.keys(indexed())).toHaveLength(2);
    expect((await call("wiki_delete", { page: "yolo-history.md" })).ok).toBe(true);
    expect(indexed()).toEqual({});
  });

  it("takes the page however its path is spelled, and keeps the index keyed by the canonical path", async () => {
    await call("wiki_admin", { action: "lint" }); // creates the index
    const r = await write("./yolo-history.md", page("YOLO History", "YOLO was released in 2016."));
    expect(r.possible_conflicts?.map((c: { page: string }) => c.page)).toEqual(["yolo-origin.md"]);
    expect(Object.keys(indexed()).sort()).toEqual(["yolo-history.md", "yolo-origin.md"]);

    const fixed = await write("sub/../yolo-history.md", page("YOLO History", "YOLO was released in 2015."));
    expect(fixed).not.toHaveProperty("possible_conflicts");
    expect(indexed()).toEqual({});

    await write("yolo-history.md", page("YOLO History", "YOLO was released in 2016."));
    expect(Object.keys(indexed())).toHaveLength(2);
    expect((await call("wiki_delete", { page: "./yolo-history.md" })).ok).toBe(true);
    expect(indexed()).toEqual({});
  });

  it("keeps a batch's page map keyed by the canonical path", async () => {
    const op = (name: string, year: number) => ({ tool: "wiki_write", args: { page: name, content: page("YOLO History", `YOLO was released in ${year}.`) } });
    const r = await call("batch", { operations: [op("./yolo-history.md", 2016), op("yolo-history.md", 2015), op("yolo-notes.md", 2017)] });
    const pagesOf = (i: number) => (r.results[i].result.possible_conflicts ?? []).map((c: { page: string }) => c.page).sort();
    expect(pagesOf(0)).toEqual(["yolo-origin.md"]);
    // One page, written twice under two spellings: the second write replaced the first.
    expect(pagesOf(2)).toEqual(["yolo-history.md", "yolo-origin.md"]);
  });

  it("does not create an index that lint or rebuild has not written yet", async () => {
    await write("yolo-history.md", page("YOLO History", "YOLO was released in 2016."));
    expect(wiki.contradictionIndex()).toBeNull();
  });

  it("reopens a settled contradiction in the index when its reconciliation page is deleted", async () => {
    await write("yolo-history.md", page("YOLO History", "YOLO was released in 2016."));
    const rec = await call("wiki_admin", { action: "reconcile", page_a: "yolo-origin.md", page_b: "yolo-history.md", winner: "yolo-origin.md", note: "The paper is dated 2015." });
    expect(indexed()).toEqual({});
    // Rewriting a page of a settled pair reports nothing: the decision still holds.
    expect(await write("yolo-history.md", page("YOLO History", "YOLO was released in 2016. More text."))).not.toHaveProperty("possible_conflicts");

    await call("wiki_delete", { page: rec.resolution_page });
    expect(Object.keys(indexed()).sort()).toEqual(["yolo-history.md", "yolo-origin.md"]);
  });

  it("includes a recorded dispute that names the page while its excerpt is still there", async () => {
    wiki.write("yolo-limits.md", page("YOLO Limits", "YOLO does not run on CPUs.", ["limits"]));
    wiki.write("yolo-origin.md", page("YOLO Origin", "Zebrafish detector notes. YOLO was released in 2015. YOLO runs on CPUs."));
    await call("wiki_admin", { action: "dispute", page_a: "yolo-origin.md", page_b: "yolo-limits.md", excerpt_a: "YOLO runs on CPUs.", excerpt_b: "YOLO does not run on CPUs.", claim: "cpu support", by: "human:ana" });

    const kept = await write("yolo-origin.md", page("YOLO Origin", "Zebrafish detector notes, revised. YOLO was released in 2015. YOLO runs on CPUs."));
    expect(kept.possible_conflicts).toEqual([
      expect.objectContaining({ page: "yolo-limits.md", kind: "recorded", claim: "cpu support", excerpt: "YOLO runs on CPUs.", severity: "error" }),
    ]);
    const changed = await write("yolo-origin.md", page("YOLO Origin", "Zebrafish detector notes. YOLO was released in 2015. YOLO needs a GPU."));
    expect(changed).not.toHaveProperty("possible_conflicts");
    expect(indexed()).toEqual({});
  });

  it("lists at most 20 and counts the rest", async () => {
    for (let i = 0; i < 25; i++) wiki.write(`yolo-copy-${i}.md`, page(`YOLO Copy ${i}`, `YOLO was released in ${1990 + i}.`));
    const r = await write("yolo-history.md", page("YOLO History", "YOLO was released in 2030."));
    expect(r.possible_conflicts).toHaveLength(20);
    expect(r.possible_conflicts_total).toBe(26);
    expect(r.possible_conflicts.every((c: { severity: string }) => c.severity === "error")).toBe(true);
  });

  it("is reported inside a batch too", async () => {
    const r = await call("batch", { operations: [{ tool: "wiki_write", args: { page: "yolo-history.md", content: page("YOLO History", "YOLO was released in 2016.") } }] });
    expect(r.results[0].result.possible_conflicts).toEqual([expect.objectContaining({ page: "yolo-origin.md" })]);
  });

  it("sees, within one batch, the pages the batch wrote or deleted before", async () => {
    const op = (name: string, year: number) => ({ tool: "wiki_write", args: { page: name, content: page(name, `YOLO was released in ${year}.`) } });
    const r = await call("batch", { operations: [
      op("yolo-history.md", 2016),
      op("yolo-survey.md", 2017),
      { tool: "wiki_delete", args: { page: "yolo-origin.md" } },
      op("yolo-notes.md", 2018),
    ] });
    const pagesOf = (i: number) => (r.results[i].result.possible_conflicts ?? []).map((c: { page: string }) => c.page).sort();
    expect(pagesOf(1)).toEqual(["yolo-history.md", "yolo-origin.md"]);
    expect(pagesOf(3)).toEqual(["yolo-history.md", "yolo-survey.md"]);
  });

  it("tells claims about two subjects apart: each is reported, and a decision on one does not settle the other", async () => {
    const platform = (title: string, body: string) => `---\ntitle: ${title}\ntype: concept\ntags: [platform]\nsources: [raw/notes.md]\n---\n${body}`;
    wiki.write("platform-a.md", platform("Platform A", "Service A requires Java 17. Service B requires Java 17."));
    wiki.write("platform-b.md", platform("Platform B", "Service A requires Java 21. Service B requires Java 21."));
    const both = wiki.contradictionState().active;
    expect(both.map((c) => [c.kind, c.claim, c.subject])).toEqual([
      ["version", "requires java ?", "service a"],
      ["version", "requires java ?", "service b"],
    ]);

    // Only Service A disagrees when the decision is made; Service B disagrees afterwards.
    wiki.write("platform-b.md", platform("Platform B", "Service A requires Java 21. Service B requires Java 17."));
    const decided = await call("wiki_admin", { action: "reconcile", page_a: "platform-a.md", page_b: "platform-b.md", winner: "platform-b.md", note: "The 3.0 notes." });
    expect(decided).toMatchObject({ ok: true, reconciled_claims: ["requires java ?"] });
    wiki.write("platform-b.md", platform("Platform B", "Service A requires Java 21. Service B requires Java 21."));
    const state = wiki.contradictionState();
    expect(state.reconciled.map((c) => c.subject)).toEqual(["service a"]);
    expect(state.active.map((c) => c.subject)).toEqual(["service b"]);
  });

  it("is off when lint.checkContradictions is off", async () => {
    wiki.config.lint.checkContradictions = false;
    expect(await write("yolo-history.md", page("YOLO History", "YOLO was released in 2016."))).not.toHaveProperty("possible_conflicts");
  });
});
