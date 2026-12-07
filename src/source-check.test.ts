/**
 * The source check in the wiki (docs/source-check.md): what a page says against the raw
 * files it cites, in the wiki_write result, search, the worklist and lint. What the check
 * finds in a text is measured by src/__tests__/source-check-set.test.ts; this file is
 * about where its findings go.
 */

import { describe, it, expect, afterAll } from "vitest";
import AdmZip from "adm-zip";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wiki, SOURCE_CHECK_INDEX_FILE, SOURCE_TEXT_CACHE_DIR } from "./wiki.js";
import { handleTool } from "./server.js";
import { htmlProse, tableAsText } from "./source-check.js";

const BASE = mkdtempSync(join(tmpdir(), "source-check-test-"));
let n = 0;
const fresh = () => Wiki.init(join(BASE, `ws-${++n}`));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const call = async (wiki: Wiki, tool: string, args: Record<string, unknown>) =>
  JSON.parse(await handleTool(wiki, tool, args) as string);
const page = (title: string, body: string, fm = "") => `---\ntitle: ${title}\ntype: concept\n${fm}---\n${body}`;
const write = (wiki: Wiki, path: string, content: string) => call(wiki, "wiki_write", { page: path, content });
const index = (wiki: Wiki) => JSON.parse(readFileSync(join(wiki.config.workspace, SOURCE_CHECK_INDEX_FILE), "utf-8"));

/** An .xlsx file with one sheet of inline-string rows. */
function workbook(rows: string[][]): Buffer {
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const RELS_NS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
  const zip = new AdmZip();
  const add = (name: string, text: string) => zip.addFile(name, Buffer.from(text, "utf-8"));
  const cells = rows.map((row, r) =>
    `<row r="${r + 1}">${row.map((v, c) => `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join("")}</row>`).join("");
  add("_rels/.rels", `<Relationships ${RELS_NS}><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  add("xl/_rels/workbook.xml.rels", `<Relationships ${RELS_NS}><Relationship Id="rId10" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  add("xl/workbook.xml", `<workbook ${NS}><sheets><sheet name="Limits" sheetId="1" r:id="rId10"/></sheets></workbook>`);
  add("xl/worksheets/sheet1.xml", `<worksheet ${NS}><sheetData>${cells}</sheetData></worksheet>`);
  return zip.toBuffer();
}

describe("source check in the wiki", () => {
  it("lists mismatches and values from nowhere in the wiki_write result, and nothing when the page agrees", async () => {
    const wiki = fresh();
    wiki.rawAdd("limits.md", { content: "# Limits\nUploads larger than 50 MB are refused. Kestrel was launched in 2018.\n" });
    const wrong = await write(wiki, "upload-limit.md", page("Upload Limit",
      "Uploads larger than 100 MB are refused. The limit was set after 3 outages.", "sources: [raw/limits.md]\n"));
    expect(wrong.ok).toBe(true);
    expect(wrong.source_mismatches).toEqual([{
      claim: "uploads larger than ? bytes are refused",
      kind: "number",
      page_says: "Uploads larger than 100 MB are refused",
      source: "raw/limits.md",
      source_says: "Uploads larger than 50 MB are refused",
    }]);
    expect(wrong).not.toHaveProperty("not_in_sources"); // "3 outages" is a count, not a measure
    expect(wrong.next).toMatch(/otherwise than a source it cites/);

    const dated = await write(wiki, "kestrel.md", page("Kestrel", "Kestrel was launched in 2017.", "sources: [raw/limits.md]\n"));
    expect(dated.source_mismatches).toMatchObject([{ kind: "date", page_says: "Kestrel was launched in 2017", source_says: "Kestrel was launched in 2018" }]);

    const vague = await write(wiki, "upload-speed.md", page("Upload Speed", "An upload of 50 MB takes 20 seconds.", "sources: [raw/limits.md]\n"));
    expect(vague).not.toHaveProperty("source_mismatches");
    expect(vague.not_in_sources).toEqual([{ kind: "number", value: "20 seconds", page_says: "An upload of 50 MB takes 20 seconds" }]);
    expect(vague.next).toMatch(/in none of its sources/);

    const right = await write(wiki, "upload-limit.md", page("Upload Limit", "Uploads larger than 50 MB are refused.", "sources: [raw/limits.md]\n"));
    expect(right).not.toHaveProperty("source_mismatches");
    expect(right).not.toHaveProperty("not_in_sources");
    expect(right).not.toHaveProperty("next");
    // the index follows each write: the corrected page is gone from it, the others are in it
    expect(Object.keys(index(wiki).pages).sort()).toEqual(["kestrel.md", "upload-speed.md"]);
  });

  it("adds its sentence to the one possible_conflicts sets", async () => {
    const wiki = fresh();
    wiki.rawAdd("a.md", { content: "Kestrel was launched in 2018." });
    await write(wiki, "kestrel.md", page("Kestrel", "Kestrel was launched in 2018.", "tags: [kestrel]\nsources: [raw/a.md]\n"));
    const r = await write(wiki, "history.md", page("History", "Kestrel was launched in 2016.", "tags: [kestrel]\nsources: [raw/a.md]\n"));
    expect(r.possible_conflicts).toHaveLength(1);
    expect(r.source_mismatches).toHaveLength(1);
    expect(r.next).toMatch(/disagrees with 1 other page.*otherwise than a source it cites/s);
  });

  it("downgrades a search hit whose page says otherwise than its source", async () => {
    const wiki = fresh();
    wiki.rawAdd("limits.md", { content: "Uploads larger than 50 MB are refused." });
    await write(wiki, "upload-limit.md", page("Upload Limit", "Zebrafish uploads. Uploads larger than 100 MB are refused.", "sources: [raw/limits.md]\n"));
    const r = await call(wiki, "wiki_search", { query: "zebrafish" });
    expect(r.evidence.confidence).toBe("weak");
    expect(r.evidence.rationale).toContain('Source mismatch: wiki/upload-limit.md says "Uploads larger than 100 MB are refused", raw/limits.md says "Uploads larger than 50 MB are refused"');

    await write(wiki, "upload-limit.md", page("Upload Limit", "Zebrafish uploads. Uploads larger than 50 MB are refused.", "sources: [raw/limits.md]\n"));
    const after = await call(wiki, "wiki_search", { query: "zebrafish" });
    expect(after.evidence.confidence).toBe("strong");
    expect(after.evidence.rationale).not.toContain("Source mismatch");
  });

  it("puts a mismatch on the worklist as a rewrite, and a value from nowhere as a review a sign-off clears", async () => {
    const wiki = fresh();
    wiki.rawAdd("limits.md", { content: "Uploads larger than 50 MB are refused." });
    wiki.write("upload-limit.md", page("Upload Limit", "Uploads larger than 100 MB are refused.", "sources: [raw/limits.md]\n"));
    wiki.write("upload-speed.md", page("Upload Speed", "An upload of 50 MB takes 20 seconds.", "sources: [raw/limits.md]\n"));
    const list = await call(wiki, "wiki_admin", { action: "worklist" });
    expect(list.summary).toMatchObject({ rewrite: 1, review: 1 });
    const byPage = Object.fromEntries(list.items.map((i: { page: string }) => [i.page, i]));
    expect(byPage["upload-limit.md"]).toMatchObject({
      kind: "rewrite",
      raw: ["limits.md"],
      reason: 'The page says "Uploads larger than 100 MB are refused" where raw/limits.md says "Uploads larger than 50 MB are refused".',
    });
    expect(byPage["upload-speed.md"]).toMatchObject({ kind: "review", reason: expect.stringContaining("states 20 seconds, which none of its sources contains") });
    expect(byPage["upload-speed.md"].action).toContain("wiki_admin action:verify");

    wiki.verify("upload-speed.md", "human:dana");
    expect((await call(wiki, "wiki_admin", { action: "worklist" })).summary).toMatchObject({ rewrite: 1, review: 0 });
  });

  it("merges a mismatch into the rewrite item of a page whose source also drifted", async () => {
    const wiki = fresh();
    wiki.rawAdd("limits.md", { content: "Uploads larger than 50 MB are refused." });
    wiki.rawAdd("plans.md", { content: "Plans change." });
    wiki.write("upload-limit.md", page("Upload Limit", "Uploads larger than 100 MB are refused.", "sources: [raw/limits.md, raw/plans.md]\n"));
    rmSync(join(wiki.config.rawDir, "plans.md"));
    const list = await call(wiki, "wiki_admin", { action: "worklist", kind: "rewrite" });
    expect(list.items).toHaveLength(1);
    expect(list.items[0].reason).toMatch(/raw\/plans\.md no longer exists; the page says "Uploads larger than 100 MB/);
    expect(list.items[0].raw.sort()).toEqual(["limits.md", "plans.md"]);
  });

  it("lint reports a mismatch as a warning and values from nowhere as info, unless check_sources is off", async () => {
    const wiki = fresh();
    wiki.rawAdd("limits.md", { content: "Uploads larger than 50 MB are refused." });
    wiki.write("upload-limit.md", page("Upload Limit", "Uploads larger than 100 MB are refused. Uploads resume after 2 hours.", "sources: [raw/limits.md]\n"));
    const report = await call(wiki, "wiki_admin", { action: "lint" });
    const mine = report.issues.filter((i: { category: string }) => i.category === "source-mismatch" || i.category === "not-in-sources");
    expect(mine).toEqual([
      expect.objectContaining({ severity: "warning", category: "source-mismatch", page: "upload-limit.md", message: expect.stringContaining('but raw/limits.md, which it cites, says "Uploads larger than 50 MB are refused"') }),
      expect.objectContaining({ severity: "info", category: "not-in-sources", page: "upload-limit.md", message: expect.stringContaining('2 hours ("Uploads resume after 2 hours")') }),
    ]);

    wiki.config.lint.checkSources = false;
    const off = wiki.lint();
    expect(off.issues.some((i) => i.category === "source-mismatch" || i.category === "not-in-sources")).toBe(false);
    expect(index(wiki).pages).toEqual({});
  });

  it("does not report a value from nowhere on a page that also cites something it could not read, nor on a synthesis", async () => {
    const wiki = fresh();
    wiki.rawAdd("limits.md", { content: "Uploads larger than 50 MB are refused." });
    const url = await write(wiki, "a.md", page("A", "Uploads larger than 100 MB are refused. Retries wait 30 seconds.",
      "sources: [raw/limits.md, https://example.com/limits]\n"));
    expect(url.source_mismatches).toHaveLength(1); // what the readable source says still counts
    expect(url).not.toHaveProperty("not_in_sources");
    const synthesis = await write(wiki, "b.md", "---\ntitle: B\ntype: synthesis\nsynthesis: true\nsources: [raw/limits.md]\n---\nRetries wait 30 seconds.");
    expect(synthesis).not.toHaveProperty("not_in_sources");
  });

  it("counts a document with no text to extract (a scanned PDF) as unread", async () => {
    const wiki = fresh();
    wiki.rawAdd("limits.md", { content: "Uploads larger than 50 MB are refused." });
    const [scan] = [wiki.rawAdd("scan.pdf", { content: "%PDF-1.4 scanned pages, no text layer" })].flat();
    // What extraction keeps for a PDF of pictures: nothing.
    const cache = join(wiki.config.workspace, SOURCE_TEXT_CACHE_DIR);
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, `${scan!.sha256}.txt`), "\n  \n");
    const r = await write(wiki, "a.md", page("A", "Uploads larger than 50 MB are refused. Retries wait 30 seconds.",
      "sources: [raw/limits.md, raw/scan.pdf]\n"));
    expect(r).not.toHaveProperty("not_in_sources"); // the 30 seconds may be in the scan
    expect(wiki.checkPageSources("a.md", wiki.read("a.md")!)).toEqual({ mismatches: [], notInSources: [], unchecked: ["raw/scan.pdf"] });
    expect(readFileSync(join(cache, `${scan!.sha256}.txt`), "utf-8")).toBe("\n  \n"); // kept, not extracted again
  });

  it("reads a long text source only up to the limit, and reads all of one whose characters take more bytes", async () => {
    const wiki = fresh();
    // 600 000 characters, past the 512 Ki the check reads: what the end says is not read.
    const filler = "Nightly jobs ran. ".repeat(600_000 / 18);
    wiki.rawAdd("upload.log", { content: `Uploads larger than 50 MB are refused.\n${filler}\nRetries wait 30 seconds.\n` });
    const long = wiki.sourceText("raw/upload.log")!;
    expect(long.complete).toBe(false);
    expect(long.text).toHaveLength(512 * 1024);
    const r = await write(wiki, "a.md", page("A", "Uploads larger than 100 MB are refused. Retries wait 45 seconds.", "sources: [raw/upload.log]\n"));
    expect(r.source_mismatches).toMatchObject([{ source_says: "Uploads larger than 50 MB are refused" }]); // the start is read
    expect(r).not.toHaveProperty("not_in_sources"); // the 45 seconds may be past where it stopped

    // 400 000 characters of three bytes each: over the limit in bytes, under it in characters.
    const wide = "夜间任务运行。".repeat(400_000 / 7);
    wiki.rawAdd("wide.txt", { content: `${wide}\nRetries wait 30 seconds.\n` });
    const all = wiki.sourceText("raw/wide.txt")!;
    expect(all.complete).toBe(true);
    expect(all.text.endsWith("Retries wait 30 seconds.\n")).toBe(true);
    const end = await write(wiki, "b.md", page("B", "Retries wait 45 seconds.", "sources: [raw/wide.txt]\n"));
    expect(end.source_mismatches).toMatchObject([{ source_says: "Retries wait 30 seconds" }]);
  });

  it("skips pages it does not judge: generated from code, reconciliation pages, pages with no readable source", async () => {
    const wiki = fresh();
    wiki.rawAdd("limits.md", { content: "Uploads larger than 50 MB are refused." });
    wiki.rawAdd("diagram.png", { content: "not really a picture" });
    const code = await write(wiki, "a.md", "---\ntitle: A\ntype: code\nsources: [raw/limits.md]\n---\nUploads larger than 100 MB are refused.");
    expect(code).not.toHaveProperty("source_mismatches");
    const picture = await write(wiki, "b.md", page("B", "The diagram shows 3 hours.", "sources: [raw/diagram.png]\n"));
    expect(picture).not.toHaveProperty("not_in_sources");
    expect(wiki.checkPageSources("b.md", wiki.read("b.md")!)).toEqual({ mismatches: [], notInSources: [], unchecked: ["raw/diagram.png"] });
  });

  it("reads a cited spreadsheet from the text kept for it, and rebuild drops text no page needs", async () => {
    const wiki = fresh();
    const file = join(wiki.config.workspace, "limits.xlsx");
    writeFileSync(file, workbook([["Plan", "Rule"], ["Free", "Uploads larger than 50 MB are refused."]]));
    wiki.rawAdd("limits.xlsx", { sourcePath: file });
    const r = await write(wiki, "upload-limit.md", page("Upload Limit", "Uploads larger than 100 MB are refused.", "sources: [raw/limits.xlsx]\n"));
    expect(r.source_mismatches).toMatchObject([{ source: "raw/limits.xlsx", source_says: expect.stringContaining("50 MB") }]);
    const cache = join(wiki.config.workspace, SOURCE_TEXT_CACHE_DIR);
    expect(readdirSync(cache).filter((f) => f.endsWith(".txt"))).toHaveLength(1);
    expect(readFileSync(join(cache, ".gitignore"), "utf-8")).toBe("*\n");

    // lint, which cannot wait for an extraction, reads the kept text
    expect(wiki.lint().issues.some((i) => i.category === "source-mismatch")).toBe(true);

    // The text kept is that of the file's bytes, not of the hash its sidecar recorded.
    const raw = join(wiki.config.rawDir, "limits.xlsx");
    chmodSync(raw, 0o644);
    writeFileSync(raw, workbook([["Plan", "Rule"], ["Free", "Uploads larger than 100 MB are refused."]]));
    await wiki.prepareSourceTexts([wiki.read("upload-limit.md")!]);
    expect(wiki.checkPageSources("upload-limit.md", wiki.read("upload-limit.md")!)?.mismatches).toEqual([]);
    expect(readdirSync(cache).filter((f) => f.endsWith(".txt"))).toHaveLength(2);

    await call(wiki, "wiki_delete", { page: "upload-limit.md" });
    expect(index(wiki).pages).toEqual({});
    await call(wiki, "wiki_admin", { action: "rebuild" });
    expect(readdirSync(cache).filter((f) => f.endsWith(".txt"))).toEqual([]);
  });

  it("reads a table cell by cell, each sheet as a heading", () => {
    const csv = '--- Sheet: Aero 4 ---\nModel,Charging\n"Aero 4, black","Charging to full takes 55 minutes, says ""QA"""\n\n--- Sheet: Notes ---\n"two\nlines",x';
    expect(tableAsText(csv)).toBe([
      "# Aero 4", "Model", "Charging", "Aero 4, black", 'Charging to full takes 55 minutes, says "QA"', "# Notes", "two\nlines", "x",
    ].join("\n\n"));
  });

  it("reads an HTML source as prose: blocks as sentences, headings as headings, inline markup out", () => {
    expect(htmlProse([
      "<html><head><title>Backups</title><style>p { color: red }</style></head><body>",
      "<h2>On&nbsp;weekdays</h2><p>Snapshots are kept for <b>30</b> days.</p><!-- old: 14 -->",
      "<ul><li>Runs at <code>02:00</code></li><li>Fish &amp; chips</li></ul>",
      '<ac:structured-macro ac:name="info"><ac:rich-text-body>Retries&#160;wait 5 minutes.</ac:rich-text-body></ac:structured-macro>',
      "<script>var kept = 7;</script></body></html>",
    ].join(""))).toBe([
      "Backups", "## On weekdays", "Snapshots are kept for 30 days.", "Runs at `02:00`", "Fish & chips", "Retries wait 5 minutes.",
    ].join("\n\n"));
  });

  it("compares a page with what an HTML source says, not with its markup", async () => {
    const wiki = fresh();
    wiki.rawAdd("backups.html", { content: "<h1>Backups</h1><p>Snapshots are kept for <strong>30 days</strong>.</p>" });
    const r = await write(wiki, "backups.md", page("Backups", "Snapshots are kept for 14 days.", "sources: [raw/backups.html]\n"));
    expect(r.source_mismatches).toMatchObject([{ page_says: "Snapshots are kept for 14 days", source_says: "Snapshots are kept for 30 days" }]);
    const right = await write(wiki, "backups.md", page("Backups", "Snapshots are kept for 30 days.", "sources: [raw/backups.html]\n"));
    expect(right).not.toHaveProperty("source_mismatches");
    expect(right).not.toHaveProperty("not_in_sources");
  });

  it("a new workspace ignores the index and the kept text", () => {
    const wiki = fresh();
    const ignored = readFileSync(join(wiki.config.configRoot, ".gitignore"), "utf-8");
    expect(ignored).toContain(".source-check-index.json");
    expect(ignored).toContain(".source-text-cache/");
    expect(existsSync(join(wiki.config.workspace, SOURCE_CHECK_INDEX_FILE))).toBe(false);
  });
});
