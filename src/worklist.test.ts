import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { withPlugins } from "./__tests__/use-plugins.js";
import { rankByCurrency, CURRENCY_FACTORS } from "./search-currency.js";
import type { SearchResult } from "./search.js";

// The suite runs this file twice at once (src/ and dist/): each run needs its own directory.
const BASE = mkdtempSync(join(tmpdir(), "worklist-test-"));
let n = 0;
const fresh = () => Wiki.init(join(BASE, `ws-${++n}`));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const call = async (wiki: Wiki, tool: string, args: Record<string, unknown>) =>
  JSON.parse(await handleTool(wiki, tool, args) as string);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const page = (title: string, body: string, fm = "") =>
  `---\ntitle: ${title}\ntype: concept\n${fm}---\n${body}`;
function replaceRaw(wiki: Wiki, path: string, content: string) {
  rmSync(join(wiki.config.rawDir, path));
  rmSync(join(wiki.config.rawDir, path + ".meta.yaml"));
  wiki.rawAdd(path, { content });
}

describe("wiki_admin worklist", () => {
  it("says so when nothing is due", async () => {
    const wiki = fresh();
    wiki.rawAdd("a.pdf", { content: "a" });
    wiki.write("a.md", page("A", "Text.", "sources: [raw/a.pdf]\n"));
    const list = await call(wiki, "wiki_admin", { action: "worklist" });
    expect(list.summary).toEqual({ rewrite: 0, reconcile: 0, review: 0, parse: 0, ingest: 0, total: 0 });
    expect(list.items).toEqual([]);
    expect(list.evidence).toMatchObject({ confidence: "strong", basis: "deterministic" });
  });

  it("puts drift, contradictions, lapsed reviews and unread files in one list, most urgent first", async () => {
    const wiki = fresh();
    for (const f of ["report.md", "spec.pdf", "gone.pdf", "paper.pdf"]) wiki.rawAdd(f, { content: `content of ${f}` });
    wiki.rawAdd("blog.md", { content: "YOLO was released in 2018." });

    // rewrite: three kinds of drift
    wiki.write("quarterly.md", page("Quarterly", "Revenue summary.", "sources: [raw/report.md]\n"));
    wiki.write("spec-notes.md", page("Spec notes", "What the spec says.", "sources: [raw/spec.pdf]\n"));
    wiki.write("lost.md", page("Lost", "Based on a file that will vanish.", "sources: [raw/gone.pdf]\n"));
    // two pages rest on quarterly.md, one of them a synthesis derived from it
    wiki.write("board-deck.md", page("Board deck", "Uses [[quarterly]].", "sources: [raw/paper.pdf]\n"));
    wiki.write("outlook.md", "---\ntitle: Outlook\ntype: synthesis\nsynthesis: true\nderived_from: [quarterly.md]\n---\nNext year.");
    await wait(5);
    replaceRaw(wiki, "report.md", "new numbers");
    wiki.rawAdd("spec.pdf", { content: "second edition", autoVersion: true });
    rmSync(join(wiki.config.rawDir, "gone.pdf"));

    // reconcile
    wiki.write("yolo-origin.md", page("YOLO Origin", "YOLO was released in 2015.", "tags: [yolo]\nsources: [raw/paper.pdf]\n"));
    wiki.write("yolo-history.md", page("YOLO History", "YOLO was released in 2018.", "tags: [yolo]\nsources: [raw/blog.md]\n"));

    // review: signed off, then rewritten; and one past its date
    wiki.write("policy.md", page("Policy", "Refunds within 14 days.", "sources: [raw/paper.pdf]\n"));
    wiki.verify("policy.md", "human:ana");
    await wait(5);
    wiki.write("policy.md", page("Policy", "Refunds within 30 days.", "sources: [raw/paper.pdf]\n"));
    wiki.write("prices.md", page("Prices", "Price list.", 'sources: [raw/paper.pdf]\nstale_after: "2020-01-01"\n'));
    wiki.write("retired.md", page("Retired", "Old.", 'sources: [raw/paper.pdf]\nstatus: deprecated\nstale_after: "2020-01-01"\n'));

    // ingest: files nobody has read, the newer one first
    wiki.rawAdd("old-memo.txt", { content: "memo" });
    await wait(5);
    wiki.rawAdd("new-memo.txt", { content: "memo 2" });

    const list = await call(wiki, "wiki_admin", { action: "worklist" });
    expect(list.summary).toEqual({ rewrite: 3, reconcile: 1, review: 2, parse: 0, ingest: 2, total: 8 });
    const order = list.items.map((i: { kind: string; page?: string; raw?: string[] }) => `${i.kind} ${i.page ?? "raw/" + i.raw![0]}`);
    expect(order).toEqual([
      "rewrite lost.md",            // the source is gone
      "rewrite quarterly.md",       // the source changed
      "rewrite spec-notes.md",      // a newer version exists
      "reconcile yolo-history.md",
      "review policy.md",           // a human sign-off of an earlier text
      "review prices.md",           // past its stale_after
      "ingest raw/new-memo.txt",
      "ingest raw/old-memo.txt",
    ]);

    const byPage = Object.fromEntries(list.items.filter((i: { page?: string }) => i.page).map((i: { page: string }) => [i.page, i]));
    expect(byPage["quarterly.md"]).toMatchObject({ dependents: 2, raw: ["report.md"], reason: expect.stringContaining("raw/report.md has changed") });
    expect(byPage["spec-notes.md"]).toMatchObject({ raw: ["spec_v2.pdf"], reason: expect.stringContaining("newer version") });
    expect(byPage["lost.md"].reason).toContain("no longer exists");
    expect(byPage["yolo-history.md"]).toMatchObject({ other_page: "yolo-origin.md", reason: expect.stringMatching(/2018.*2015/) });
    expect(byPage["policy.md"].reason).toContain("was human-reviewed before its last change");
    expect(byPage["prices.md"].reason).toContain("past its stale_after");
    // each review item names the step that actually clears it
    expect(byPage["policy.md"].action).toContain("wiki_admin action:verify");
    expect(byPage["policy.md"].action).not.toContain("stale_after");
    expect(byPage["prices.md"].action).toContain("new stale_after");
    expect(byPage["prices.md"].action).not.toContain("verify");
    expect(byPage["retired.md"]).toBeUndefined();
    // the new version of spec.pdf is the reason to rewrite spec-notes.md, not a file to ingest
    expect(order).not.toContain("ingest raw/spec_v2.pdf");
    for (const item of list.items) expect(item.action).toMatch(/\S/);

    // filter and limit
    const onlyReview = await call(wiki, "wiki_admin", { action: "worklist", kind: "review" });
    expect(onlyReview.items.map((i: { page: string }) => i.page)).toEqual(["policy.md", "prices.md"]);
    expect(onlyReview.summary.total).toBe(8);
    const top = await call(wiki, "wiki_admin", { action: "worklist", limit: 2 });
    expect(top.items).toHaveLength(2);
    expect(top.truncated).toBe(true);
    await expect(call(wiki, "wiki_admin", { action: "worklist", kind: "everything" })).rejects.toThrow(/unknown kind/);

    // doing the work takes the item off the list
    wiki.write("quarterly.md", page("Quarterly", "Revenue summary with the new numbers.", "sources: [raw/report.md]\n"));
    wiki.verify("policy.md", "human:ana");
    const after = await call(wiki, "wiki_admin", { action: "worklist" });
    expect(after.summary).toMatchObject({ rewrite: 2, review: 1 });
    wiki.write("prices.md", page("Prices", "Price list.", 'sources: [raw/paper.pdf]\nstale_after: "2099-01-01"\n'));
    expect((await call(wiki, "wiki_admin", { action: "worklist" })).summary.review).toBe(0);
  });

  it("keeps unread files newest first beyond the first hundred", async () => {
    const wiki = fresh();
    const stamp = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    for (let i = 0; i < 120; i++) {
      // names in the opposite order to their age, so sorting by name would be wrong
      const name = `f-${String(999 - i).padStart(3, "0")}.txt`;
      wiki.rawAdd(name, { content: `file ${i}` });
      const meta = join(wiki.config.rawDir, `${name}.meta.yaml`);
      writeFileSync(meta, readFileSync(meta, "utf-8").replace(/downloadedAt: .*/, `downloadedAt: '${stamp(i)}'`));
    }
    const list = await call(wiki, "wiki_admin", { action: "worklist", limit: 200 });
    expect(list.summary.ingest).toBe(120);
    const dates = list.items.map((i: { reason: string; raw: string[] }) => i.raw[0]);
    // newest (i = 119, name f-880) first, oldest (i = 0, name f-999) last
    expect(dates[0]).toBe("f-880.txt");
    expect(dates[119]).toBe("f-999.txt");
    expect(dates).toEqual([...dates].sort());
  });

  it("within a kind, the page more pages rest on comes first", async () => {
    const wiki = fresh();
    wiki.rawAdd("a.md", { content: "a" });
    wiki.rawAdd("b.md", { content: "b" });
    wiki.write("alone.md", page("Alone", "Text.", "sources: [raw/a.md]\n"));
    wiki.write("hub.md", page("Hub", "Text.", "sources: [raw/b.md]\n"));
    for (let i = 0; i < 3; i++) wiki.write(`user-${i}.md`, page(`User ${i}`, "See [[hub]].", "sources: [raw/a.md]\n".replace("a.md", "a.md")));
    replaceRaw(wiki, "b.md", "b changed");
    wiki.write("user-0.md", page("User 0", "See [[hub]].", "sources: [raw/b.md]\n")); // re-sealed against the new b.md
    replaceRaw(wiki, "a.md", "a changed");
    const list = await call(wiki, "wiki_admin", { action: "worklist", kind: "rewrite" });
    expect(list.items[0]).toMatchObject({ page: "hub.md", dependents: 3 });
    expect(list.items.map((i: { page: string }) => i.page)).toContain("alone.md");
  });

  it("raw_ingest names the pages that cite an earlier version of what was just added", async () => {
    const wiki = fresh();
    wiki.rawAdd("spec.pdf", { content: "first edition" });
    wiki.write("spec-notes.md", page("Spec notes", "What the spec says.", "sources: [raw/spec.pdf]\n"));
    await wait(5);
    const added = await call(wiki, "raw_ingest", { mode: "add", filename: "spec.pdf", content: "second edition", auto_version: true });
    expect(added.document.path).toBe("spec_v2.pdf");
    expect(added.affected_pages).toEqual(["spec-notes.md"]);
    expect(added.next).toContain("1 page(s) cite an earlier version");
    const plain = await call(wiki, "raw_ingest", { mode: "add", filename: "other.txt", content: "x" });
    expect(plain).not.toHaveProperty("affected_pages");
  });
});

describe("search ranking by currency", () => {
  const hit = (path: string, score: number): SearchResult => ({ path, score, snippet: "" });

  it("is not an age decay: an old page with nothing against it keeps its place", () => {
    const results = [hit("old.md", 10), hit("new.md", 7)];
    rankByCurrency(results, (p) => ({ changedAt: p === "old.md" ? Date.parse("2020-01-01") : Date.parse("2026-12-01") }));
    expect(results.map((r) => r.path)).toEqual(["old.md", "new.md"]);
    expect(results[0]).not.toHaveProperty("demoted");
  });

  it("lowers a page for stated reasons, by fixed factors, and keeps the match score visible", () => {
    const results = [hit("retired.md", 10), hit("current.md", 6), hit("far.md", 4)];
    rankByCurrency(results, (p) => (p === "retired.md" ? { deprecated: true } : {}));
    expect(results.map((r) => r.path)).toEqual(["current.md", "retired.md", "far.md"]);
    expect(results[1]).toMatchObject({ score: 10 * CURRENCY_FACTORS.deprecated, relevance: 10, demoted: ["deprecated"] });

    // a clearly better match still wins against a merely stale page
    const stale = [hit("stale.md", 10), hit("fresh.md", 5)];
    rankByCurrency(stale, (p) => (p === "stale.md" ? { stale: true } : {}));
    expect(stale.map((r) => r.path)).toEqual(["stale.md", "fresh.md"]);
    expect(stale[0]!.demoted).toEqual(["past its stale_after"]);

    const both = [hit("x.md", 10)];
    rankByCurrency(both, () => ({ stale: true, drifted: true }));
    expect(both[0]!.score).toBeCloseTo(10 * CURRENCY_FACTORS.stale * CURRENCY_FACTORS.drifted);
  });

  it("at an equal match the newer content comes first, and only then", () => {
    const tie = [hit("older.md", 10), hit("newer.md", 9.9), hit("third.md", 5)];
    const when: Record<string, number> = { "older.md": 1000, "newer.md": 2000, "third.md": 3000 };
    rankByCurrency(tie, (p) => ({ changedAt: when[p] }));
    expect(tie.map((r) => r.path)).toEqual(["newer.md", "older.md", "third.md"]);
    expect(tie[0]).toMatchObject({ score: 10, promoted: expect.stringContaining("newer content") });
    expect(tie[0]!.score).toBeGreaterThanOrEqual(tie[1]!.score);

    const apart = [hit("older.md", 10), hit("newer.md", 9)];
    rankByCurrency(apart, (p) => ({ changedAt: when[p] }));
    expect(apart.map((r) => r.path)).toEqual(["older.md", "newer.md"]);

    // a tie of three: the newest comes first whatever order relevance gave them
    const three = [hit("oldest.md", 10), hit("middle.md", 10), hit("newest.md", 10), hit("far.md", 5)];
    const age: Record<string, number> = { "oldest.md": 1, "middle.md": 2, "newest.md": 3, "far.md": 9 };
    rankByCurrency(three, (p) => ({ changedAt: age[p] }));
    expect(three.map((r) => r.path)).toEqual(["newest.md", "middle.md", "oldest.md", "far.md"]);
    expect(three.map((r) => r.score)).toEqual([10, 10, 10, 5]);
    // a chain of small steps is not one tie: 10, 9.8, 9.6 — the third is 4% below the first
    const chain = [hit("a.md", 10), hit("b.md", 9.8), hit("c.md", 9.6)];
    rankByCurrency(chain, (p) => ({ changedAt: { "a.md": 1, "b.md": 2, "c.md": 3 }[p] }));
    expect(chain.map((r) => r.path)).toEqual(["b.md", "a.md", "c.md"]);

    const unknown = [hit("older.md", 10), hit("newer.md", 9.9)];
    rankByCurrency(unknown, (p) => (p === "newer.md" ? { changedAt: 2000 } : {}));
    expect(unknown.map((r) => r.path)).toEqual(["older.md", "newer.md"]); // no date, no claim
  });

  it("wiki_search: a retired page no longer outranks its successor, and says why", async () => {
    const wiki = fresh();
    wiki.rawAdd("p.pdf", { content: "p" });
    wiki.write("refund-policy-2024.md", page("Refund policy 2024", "Refund policy: pangolin refunds within 14 days. Refund policy details for pangolin orders.",
      "sources: [raw/p.pdf]\nstatus: deprecated\nsuperseded_by: /refund-policy.md\n"));
    wiki.write("refund-policy.md", page("Refund policy", "Refund policy: pangolin refunds within 30 days.", "sources: [raw/p.pdf]\n"));
    for (let i = 0; i < 6; i++) wiki.write(`filler-${i}.md`, page(`Filler ${i}`, `Unrelated text number ${i} about gardening.`, "sources: [raw/p.pdf]\n"));
    const r = await call(wiki, "wiki_search", { query: "pangolin refund policy" });
    expect(r.results[0].path).toBe("refund-policy.md");
    const old = r.results.find((x: { path: string }) => x.path === "refund-policy-2024.md");
    expect(old.demoted).toEqual(["deprecated"]);
    expect(old.relevance).toBeGreaterThan(old.score);
    // also when only one result is asked for: the successor is found below the cut
    for (const extra of [{}, { read_top_n: 1 }]) {
      const one = await call(wiki, "wiki_search", { query: "pangolin refund policy", limit: 1, ...extra });
      expect(one.results).toHaveLength(1);
      expect(one.results[0].path).toBe("refund-policy.md");
    }
  });

  it("wiki_search: of two equal matches the one rewritten later comes first", async () => {
    const wiki = fresh();
    wiki.rawAdd("p.pdf", { content: "p" });
    wiki.write("notes-a.md", page("Notes", "Pangolin scales are keratin.", "sources: [raw/p.pdf]\n"));
    await wait(10);
    wiki.write("notes-b.md", page("Notes", "Pangolin scales are keratin.", "sources: [raw/p.pdf]\n"));
    for (let i = 0; i < 6; i++) wiki.write(`filler-${i}.md`, page(`Filler ${i}`, `Unrelated text number ${i} about gardening.`, "sources: [raw/p.pdf]\n"));
    const first = await call(wiki, "wiki_search", { query: "pangolin keratin" });
    expect(first.results[0].path).toBe("notes-b.md");
    await wait(10);
    wiki.write("notes-a.md", page("Notes", "Pangolin scales are keratin!", "sources: [raw/p.pdf]\n"));
    const second = await call(wiki, "wiki_search", { query: "pangolin keratin" });
    expect(second.results[0].path).toBe("notes-a.md");
  });
});

/** Files in raw/ never change through the tools; a tool that keeps raw/ in step with a
 *  repository may rewrite one, and its sidecar's hash with it. */
function rewriteRaw(wiki: Wiki, name: string, content: string): void {
  const file = join(wiki.config.rawDir, name);
  writeFileSync(file, content);
  const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
  writeFileSync(`${file}.meta.yaml`, readFileSync(`${file}.meta.yaml`, "utf-8").replace(/^sha256: .*$/m, `sha256: ${sha}`));
}

describe("wiki_admin worklist: code to parse", () => {
  const program = (moves: string) => [
    "       IDENTIFICATION DIVISION.",
    "       PROGRAM-ID. ORDERS.",
    "       DATA DIVISION.",
    "       WORKING-STORAGE SECTION.",
    "       01 WS-COUNT PIC 9(4) VALUE 0.",
    "       PROCEDURE DIVISION.",
    `           MOVE ${moves} TO WS-COUNT.`,
    "           STOP RUN.",
  ].join("\n");

  it("asks to parse a code file never parsed, and again when a newer version arrives, not to read and rewrite it", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: program("1") });
      wiki.rawAdd("notes.md", { content: "Orders are counted nightly." });
      const first = await call(wiki, "wiki_admin", { action: "worklist" });
      expect(first.summary).toMatchObject({ parse: 1, ingest: 1 });
      expect(first.items[0]).toEqual({
        kind: "parse",
        priority: 100,
        raw: ["ORDERS.cbl"],
        reason: "raw/ORDERS.cbl is COBOL source and has not been parsed.",
        action: 'code_parse path:"ORDERS.cbl": it parses the file, writes the pages generated from it and rebuilds the cobol graph.',
      });
      expect(first.items[1]).toMatchObject({ kind: "ingest", raw: ["notes.md"] });

      await call(wiki, "code_parse", { path: "ORDERS.cbl" });
      // A page written by hand from the program, beside the generated ones.
      wiki.write("order-count.md", page("Order Count", "The program counts orders.", "sources: [raw/ORDERS.cbl]\n"));
      const parsed = await call(wiki, "wiki_admin", { action: "worklist" });
      expect(parsed.summary).toMatchObject({ parse: 0, rewrite: 0 });

      wiki.rawAdd("ORDERS_v2.cbl", { content: program("2") });
      const newer = await call(wiki, "wiki_admin", { action: "worklist" });
      const parse = newer.items.filter((i: { kind: string }) => i.kind === "parse");
      expect(parse).toHaveLength(1);
      expect(parse[0]).toMatchObject({
        raw: ["ORDERS_v2.cbl"],
        reason: "raw/ORDERS_v2.cbl is a newer version of raw/ORDERS.cbl, the version parsed: the pages generated from it, the graph and the lineage describe the earlier one.",
      });
      expect(parse[0].priority).toBeGreaterThanOrEqual(310);
      expect(parse[0].dependents).toBeGreaterThan(1); // the generated pages and the hand-written one
      // The generated pages are the parse item's; the hand-written page is still to rewrite.
      const rewrites = newer.items.filter((i: { kind: string }) => i.kind === "rewrite").map((i: { page: string }) => i.page);
      expect(rewrites).toEqual(["order-count.md"]);
      expect(newer.items.some((i: { kind: string; raw?: string[] }) => i.kind === "ingest" && i.raw?.[0] === "ORDERS_v2.cbl")).toBe(false);

      await call(wiki, "code_parse", { path: "ORDERS_v2.cbl" });
      const after = await call(wiki, "wiki_admin", { action: "worklist" });
      expect(after.summary.parse).toBe(0);
      expect(after.items.filter((i: { kind: string }) => i.kind === "rewrite").map((i: { page: string }) => i.page)).toEqual(["order-count.md"]);
      expect((await call(wiki, "wiki_admin", { action: "worklist", kind: "parse" })).items).toEqual([]);
    }, "cobol");
  });

  it("asks to parse again a parsed file that changed on disk", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: program("1") });
      await call(wiki, "code_parse", { path: "ORDERS.cbl" });
      wiki.write("order-count.md", page("Order Count", "The program counts orders.", "sources: [raw/ORDERS.cbl]\n"));
      expect((await call(wiki, "wiki_admin", { action: "worklist" })).summary).toMatchObject({ parse: 0, rewrite: 0 });

      rewriteRaw(wiki, "ORDERS.cbl", program("3"));
      const list = await call(wiki, "wiki_admin", { action: "worklist" });
      const parse = list.items.filter((i: { kind: string }) => i.kind === "parse");
      expect(parse).toHaveLength(1);
      expect(parse[0]).toMatchObject({
        raw: ["ORDERS.cbl"],
        reason: "raw/ORDERS.cbl changed after it was parsed: the pages generated from it, the graph and the lineage describe it as it was.",
      });
      expect(parse[0].priority).toBeGreaterThanOrEqual(320);
      expect(list.items.filter((i: { kind: string }) => i.kind === "rewrite").map((i: { page: string }) => i.page)).toEqual(["order-count.md"]);

      await call(wiki, "code_parse", { path: "ORDERS.cbl" });
      const after = await call(wiki, "wiki_admin", { action: "worklist" });
      expect(after.summary.parse).toBe(0);
      expect(after.items.filter((i: { kind: string }) => i.kind === "rewrite").map((i: { page: string }) => i.page)).toEqual(["order-count.md"]);
    }, "cobol");
  });

  it("lists a generated page that parsing no longer writes, once the file is parsed as it is", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: program("1") });
      await call(wiki, "code_parse", { path: "ORDERS.cbl" });
      expect(wiki.read("cobol/programs/orders.md")).not.toBeNull();

      // The program is renamed in the file: its page is now another one.
      rewriteRaw(wiki, "ORDERS.cbl", program("1").replace("PROGRAM-ID. ORDERS.", "PROGRAM-ID. ORDERTOT."));
      expect((await call(wiki, "wiki_admin", { action: "worklist", kind: "parse" })).items).toHaveLength(1);

      await call(wiki, "code_parse", { path: "ORDERS.cbl" });
      expect(wiki.read("cobol/programs/ordertot.md")).not.toBeNull();
      const after = await call(wiki, "wiki_admin", { action: "worklist" });
      expect(after.summary.parse).toBe(0);
      const rewrites = after.items.filter((i: { kind: string }) => i.kind === "rewrite").map((i: { page: string }) => i.page);
      expect(rewrites).toContain("cobol/programs/orders.md");
      expect(rewrites).not.toContain("cobol/programs/ordertot.md");
    }, "cobol");
  });

  it("lists a code file as one to read when no language plugin is on", async () => {
    const wiki = fresh();
    wiki.rawAdd("ORDERS.cbl", { content: program("1") });
    const list = await call(wiki, "wiki_admin", { action: "worklist" });
    expect(list.summary).toMatchObject({ parse: 0, ingest: 1 });
  });
});
