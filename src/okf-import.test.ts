import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { withPlugins } from "./__tests__/use-plugins.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import AdmZip from "adm-zip";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { checkOkfBundle, importOkfBundle, readFrontmatter } from "./okf-import.js";

// The suite runs this file twice at once (src/ and dist/): each run needs its own directory.
const BASE = mkdtempSync(join(tmpdir(), "okf-import-test-"));
const BUNDLE = join(BASE, "bundle");
const WS = join(BASE, "workspace");

// A conformant OKF v0.3 bundle, small but with every kind of file.
const GOOD: Record<string, string> = {
  "index.md": [
    "---", 'okf_version: "0.3"', "title: Zebra Retail",
    "description: Tables and metrics for Zebra Retail.", "license: CC-BY-4.0", "x-zebra-owner: team:finance", "---", "",
    "# Subdirectories", "", "* [tables](tables/index.md) - Warehouse tables.", "* [metrics](metrics/index.md) - Headline numbers.", "",
  ].join("\n"),
  "log.md": "# Directory Update Log\n\n## 2026-11-20\n* **Creation**: Added [Gross margin](metrics/gross-margin.md).\n\n## 2026-11-01\n* **Initialization**: Created the bundle.\n",
  "tables/index.md": "# Tables\n\n* [Orders](orders.md) - One row per order.\n",
  "metrics/index.md": "# Metrics\n\n* [Gross margin](gross-margin.md) - Revenue minus cost of goods.\n",
  "metrics/log.md": "# Metrics Log\n\n## 2026-11-20\n* **Creation**: Added [Gross margin](gross-margin.md).\n",
  "tables/orders.md": [
    "---", "type: BigQuery Table", "title: Orders", "resource: bigquery://zebra.sales.orders",
    "sources:", "  - { id: dbt, resource: https://example.com/dbt/orders, usage_count: 1200 }",
    'generated: { by: reference_agent/gemini-2.5-pro, at: "2026-11-01T00:00:00Z" }', "---",
    "The orders table. Margin is defined in [gross margin](../metrics/gross-margin.md).", "",
  ].join("\n"),
  "metrics/gross-margin.md": [
    "---", "type: Metric", "title: Gross margin",
    "sources:", "  - { resource: /tables/orders.md }",
    'generated: { by: reference_agent/gemini-2.5-pro, at: "2026-11-01T00:00:00Z" }',
    "verified:", '  - { by: "human:ana", at: "2026-11-10T09:00:00Z" }', "status: stable", "---",
    "Zebrafish gross margin is revenue minus cost of goods, from the [orders table](/tables/orders.md).", "",
  ].join("\n"),
  "README.md": "# About this bundle\n\nNot a concept: no frontmatter.\n",
  "viz.html": "<html><body>graph</body></html>\n",
  "references/attesters/sql-equality.py": "def attest(receipt):\n    return {'ok': True}\n",
};

function writeTree(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}
const codes = (findings: Array<{ code: string; level: string }>, level?: string) =>
  findings.filter((f) => !level || f.level === level).map((f) => f.code).sort();

beforeEach(() => {
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(BASE, { recursive: true });
});
afterEach(() => rmSync(BASE, { recursive: true, force: true }));

describe("readFrontmatter", () => {
  it("tells absent, ok, duplicate and invalid apart", () => {
    expect(readFrontmatter("# Just a heading\n")).toEqual({ state: "absent" });
    expect(readFrontmatter("﻿---\r\ntype: Metric\r\n---\r\nbody")).toEqual({ state: "ok", data: { type: "Metric" } });
    expect(readFrontmatter("---\n---\nbody")).toEqual({ state: "ok", data: {} });
    expect(readFrontmatter("---\ntype: a\ntitle: x\ntype: b\n---\n")).toMatchObject({ state: "duplicate", key: "type", line: 4 });
    expect(readFrontmatter("---\n- a\n- b\n---\n")).toMatchObject({ state: "invalid", reason: "frontmatter is not a YAML mapping" });
    expect(readFrontmatter("---\ntype: [unclosed\n---\n")).toMatchObject({ state: "invalid" });
    expect(readFrontmatter("---\ntype: Metric\nno closing line\n")).toMatchObject({ state: "invalid", reason: "the closing --- line is missing" });
    // a horizontal rule further down is not a frontmatter block
    expect(readFrontmatter("Intro\n\n---\n\nMore\n")).toEqual({ state: "absent" });
  });
});

describe("checkOkfBundle", () => {
  it("accepts a conformant bundle and sorts its files", () => {
    writeTree(BUNDLE, GOOD);
    const c = checkOkfBundle(BUNDLE);
    expect(c.conformant).toBe(true);
    expect(c).toMatchObject({ okfVersion: "0.3", title: "Zebra Retail", license: "CC-BY-4.0" });
    expect(c.concepts).toEqual(["metrics/gross-margin.md", "tables/orders.md"]);
    expect(c.otherMarkdown).toEqual(["README.md"]);
    expect(c.reserved.sort()).toEqual(["index.md", "log.md", "metrics/index.md", "metrics/log.md", "tables/index.md"]);
    expect(c.assets.sort()).toEqual(["references/attesters/sql-equality.py", "viz.html"]);
    expect(codes(c.findings, "error")).toEqual([]);
    expect(codes(c.findings)).toEqual(["W120"]); // README.md is not a concept
  });

  it("reports each conformance failure with the rule it breaks", () => {
    writeTree(BUNDLE, {
      ...GOOD,
      "tables/index.md": "---\ntitle: Tables\n---\n# Tables\n",
      "metrics/log.md": "---\ntitle: Log\n---\n# Log\n\n## 20 November 2026\n* entry\n",
      "tables/dup.md": "---\ntype: Table\ntitle: a\ntitle: b\n---\nbody\n",
      "tables/list.md": "---\n- not\n- a mapping\n---\nbody\n",
      "tables/open.md": "---\ntype: Table\nnever closed\n",
    });
    const c = checkOkfBundle(BUNDLE);
    expect(c.conformant).toBe(false);
    const errors = c.findings.filter((f) => f.level === "error");
    expect(errors.map((f) => [f.code, f.path, f.line]).sort()).toEqual([
      ["E002", "tables/list.md", 1],
      ["E002", "tables/open.md", 1],
      ["E004", "tables/index.md", 1],
      ["E005", "metrics/log.md", 6],
      ["E006", "metrics/log.md", 1],
      ["E007", "tables/dup.md", 4],
    ]);
    expect(errors.find((f) => f.code === "E005")!.message).toContain("YYYY-MM-DD (§9); found '20 November 2026'");
    expect(errors.find((f) => f.code === "E007")!.message).toContain("repeats the key 'title'");
  });

  it("warns about values a consumer would ignore, without failing the bundle", () => {
    writeTree(BUNDLE, {
      "index.md": "# No frontmatter here\n",
      "a.md": [
        "---", "type: Metric",
        "sources:", "  - { title: no resource }", "  - { resource: https://example.com/ok }",
        "verified:", "  - { by: human:ana }", '  - { by: human:bo, at: "2026-11-10T09:00:00Z" }',
        "status: archived", "stale_after: next quarter", "superseded_by: /b.md", "---", "body", "",
      ].join("\n"),
      "b.md": "---\ntype: Metric\nstatus: deprecated\nsuperseded_by: /missing.md\nstale_after: \"2020-01-01\"\n---\nbody\n",
      "c.md": "---\ntitle: no type\n---\nbody\n",
      "d.md": "---\ntype: Metric\nstatus: deprecated\nsuperseded_by: ../outside.md\n---\nbody\n",
    });
    const c = checkOkfBundle(BUNDLE);
    expect(c.conformant).toBe(true);
    expect(c.concepts).toEqual(["a.md", "b.md", "d.md"]);
    expect(c.findings.map((f) => `${f.code} ${f.path}`).sort()).toEqual([
      "I201 b.md", "W101 a.md", "W104 a.md", "W105 a.md", "W106 a.md", "W116 b.md", "W116 d.md", "W120 c.md", "W123 a.md", "W125 index.md",
    ]);
  });

  it("leaves dot-paths and symbolic links out of the bundle", (ctx) => {
    writeTree(BUNDLE, { ...GOOD, ".git/config": "[core]\n", ".hidden.md": "---\ntype: X\n---\n", "tables/.draft.md": "x" });
    writeFileSync(join(BASE, "secret.md"), "---\ntype: Secret\n---\noutside the bundle\n");
    try {
      symlinkSync(join(BASE, "secret.md"), join(BUNDLE, "tables", "linked.md"));
    } catch (e) {
      // Windows refuses file links without admin rights or Developer Mode.
      if ((e as NodeJS.ErrnoException).code === "EPERM") return ctx.skip();
      throw e;
    }
    symlinkSync(BASE, join(BUNDLE, "up"), "junction");
    const c = checkOkfBundle(BUNDLE);
    expect(c.conformant).toBe(true);
    expect(c.concepts).toEqual(["metrics/gross-margin.md", "tables/orders.md"]);
    expect(c.skipped.map((s) => s.path).sort()).toEqual([".git", ".hidden.md", "tables/.draft.md", "tables/linked.md", "up"]);
    expect(c.skipped.find((s) => s.path === "tables/linked.md")!.reason).toMatch(/symbolic link/);
  });

  it("steps into the single folder an archive wraps a bundle in, and notes a missing root index and other versions", () => {
    writeTree(join(BUNDLE, "zebra-retail-main"), GOOD);
    expect(checkOkfBundle(BUNDLE).root).toBe(join(BUNDLE, "zebra-retail-main"));
    rmSync(BUNDLE, { recursive: true, force: true });
    writeTree(BUNDLE, { "a.md": "---\ntype: Metric\n---\nbody\n" });
    expect(codes(checkOkfBundle(BUNDLE).findings)).toEqual(["W125"]);
    // a single folder without a root index.md below it is part of the bundle's paths, not a wrapper
    rmSync(BUNDLE, { recursive: true, force: true });
    writeTree(BUNDLE, { "tables/orders.md": "---\ntype: Table\n---\nbody\n" });
    const flat = checkOkfBundle(BUNDLE);
    expect(flat.root).toBe(BUNDLE);
    expect(flat.concepts).toEqual(["tables/orders.md"]);
    rmSync(BUNDLE, { recursive: true, force: true });
    writeTree(BUNDLE, { "index.md": "---\nokf_version: 0.2\n---\n# Old\n" });
    const old = checkOkfBundle(BUNDLE);
    expect(old.okfVersion).toBe("0.2");
    expect(codes(old.findings)).toEqual(["AW02", "W117"]);
  });

  it("warns when two paths differ only by case", () => {
    writeTree(BUNDLE, { "Orders.md": "---\ntype: T\n---\n", "orders.md": "---\ntype: T\n---\n" });
    const c = checkOkfBundle(BUNDLE);
    if (c.concepts.length === 2) expect(codes(c.findings)).toContain("AW01"); // needs a case-sensitive file system
  });
});

describe("importOkfBundle", () => {
  const admin = async (wiki: Wiki, args: Record<string, unknown>) =>
    JSON.parse(await handleTool(wiki, "wiki_admin", { action: "import", ...args }) as string);

  it("copies a conformant bundle byte for byte and reports what it left out", async () => {
    writeTree(BUNDLE, GOOD);
    const wiki = Wiki.init(WS);
    const r = await admin(wiki, { path: BUNDLE });
    expect(r).toMatchObject({ ok: true, dryRun: false, conflicts: [] });
    expect(r.bundle).toEqual({
      okf_version: "0.3", title: "Zebra Retail", description: "Tables and metrics for Zebra Retail.", license: "CC-BY-4.0",
      conformant: true, concepts: 2, other_markdown: 1, assets: 2,
    });
    expect(r.imported).toEqual([
      "README.md", "metrics/gross-margin.md", "metrics/log.md", "references/attesters/sql-equality.py", "tables/orders.md", "viz.html",
    ]);
    for (const rel of r.imported) {
      expect(readFileSync(join(wiki.config.wikiDir, rel), "utf-8")).toBe(GOOD[rel]);
    }
    expect(r.skipped.map((s: { path: string }) => s.path).sort()).toEqual(["index.md", "log.md", "metrics/index.md", "tables/index.md"]);

    // the wiki keeps its own operation log, and it records the import
    const log = readFileSync(join(wiki.config.wikiDir, "log.md"), "utf-8");
    expect(log).toContain("| import |");
    expect(log).toContain('Imported OKF bundle "Zebra Retail": 2 concepts, 6 files');
    expect(log).not.toContain("Directory Update Log");

    // bundle metadata sits on the root index and survived the rebuild that follows an import
    expect(wiki.read("index.md")!.frontmatter).toMatchObject({
      okf_version: "0.3", title: "Zebra Retail", license: "CC-BY-4.0", "x-zebra-owner": "team:finance", type: "index",
    });
  });

  it("gives the same graph and search answers as the bundle placed in wiki/ by hand", async () => {
    writeTree(BUNDLE, GOOD);
    const imported = Wiki.init(WS);
    await admin(imported, { path: BUNDLE });
    const placed = Wiki.init(join(BASE, "placed"));
    writeTree(placed.config.wikiDir, Object.fromEntries(Object.entries(GOOD).filter(([k]) => k !== "index.md" && k !== "log.md")));
    await handleTool(placed, "wiki_admin", { action: "rebuild" });

    const ask = async (wiki: Wiki) => {
      const back = JSON.parse(await handleTool(wiki, "wiki_graph", { query_type: "backlinks", page: "tables/orders" }) as string);
      const search = JSON.parse(await handleTool(wiki, "wiki_search", { query: "zebrafish" }) as string);
      return {
        backlinks: back.backlinks.map((b: { page: string }) => b.page).sort(),
        top: search.results[0].path,
        okf: search.results[0].okf,
        confidence: search.evidence.confidence,
      };
    };
    const a = await ask(imported);
    expect(a).toEqual(await ask(placed));
    expect(a.backlinks).toContain("metrics/gross-margin.md");
    expect(a.okf).toEqual({ trust_tier: "human-reviewed", status: "stable" });
  });

  it("refuses a bundle that is not conformant and writes nothing", async () => {
    writeTree(BUNDLE, { ...GOOD, "tables/dup.md": "---\ntype: Table\ntitle: a\ntitle: b\n---\nbody\n" });
    const wiki = Wiki.init(WS);
    const r = await admin(wiki, { path: BUNDLE });
    expect(r.ok).toBe(false);
    expect(r.refused).toContain("not conformant with OKF v0.3 (§11.1): 1 error(s)");
    expect(r.findings.find((f: { level: string }) => f.level === "error")).toMatchObject({ code: "E007", path: "tables/dup.md", line: 4 });
    expect(r.imported).toEqual([]);
    expect(existsSync(join(wiki.config.wikiDir, "tables"))).toBe(false);
    expect(readFileSync(join(wiki.config.wikiDir, "log.md"), "utf-8")).not.toContain("| import |");
  });

  it("refuses to replace existing files unless overwrite is set", async () => {
    writeTree(BUNDLE, GOOD);
    const wiki = Wiki.init(WS);
    wiki.write("tables/orders.md", "---\ntitle: My own orders page\ntype: note\nsources: [\"https://example.com/mine\"]\n---\nMine.");
    const mine = readFileSync(join(wiki.config.wikiDir, "tables/orders.md"), "utf-8");

    const refused = await admin(wiki, { path: BUNDLE });
    expect(refused).toMatchObject({ ok: false, conflicts: ["tables/orders.md"] });
    expect(refused.refused).toContain("1 file(s) already exist in wiki/");
    expect(readFileSync(join(wiki.config.wikiDir, "tables/orders.md"), "utf-8")).toBe(mine);
    expect(existsSync(join(wiki.config.wikiDir, "metrics/gross-margin.md"))).toBe(false); // all or nothing

    const forced = await admin(wiki, { path: BUNDLE, overwrite: true });
    expect(forced).toMatchObject({ ok: true, conflicts: ["tables/orders.md"] });
    expect(readFileSync(join(wiki.config.wikiDir, "tables/orders.md"), "utf-8")).toBe(GOOD["tables/orders.md"]);
  });

  it("a dry run reports and writes nothing", async () => {
    writeTree(BUNDLE, GOOD);
    const wiki = Wiki.init(WS);
    const before = readFileSync(join(wiki.config.wikiDir, "index.md"), "utf-8");
    const r = await admin(wiki, { path: BUNDLE, dry_run: true });
    expect(r).toMatchObject({ ok: true, dryRun: true });
    expect(r.imported).toHaveLength(6);
    expect(existsSync(join(wiki.config.wikiDir, "tables"))).toBe(false);
    expect(readFileSync(join(wiki.config.wikiDir, "index.md"), "utf-8")).toBe(before);
  });

  it("holds one bundle root: a second bundle needs overwrite", async () => {
    writeTree(BUNDLE, GOOD);
    const wiki = Wiki.init(WS);
    await admin(wiki, { path: BUNDLE });
    const other = join(BASE, "other");
    writeTree(other, { "index.md": '---\nokf_version: "0.3"\ntitle: Quokka Ops\n---\n# Index\n', "runbook.md": "---\ntype: Playbook\n---\nSteps.\n" });
    const refused = await admin(wiki, { path: other });
    expect(refused.ok).toBe(false);
    expect(refused.refused).toContain('already carries the metadata of an OKF bundle ("Zebra Retail")');
    expect(existsSync(join(wiki.config.wikiDir, "runbook.md"))).toBe(false);
    const forced = await admin(wiki, { path: other, overwrite: true });
    expect(forced.ok).toBe(true);
    expect(wiki.read("index.md")!.frontmatter.title).toBe("Quokka Ops");
  });

  it("importing the same bundle again is refused for its files, and replaces them with overwrite", async () => {
    writeTree(BUNDLE, GOOD);
    const wiki = Wiki.init(WS);
    await admin(wiki, { path: BUNDLE });
    const again = await admin(wiki, { path: BUNDLE });
    expect(again.ok).toBe(false);
    expect(again.conflicts).toHaveLength(6);
    expect(again.refused).toContain("6 file(s) already exist in wiki/");
    writeTree(BUNDLE, { "tables/orders.md": GOOD["tables/orders.md"]!.replace("The orders table.", "The orders table, revised.") });
    const updated = await admin(wiki, { path: BUNDLE, overwrite: true });
    expect(updated.ok).toBe(true);
    expect(wiki.read("tables/orders.md")!.content).toContain("revised");
  });

  it("does not import a root timeline.md or evidence-report.md, which a rebuild would replace", async () => {
    writeTree(BUNDLE, { ...GOOD, "timeline.md": "---\ntype: Timeline\n---\nThe bundle's own timeline.\n", "metrics/timeline.md": "---\ntype: Timeline\n---\nNested is fine.\n" });
    const wiki = Wiki.init(WS);
    const r = await admin(wiki, { path: BUNDLE, overwrite: true });
    expect(r.ok).toBe(true);
    expect(r.imported).toContain("metrics/timeline.md");
    expect(r.imported).not.toContain("timeline.md");
    expect(r.skipped.find((s: { path: string }) => s.path === "timeline.md").reason).toContain("generates its own timeline.md");
    expect(r.findings.find((f: { code: string }) => f.code === "AW03")).toMatchObject({ level: "warning", path: "timeline.md" });
    expect(readFileSync(join(wiki.config.wikiDir, "timeline.md"), "utf-8")).not.toContain("The bundle's own timeline");
  });

  it("does not import onto a path a code-analysis plugin deletes or regenerates on rebuild", async () => {
    writeTree(BUNDLE, { ...GOOD, "cobol/field-lineage.md": "---\ntype: Note\n---\nA bundle page on a plugin's path.\n", "cobol/notes.md": "---\ntype: Note\n---\nFree path.\n" });
    const { wiki, r } = await withPlugins(async () => {
      const wiki = Wiki.init(WS);
      return { wiki, r: await admin(wiki, { path: BUNDLE }) };
    });
    expect(r.ok).toBe(true);
    expect(r.imported).toContain("cobol/notes.md");
    expect(r.imported).not.toContain("cobol/field-lineage.md");
    expect(r.skipped.find((s: { path: string }) => s.path === "cobol/field-lineage.md").reason).toContain("plugin");
    for (const rel of r.imported) expect(existsSync(join(wiki.config.wikiDir, rel))).toBe(true); // nothing reported as imported is gone after the rebuild
  });

  it("refuses, before writing anything, when a wiki file stands where the bundle needs a directory", async () => {
    writeTree(BUNDLE, GOOD);
    const wiki = Wiki.init(WS);
    writeFileSync(join(wiki.config.wikiDir, "tables"), "a file named tables");
    for (const args of [{ dry_run: true }, {}, { overwrite: true }]) {
      const r = await admin(wiki, { path: BUNDLE, ...args });
      expect(r.ok).toBe(false);
      expect(r.refused).toContain("wiki/tables is a file, the bundle needs a directory");
      expect(r.imported).toEqual([]);
    }
    expect(existsSync(join(wiki.config.wikiDir, "metrics"))).toBe(false);
    expect(existsSync(join(wiki.config.wikiDir, "README.md"))).toBe(false);
  });

  it("imports a .zip, also one that wraps the bundle in a folder", async () => {
    const zip = new AdmZip();
    for (const [rel, content] of Object.entries(GOOD)) zip.addFile(`zebra-retail-main/${rel}`, Buffer.from(content));
    const archive = join(BASE, "zebra.zip");
    zip.writeZip(archive);
    const wiki = Wiki.init(WS);
    const r = await admin(wiki, { path: archive });
    expect(r.ok).toBe(true);
    expect(r.bundle.title).toBe("Zebra Retail");
    expect(readFileSync(join(wiki.config.wikiDir, "metrics/gross-margin.md"), "utf-8")).toBe(GOOD["metrics/gross-margin.md"]);
  });

  it("refuses an archive entry that would land outside the archive root", () => {
    const zip = new AdmZip();
    zip.addFile("index.md", Buffer.from('---\nokf_version: "0.3"\n---\n# Index\n'));
    zip.addFile("evil.md", Buffer.from("---\ntype: X\n---\nescaped\n"));
    zip.getEntries().find((e) => e.entryName === "evil.md")!.entryName = "../../evil.md";
    const archive = join(BASE, "slip.zip");
    zip.writeZip(archive);
    const wiki = Wiki.init(WS);
    expect(() => importOkfBundle(wiki, archive)).toThrow(/leaves the archive root/);
    expect(existsSync(join(BASE, "evil.md"))).toBe(false);
    expect(existsSync(join(tmpdir(), "evil.md"))).toBe(false);
  });

  it("rejects what is not a directory or a .zip, and bad arguments", async () => {
    const wiki = Wiki.init(WS);
    writeFileSync(join(BASE, "bundle.tar.gz"), "not really a tarball");
    await expect(admin(wiki, { path: join(BASE, "bundle.tar.gz") })).rejects.toThrow(/must be a \.zip file/);
    await expect(admin(wiki, { path: join(BASE, "nope") })).rejects.toThrow(/no such file or directory/);
    await expect(admin(wiki, {})).rejects.toThrow(/"path" is required/);
    await expect(admin(wiki, { path: BASE, format: "notion" })).rejects.toThrow(/unknown format "notion"/);
  });
});
