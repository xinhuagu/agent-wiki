import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { cpSync, existsSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import yaml from "js-yaml";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { readFrontmatter } from "./okf-import.js";
import { replaceWikilinks, resolveBundlePath, withNativeKeys } from "./okf-compat.js";
import { VERSION } from "./version.js";

// The suite runs this file twice at once (src/ and dist/): each run needs its own directory.
const BASE = mkdtempSync(join(tmpdir(), "okf-export-test-"));
let n = 0;
const dir = (name: string) => join(BASE, `${name}-${++n}`);
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const admin = async (wiki: Wiki, args: Record<string, unknown>) =>
  JSON.parse(await handleTool(wiki, "wiki_admin", args) as string);

function tree(root: string, rel = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, rel)).sort()) {
    const child = rel === "" ? name : `${rel}/${name}`;
    if (statSync(join(root, child)).isDirectory()) out.push(...tree(root, child));
    else out.push(child);
  }
  return out;
}
const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf-8");
const fmOf = (root: string, rel: string) => {
  const fm = readFrontmatter(read(root, rel));
  if (fm.state !== "ok") throw new Error(`${rel}: frontmatter ${fm.state}`);
  return fm.data;
};

/**
 * A workspace with every kind of page the exporter has to translate: grounded pages (raw
 * file and URL), a synthesis page, a reconciled contradiction, an open contradiction, a
 * page whose raw source changed after it was written, a nested directory, an asset.
 */
async function fixture(): Promise<Wiki> {
  const wiki = Wiki.init(dir("ws"));
  writeFileSync(join(wiki.config.workspace, "agent-wiki.yaml"), yaml.dump({
    format: "agent-wiki-okf", format_version: "0.1", name: "Vision Notes", version: "1.0.0",
    license: "CC-BY-4.0", owner: "team:vision", created_at: "2026-01-01",
    description: "Notes on object detection. Use it for questions about YOLO.",
    source_policy: { raw_immutable: true, require_sha256: true },
    wiki_policy: { require_sources_for_grounded_pages: true, allow_synthesis_pages: true, stale_after_days: 90 },
    evidence_policy: { allow_unsupported_pages: "warn", require_abstain_signal: true },
  }));
  wiki.rawAdd("redmon.pdf", { content: "%PDF fake" });
  wiki.rawAdd("blog.md", { content: "---\ntype: Blog Post\n---\n# Blog\n\nYOLO 2018." });
  wiki.rawAdd("report.md", { content: "Q3 revenue: 10" });
  wiki.write("yolo-origin.md",
    "---\ntitle: YOLO Origin\ntype: concept\ndescription: Where YOLO came from.\ntags: [yolo]\nsources: [raw/redmon.pdf]\n---\n" +
    "YOLO was released in 2015. See [[yolo-history|the history]], [[topics/detectors]], [[my notes/a b]] and [[nowhere]].\n\n" +
    "| page | note |\n|---|---|\n| [[yolo-history\\|history]] | in a table |\n\n```\n[[not-a-link]]\n```\n\nInline `[[also-not]]` code.\n");
  wiki.write("yolo-history.md", "---\ntitle: YOLO History\ntype: concept\ntags: [yolo]\nsources: [raw/blog.md]\n---\nA timeline. YOLO was released in 2018.");
  wiki.write("topics/detectors.md", "---\ntitle: Detectors [overview]\ntype: synthesis\nsynthesis: true\nderived_from: [yolo-origin.md, yolo-history.md]\n---\nCombines [[yolo-origin]] and [[yolo-history#timeline]].");
  wiki.write("my notes/a b.md", "---\ntitle: A (b)\ntype: note\nsources: [\"https://example.com/a\"]\n---\nBack to [[yolo-origin]].");
  wiki.write("quarterly-numbers.md", "---\ntitle: Quarterly Numbers\ntype: concept\ntags: [finance]\nsources: [raw/report.md, \"https://example.com/q3\"]\n---\nRevenue summary.");
  wiki.write("ssd-a.md", "---\ntitle: SSD A\ntype: concept\ntags: [ssd]\nsources: [raw/redmon.pdf]\n---\nSSD was launched in 2016.");
  wiki.write("ssd-b.md", "---\ntitle: SSD B\ntype: concept\ntags: [ssd]\nsources: [raw/blog.md]\n---\nSSD was launched in 2019.");
  writeFileSync(join(wiki.config.wikiDir, "topics", "diagram.svg"), "<svg/>");
  // the cited report changes after the page was written
  rmSync(join(wiki.config.rawDir, "report.md"));
  rmSync(join(wiki.config.rawDir, "report.md.meta.yaml"));
  wiki.rawAdd("report.md", { content: "Q3 revenue: 12" });
  await admin(wiki, { action: "lint" });
  const rec = await admin(wiki, { action: "reconcile", page_a: "yolo-origin.md", page_b: "yolo-history.md", winner: "yolo-origin", note: "The original paper is dated 2015." });
  expect(rec.ok).toBe(true);
  await admin(wiki, { action: "rebuild" });
  return wiki;
}

/** Every Markdown link and every in-bundle `resource` must lead to a file (W115, W116 upstream). */
function danglingReferences(root: string): string[] {
  const missing: string[] = [];
  for (const rel of tree(root).filter((f) => f.endsWith(".md"))) {
    const text = read(root, rel);
    for (const m of text.matchAll(/(?<!!)\[[^\]]*\]\(\s*<?([^)\s>]+)>?\s*\)/g)) {
      const target = resolveBundlePath(m[1]!, rel);
      if (target !== null && !existsSync(join(root, target))) missing.push(`${rel} -> ${m[1]}`);
    }
    const fm = readFrontmatter(text);
    if (fm.state !== "ok") continue;
    for (const s of (Array.isArray(fm.data.sources) ? fm.data.sources : []) as Array<Record<string, unknown>>) {
      // like the upstream validator: a resource with whitespace is a description, not a path
      const target = typeof s.resource === "string" && !/\s/.test(s.resource) ? resolveBundlePath(s.resource, rel) : null;
      if (target !== null && !existsSync(join(root, target))) missing.push(`${rel} sources -> ${s.resource}`);
    }
  }
  return missing;
}

describe("replaceWikilinks / withNativeKeys", () => {
  it("replaces wikilinks outside code and passes target and alias", () => {
    const seen: Array<[string, string | undefined]> = [];
    const out = replaceWikilinks(
      "A [[one]] and [[two|Second]] and [[three\\|Third]].\n\n```\n[[fenced]]\n```\n\n    [[indented]]\n\n`[[span]]` [[ four ]]",
      (target, alias) => { seen.push([target, alias]); return `<${target}>`; },
    );
    expect(seen).toEqual([["one", undefined], ["two", "Second"], ["three", "Third"], ["four", undefined]]);
    expect(out).toBe("A <one> and <two> and <three>.\n\n```\n[[fenced]]\n```\n\n    [[indented]]\n\n`[[span]]` <four>");
  });

  it("fills native keys from x-agent-wiki-* keys without overriding or mutating", () => {
    const plain = { title: "x", synthesis: true };
    expect(withNativeKeys(plain)).toBe(plain);
    const exported = {
      "x-agent-wiki-reconciles": ["a.md", "b.md"], "x-agent-wiki-legacy-unsupported": true, "x-agent-wiki-created": "2026-01-01T00:00:00Z",
      sources: [{ resource: "/references/raw/r.pdf" }, { resource: "/a.md", "x-agent-wiki-relation": "derived_from" }],
    };
    const read = withNativeKeys(exported);
    expect(read).toMatchObject({ reconciles: ["a.md", "b.md"], legacyUnsupported: true, created: "2026-01-01T00:00:00Z", derived_from: ["a.md"] });
    expect(exported).not.toHaveProperty("reconciles");
    expect(withNativeKeys({ synthesis: false, "x-agent-wiki-synthesis": true }).synthesis).toBe(false);
  });
});

describe("exporting a workspace as an OKF v0.3 bundle", () => {
  let wiki: Wiki;
  let out: string;
  let report: Awaited<ReturnType<typeof admin>>;
  beforeEach(async () => {
    wiki = await fixture();
    out = dir("bundle");
    report = await admin(wiki, { action: "export", out });
  });

  it("writes a conformant bundle with no findings and nothing dangling", () => {
    expect(report).toMatchObject({ ok: true, findings: [], links_unresolved: [{ page: "yolo-origin.md", link: "nowhere" }] });
    expect(report.bundle).toMatchObject({
      okf_version: "0.3", title: "Vision Notes", license: "CC-BY-4.0", conformant: true,
      concepts: 8, other_markdown: 0, raw_files: 3,
    });
    const recon = tree(out).find((f) => f.startsWith("reconciliation-"))!;
    expect(tree(out)).toEqual([
      "index.md", "log.md", "my notes/a b.md", "my notes/index.md", "quarterly-numbers.md", recon,
      "references/raw/blog.md.meta.yaml", "references/raw/blog.md.txt", "references/raw/redmon.pdf", "references/raw/redmon.pdf.meta.yaml",
      "references/raw/report.md.meta.yaml", "references/raw/report.md.txt",
      "ssd-a.md", "ssd-b.md", "topics/detectors.md", "topics/diagram.svg", "topics/index.md", "yolo-history.md", "yolo-origin.md",
    ]);
    expect(report.written).toEqual(tree(out));
    expect(report.skipped).toContainEqual({ path: "timeline.md", reason: expect.stringContaining("derived") });
    expect(danglingReferences(out)).toEqual([]);
    // For the upstream validator in CI: keep a copy of this bundle where the workflow asks for it.
    if (process.env.OKF_EXPORT_FIXTURE_DIR) cpSync(out, process.env.OKF_EXPORT_FIXTURE_DIR, { recursive: true });
  });

  it("maps frontmatter: sources, sealed hashes, generated, stale_after, extension keys", () => {
    const origin = fmOf(out, "yolo-origin.md");
    const native = wiki.read("yolo-origin.md")!;
    expect(origin).toMatchObject({ title: "YOLO Origin", type: "concept", tags: ["yolo"], description: "Where YOLO came from." });
    expect(origin.sources).toEqual([{ resource: "/references/raw/redmon.pdf", "x-agent-wiki-sha256": (native.frontmatter.sources_sha as Record<string, string>)["raw/redmon.pdf"] }]);
    expect(origin.generated).toEqual({ by: `agent-wiki/${VERSION}`, at: native.updated });
    expect(origin["x-agent-wiki-created"]).toBe(native.created);
    expect(Date.parse(origin.stale_after as string) - Date.parse(native.updated!)).toBe(90 * 86_400_000);
    for (const key of ["created", "updated", "sources_sha"]) expect(origin).not.toHaveProperty(key);

    expect(fmOf(out, "quarterly-numbers.md").sources).toEqual([
      { resource: "/references/raw/report.md.txt", "x-agent-wiki-sha256": expect.stringMatching(/^[0-9a-f]{64}$/) },
      { resource: "https://example.com/q3" },
    ]);
    const synth = fmOf(out, "topics/detectors.md");
    expect(synth["x-agent-wiki-synthesis"]).toBe(true);
    expect(synth.sources).toEqual([
      { resource: "/yolo-origin.md", "x-agent-wiki-relation": "derived_from" },
      { resource: "/yolo-history.md", "x-agent-wiki-relation": "derived_from" },
    ]);
    for (const key of ["synthesis", "derived_from", "status"]) expect(synth).not.toHaveProperty(key);
  });

  it("carries state from the workspace's dot-files onto the concepts", () => {
    expect(fmOf(out, "quarterly-numbers.md")["x-agent-wiki-source-drift"]).toEqual([{ resource: "/references/raw/report.md.txt", reason: "changed" }]);
    expect(fmOf(out, "ssd-a.md")["x-agent-wiki-disputed-by"]).toEqual(["/ssd-b.md"]);
    expect(fmOf(out, "ssd-b.md")["x-agent-wiki-disputed-by"]).toEqual(["/ssd-a.md"]);
    expect(fmOf(out, "yolo-origin.md")).not.toHaveProperty("x-agent-wiki-disputed-by"); // reconciled
    const recon = fmOf(out, tree(out).find((f) => f.startsWith("reconciliation-"))!);
    expect(recon["x-agent-wiki-reconciles"]).toEqual(["yolo-history.md", "yolo-origin.md"]);
    expect(recon["x-agent-wiki-decisions"]).toHaveLength(1);
    expect(recon).not.toHaveProperty("superseded_by");
  });

  it("rewrites wikilinks as relative Markdown links and leaves code alone", () => {
    const body = read(out, "yolo-origin.md");
    expect(body).toContain("See [the history](yolo-history.md), [Detectors \\[overview\\]](topics/detectors.md), [A (b)](my%20notes/a%20b.md) and nowhere.");
    expect(body).toContain("| [history](yolo-history.md) | in a table |");
    expect(body).toContain("```\n[[not-a-link]]\n```");
    expect(body).toContain("`[[also-not]]`");
    expect(read(out, "topics/detectors.md")).toContain("Combines [YOLO Origin](../yolo-origin.md) and [YOLO History](../yolo-history.md#timeline).");
    expect(read(out, "my notes/a b.md")).toContain("Back to [YOLO Origin](../yolo-origin.md).");
    expect(report.links_converted).toBeGreaterThanOrEqual(7);
  });

  it("copies cited raw files unchanged, Markdown evidence under a name that is not a page", () => {
    expect(read(out, "references/raw/blog.md.txt")).toBe(readFileSync(join(wiki.config.rawDir, "blog.md"), "utf-8"));
    expect(read(out, "references/raw/report.md.txt")).toBe("Q3 revenue: 12");
    expect(read(out, "references/raw/redmon.pdf.meta.yaml")).toBe(readFileSync(join(wiki.config.rawDir, "redmon.pdf.meta.yaml"), "utf-8"));
    expect(tree(out).filter((f) => f.startsWith("references/") && f.endsWith(".md"))).toEqual([]);
  });

  it("writes index.md and log.md in the forms of §8 and §9", () => {
    const root = read(out, "index.md");
    expect(fmOf(out, "index.md")).toEqual({
      okf_version: "0.3", title: "Vision Notes", description: "Notes on object detection. Use it for questions about YOLO.", license: "CC-BY-4.0",
    });
    expect(root).toMatch(/^okf_version: ["']0\.3["']$/m); // a quoted string, not a number
    expect(root).toContain("# Subdirectories\n\n* [my notes](my%20notes/index.md) - 1 page\n* [topics](topics/index.md) - 1 page\n");
    expect(root).toContain("# concept\n\n* [Quarterly Numbers](quarterly-numbers.md)\n");
    expect(root).toContain("* [YOLO Origin](yolo-origin.md) - Where YOLO came from.");
    expect(read(out, "topics/index.md")).toBe("# synthesis\n\n* [Detectors \\[overview\\]](detectors.md)\n");

    const log = read(out, "log.md");
    expect(log.startsWith("# Update Log\n\n## ")).toBe(true);
    const dates = [...log.matchAll(/^## (.+)$/gm)].map((m) => m[1]!);
    expect(dates.length).toBeGreaterThan(0);
    for (const d of dates) expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(log).toMatch(/^\* \*\*Write\*\* at \d\d:\d\d UTC: Wrote yolo-origin\.md \(\[yolo-origin\.md\]\(yolo-origin\.md\)\)$/m);
    expect(log).toMatch(/^\* \*\*Init\*\* at \d\d:\d\d UTC: Knowledge base initialized$/m);
    expect(log).not.toContain("|");
  });

  it("leaves the workspace as it was, apart from its log", async () => {
    const before = Object.fromEntries(tree(wiki.config.wikiDir).filter((f) => f !== "log.md").map((f) => [f, read(wiki.config.wikiDir, f)]));
    const rawBefore = tree(wiki.config.rawDir);
    await admin(wiki, { action: "export", out: dir("again") });
    expect(Object.fromEntries(tree(wiki.config.wikiDir).filter((f) => f !== "log.md").map((f) => [f, read(wiki.config.wikiDir, f)]))).toEqual(before);
    expect(tree(wiki.config.rawDir)).toEqual(rawBefore);
    expect(read(wiki.config.wikiDir, "log.md")).toContain('| export | — | Exported OKF bundle "Vision Notes": 8 concepts');
  });

  it("round trip: export, import into an empty workspace, export again gives the same bundle", async () => {
    const second = Wiki.init(dir("ws2"));
    const imported = await admin(second, { action: "import", path: out });
    expect(imported).toMatchObject({ ok: true, findings: [] });

    // The imported pages mean what they meant: the reconciliation still settles its
    // contradiction and the open one is still open.
    const lint = await admin(second, { action: "lint" });
    expect(lint.reconciledContradictions).toBe(1);
    expect(lint.contradictions.map((c: { claim: string }) => c.claim)).toHaveLength(1);
    const graph = JSON.parse(await handleTool(second, "wiki_graph", { query_type: "backlinks", page: "yolo-origin" }) as string);
    expect(graph.backlinks.map((b: { page: string }) => b.page)).toEqual(expect.arrayContaining(["topics/detectors.md", "my notes/a b.md"]));

    // ... and the page whose evidence had changed is still flagged, until someone rewrites it.
    const driftIssues = lint.issues.filter((i: { category?: string }) => i.category === "source-drift");
    expect(driftIssues).toEqual([expect.objectContaining({ page: "quarterly-numbers.md", message: expect.stringContaining("/references/raw/report.md.txt, which this page cites, has changed") })]);
    const hit = JSON.parse(await handleTool(second, "wiki_search", { query: "revenue summary" }) as string);
    expect(hit.results[0].path).toBe("quarterly-numbers.md");
    expect(hit.evidence.rationale).toMatch(/drift|changed/i);

    const out2 = dir("bundle2");
    const again = await admin(second, { action: "export", out: out2 });
    expect(again).toMatchObject({ ok: true, findings: [], links_unresolved: [], links_converted: 0 });
    expect(tree(out2)).toEqual(tree(out));
    // log.md is the history of the workspace that was exported, so it is the one file that differs.
    for (const rel of tree(out).filter((f) => f !== "log.md")) {
      expect(readFileSync(join(out2, rel)).equals(readFileSync(join(out, rel))), rel).toBe(true);
    }

    // Writing the page again is the re-check that settles the carried finding.
    const page = read(second.config.wikiDir, "quarterly-numbers.md");
    second.write("quarterly-numbers.md", page.replace("Revenue summary.", "Revenue summary, checked against the new report."));
    expect(second.read("quarterly-numbers.md")!.frontmatter).not.toHaveProperty("x-agent-wiki-source-drift");
    const relint = await admin(second, { action: "lint" });
    expect(relint.issues.filter((i: { category?: string }) => i.category === "source-drift")).toEqual([]);
  });
});

describe("export: edge cases and refusals", () => {
  it("exports pages that are already OKF byte for byte", async () => {
    const wiki = Wiki.init(dir("ws"));
    const page = '---\ntype: Metric\ntitle: Gross margin\nsources:\n  - { resource: https://example.com/dbt, usage_count: 3, usage_window: { from: "2026-01-01", to: "2026-02-01" } }\ngenerated: { by: reference_agent/gemini-2.5-pro, at: "2026-11-01T00:00:00Z" }\nverified:\n  - { by: "human:ana", at: "2026-11-10T09:00:00Z" }\nstatus: stable\n---\nRevenue minus cost of goods, see [orders](/tables/orders.md).\n';
    const orders = "---\ntype: BigQuery Table\ntitle: Orders\n---\nOne row per order.\n";
    mkdirSync(join(wiki.config.wikiDir, "metrics"), { recursive: true });
    mkdirSync(join(wiki.config.wikiDir, "tables"), { recursive: true });
    writeFileSync(join(wiki.config.wikiDir, "metrics/gross-margin.md"), page);
    writeFileSync(join(wiki.config.wikiDir, "tables/orders.md"), orders);
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r).toMatchObject({ ok: true, findings: [] });
    expect(r.bundle.title).toBe("Knowledge Base");
    expect(read(out, "metrics/gross-margin.md")).toBe(page);
    expect(read(out, "tables/orders.md")).toBe(orders);
    expect(read(out, "index.md")).toContain("* [metrics](metrics/index.md) - 1 page");
    expect(read(out, "metrics/index.md")).toBe("# Metric\n\n* [Gross margin](gross-margin.md)\n");
  });

  it("reports a cited raw file that is gone, and still exports", async () => {
    const wiki = Wiki.init(dir("ws"));
    wiki.rawAdd("gone.pdf", { content: "x" });
    wiki.write("a.md", "---\ntitle: A\ntype: note\nsources: [raw/gone.pdf]\n---\nText.");
    rmSync(join(wiki.config.rawDir, "gone.pdf"));
    const r = await admin(wiki, { action: "export", out: dir("bundle") });
    expect(r.ok).toBe(true);
    expect(r.findings).toEqual([expect.objectContaining({ level: "warning", code: "AW04", path: "references/raw/gone.pdf" })]);
    expect(r.bundle.raw_files).toBe(0);
  });

  it("gives two raw files that would share a renamed path each its own", async () => {
    const wiki = Wiki.init(dir("ws"));
    wiki.rawAdd("report.md", { content: "the Markdown report" });
    wiki.rawAdd("report.md.txt", { content: "a different text file" });
    wiki.write("a.md", "---\ntitle: A\ntype: note\nsources: [raw/report.md.txt, raw/report.md]\n---\nText.");
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r).toMatchObject({ ok: true, findings: [] });
    const sources = fmOf(out, "a.md").sources as Array<Record<string, string>>;
    expect(sources.map((s) => s.resource)).toEqual(["/references/raw/report.md.txt", "/references/raw/report.md.raw.txt"]);
    expect(read(out, "references/raw/report.md.txt")).toBe("a different text file");
    expect(read(out, "references/raw/report.md.raw.txt")).toBe("the Markdown report");
    expect(sources[0]!["x-agent-wiki-sha256"]).not.toBe(sources[1]!["x-agent-wiki-sha256"]);
    expect(new Set(r.written).size).toBe(r.written.length);
  });

  it("finds raw citations written without the raw/ prefix, as wiki_write does", async () => {
    const wiki = Wiki.init(dir("ws"));
    wiki.rawAdd("paper-yolo-v1.pdf", { content: "pdf" });
    wiki.rawAdd("sub/deep.md", { content: "deep" });
    wiki.write("a.md", "---\ntitle: A\ntype: note\nsources: [paper-yolo-v1.pdf, ./raw/sub/deep.md, \"Interview with the author, 2024\"]\n---\nText.");
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r).toMatchObject({ ok: true, findings: [] });
    const native = wiki.read("a.md")!.frontmatter.sources_sha as Record<string, string>;
    expect(fmOf(out, "a.md").sources).toEqual([
      { resource: "/references/raw/paper-yolo-v1.pdf", "x-agent-wiki-sha256": native["paper-yolo-v1.pdf"] },
      { resource: "/references/raw/sub/deep.md.txt", "x-agent-wiki-sha256": native["./raw/sub/deep.md"] },
      { resource: "Interview with the author, 2024" },
    ]);
    expect(read(out, "references/raw/sub/deep.md.txt")).toBe("deep");
    expect(danglingReferences(out)).toEqual([]);
  });

  it("encodes generated paths, so a name with #, ?, % or a space still names its file", async () => {
    const wiki = Wiki.init(dir("ws"));
    wiki.rawAdd("report#1 final%20v2.pdf", { content: "odd name" });
    wiki.write("my notes/a b.md", "---\ntitle: AB\ntype: note\nsources: [\"raw/report#1 final%20v2.pdf\"]\n---\nText.");
    wiki.write("sum.md", "---\ntitle: Sum\ntype: synthesis\nsynthesis: true\nderived_from: [\"my notes/a b.md\"]\n---\nSee [[a b]].");
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r).toMatchObject({ ok: true, findings: [] });
    expect(read(out, "references/raw/report#1 final%20v2.pdf")).toBe("odd name"); // the file keeps its name
    const resource = (fmOf(out, "my notes/a b.md").sources as Array<Record<string, string>>)[0]!.resource;
    expect(resource).toBe("/references/raw/report%231%20final%2520v2.pdf");
    expect(resolveBundlePath(resource, "my notes/a b.md")).toBe("references/raw/report#1 final%20v2.pdf");
    expect(fmOf(out, "sum.md").sources).toEqual([{ resource: "/my%20notes/a%20b.md", "x-agent-wiki-relation": "derived_from" }]);
    expect(danglingReferences(out)).toEqual([]);

    const second = Wiki.init(dir("ws2"));
    expect((await admin(second, { action: "import", path: out })).ok).toBe(true);
    expect(second.read("sum.md")!.derivedFrom).toEqual(["my notes/a b.md"]);
  });

  it("exports raw evidence that a page cites through a mapping", async () => {
    const wiki = Wiki.init(dir("ws"));
    wiki.rawAdd("proof.pdf", { content: "proof" });
    wiki.write("a.md", "---\ntitle: A\ntype: note\nsources:\n  - resource: raw/proof.pdf\n    title: The proof\n---\nText.");
    const sha = (wiki.read("a.md")!.frontmatter.sources_sha as Record<string, string>)["raw/proof.pdf"];
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r).toMatchObject({ ok: true, findings: [] });
    expect(fmOf(out, "a.md").sources).toEqual([{ resource: "/references/raw/proof.pdf", title: "The proof", "x-agent-wiki-sha256": sha }]);
    expect(read(out, "references/raw/proof.pdf")).toBe("proof");
  });

  it("does not copy what raw/ only links to", async () => {
    const wiki = Wiki.init(dir("ws"));
    const outside = dir("outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.pdf"), "not part of the workspace");
    symlinkSync(outside, join(wiki.config.rawDir, "sub"), "junction");
    wiki.write("a.md", "---\ntitle: A\ntype: note\nsources: [raw/sub/secret.pdf]\n---\nText.");
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r.findings).toEqual([expect.objectContaining({ code: "AW04", message: expect.stringContaining("symbolic link") })]);
    expect(existsSync(join(out, "references/raw/sub/secret.pdf"))).toBe(false);
    expect(r.bundle.raw_files).toBe(0);
  });

  it("keeps the derivation of a page that is also cited, and encodes link fragments", async () => {
    const wiki = Wiki.init(dir("ws"));
    wiki.write("a.md", "---\ntitle: A\ntype: note\nsynthesis: true\n---\n## Some heading\n\nText.");
    wiki.write("sum.md", "---\ntitle: Sum\ntype: synthesis\nsynthesis: true\nsources: [a.md]\nderived_from: [a.md]\n---\nSee [[a#Some heading (1)]] and [[a#plain|there]].");
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r).toMatchObject({ ok: true, findings: [], links_unresolved: [] });
    expect(fmOf(out, "sum.md").sources).toEqual([{ resource: "/a.md", "x-agent-wiki-relation": "derived_from" }]);
    expect(read(out, "sum.md")).toContain("See [A](a.md#Some%20heading%20%281%29) and [there](a.md#plain).");

    const second = Wiki.init(dir("ws2"));
    expect((await admin(second, { action: "import", path: out })).ok).toBe(true);
    expect(second.read("sum.md")!.derivedFrom).toEqual(["a.md"]);
    expect(second.read("sum.md")!.links).toEqual(["/a"]);
  });

  it("restores a derivation that is written relative to its own page", async () => {
    const wiki = Wiki.init(dir("ws"));
    mkdirSync(join(wiki.config.wikiDir, "topics"), { recursive: true });
    writeFileSync(join(wiki.config.wikiDir, "details.md"), "---\ntype: Note\ntitle: Root details\n---\nFar.\n");
    writeFileSync(join(wiki.config.wikiDir, "topics/details.md"), "---\ntype: Note\ntitle: Topic details\n---\nNear.\n");
    writeFileSync(join(wiki.config.wikiDir, "topics/summary.md"), "---\ntype: synthesis\ntitle: Summary\nsources:\n  - resource: details.md\nderived_from: [topics/details.md]\n---\nText.\n");
    const out = dir("bundle");
    expect((await admin(wiki, { action: "export", out })).ok).toBe(true);
    expect(fmOf(out, "topics/summary.md").sources).toEqual([{ resource: "details.md", "x-agent-wiki-relation": "derived_from" }]);
    const second = Wiki.init(dir("ws2"));
    expect((await admin(second, { action: "import", path: out })).ok).toBe(true);
    expect(second.read("topics/summary.md")!.derivedFrom).toEqual(["topics/details.md"]);
  });

  it("does not point a citation at a wiki file that happens to sit where the raw copy would go", async () => {
    const wiki = Wiki.init(dir("ws"));
    mkdirSync(join(wiki.config.wikiDir, "references/raw"), { recursive: true });
    writeFileSync(join(wiki.config.wikiDir, "references/raw/proof.pdf"), "from an imported bundle");
    writeFileSync(join(wiki.config.wikiDir, "references/raw/notes.md.txt"), "also imported");
    wiki.rawAdd("proof.pdf", { content: "native evidence" });
    wiki.rawAdd("notes.md", { content: "native notes" });
    wiki.write("a.md", "---\ntitle: A\ntype: note\nsources: [raw/proof.pdf, raw/notes.md]\n---\nText.");
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r).toMatchObject({ ok: true, findings: [] });
    expect((fmOf(out, "a.md").sources as Array<Record<string, string>>).map((s) => s.resource))
      .toEqual(["/references/raw/proof.raw.pdf", "/references/raw/notes.md.raw.txt"]);
    expect(read(out, "references/raw/proof.pdf")).toBe("from an imported bundle");
    expect(read(out, "references/raw/proof.raw.pdf")).toBe("native evidence");
    expect(read(out, "references/raw/notes.md.raw.txt")).toBe("native notes");
    expect(existsSync(join(out, "references/raw/proof.raw.pdf.meta.yaml"))).toBe(true);
    expect(new Set(r.written).size).toBe(r.written.length);
  });

  it("resolves a link to a directory index, which the export generates", async () => {
    const wiki = Wiki.init(dir("ws"));
    wiki.write("topics/deep/details.md", "---\ntitle: Details\ntype: note\nsynthesis: true\n---\nText.");
    wiki.write("home.md", "---\ntitle: Home\ntype: note\nsynthesis: true\n---\nBrowse [[topics/index]], [[topics/deep/index|the deep end]] and [[index]].");
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r).toMatchObject({ ok: true, findings: [], links_unresolved: [] });
    expect(read(out, "home.md")).toContain("Browse [topics/index](topics/index.md), [the deep end](topics/deep/index.md) and [index](index.md).");
    expect(danglingReferences(out)).toEqual([]);
  });

  it("keeps a resource that is already an OKF mapping, which resolves from its own page", async () => {
    const wiki = Wiki.init(dir("ws"));
    mkdirSync(join(wiki.config.wikiDir, "topics"), { recursive: true });
    const summary = "---\ntype: Note\ntitle: Summary\nsources:\n  - resource: details.md\n---\nSee [[details]] for more.\n";
    writeFileSync(join(wiki.config.wikiDir, "topics/summary.md"), summary);
    writeFileSync(join(wiki.config.wikiDir, "topics/details.md"), "---\ntype: Note\ntitle: Topic details\n---\nNear.\n");
    writeFileSync(join(wiki.config.wikiDir, "details.md"), "---\ntype: Note\ntitle: Root details\n---\nFar.\n");
    const out = dir("bundle");
    const r = await admin(wiki, { action: "export", out });
    expect(r.ok).toBe(true);
    expect(fmOf(out, "topics/summary.md").sources).toEqual([{ resource: "details.md" }]); // still topics/details.md
  });

  it("a page written by agent-wiki is native again: a cleared flag does not come back", async () => {
    const wiki = Wiki.init(dir("ws"));
    const exported = "---\ntitle: Old note\ntype: note\nx-agent-wiki-legacy-unsupported: true\nx-agent-wiki-created: \"2025-01-01T00:00:00.000Z\"\n---\nNo sources yet.\n";
    writeFileSync(join(wiki.config.wikiDir, "old-note.md"), exported);
    expect(wiki.read("old-note.md")!.frontmatter.legacyUnsupported).toBe(true);
    wiki.rawAdd("proof.pdf", { content: "x" });
    wiki.write("old-note.md", exported.replace("type: note", "type: note\nsources: [raw/proof.pdf]"));
    const after = wiki.read("old-note.md")!;
    expect(after.frontmatter).not.toHaveProperty("legacyUnsupported");
    expect(after.frontmatter).not.toHaveProperty("x-agent-wiki-legacy-unsupported");
    expect(after.frontmatter).not.toHaveProperty("x-agent-wiki-created");
    expect(after.created).toBe("2025-01-01T00:00:00.000Z");
  });

  it("refuses an output directory it should not write to", async () => {
    const wiki = Wiki.init(dir("ws"));
    wiki.write("a.md", "---\ntitle: A\ntype: note\nsynthesis: true\n---\nText.");

    const used = dir("used");
    mkdirSync(used, { recursive: true });
    writeFileSync(join(used, "notes.txt"), "mine");
    expect((await admin(wiki, { action: "export", out: used })).refused).toContain("not empty");
    expect((await admin(wiki, { action: "export", out: used, overwrite: true })).refused).toContain("is not an OKF bundle");
    expect(read(used, "notes.txt")).toBe("mine");

    expect((await admin(wiki, { action: "export", out: join(wiki.config.wikiDir, "out") })).refused).toContain("inside the workspace");
    expect((await admin(wiki, { action: "export", out: dirname(wiki.config.wikiDir) })).refused).toBeDefined();
    // a symbolic link on the way to the workspace does not hide it
    const alias = dir("alias");
    symlinkSync(wiki.config.workspace, alias, "junction");
    const viaLink = await admin(wiki, { action: "export", out: join(alias, "wiki"), overwrite: true });
    expect(viaLink.refused).toContain("inside the workspace");
    expect(existsSync(join(wiki.config.wikiDir, "a.md"))).toBe(true);
    expect((await admin(wiki, { action: "export", out: join(alias, "wiki", "new", "deep") })).refused).toContain("inside the workspace");

    await expect(admin(wiki, { action: "export" })).rejects.toThrow(/"out" is required/);
    await expect(admin(wiki, { action: "export", out: dir("x"), format: "notion" })).rejects.toThrow(/unknown format "notion"/);

    // an earlier export may be replaced, and files that are no longer exported go away
    const out = dir("bundle");
    expect((await admin(wiki, { action: "export", out })).ok).toBe(true);
    writeFileSync(join(out, "stale.md"), "---\ntype: Old\n---\n");
    expect((await admin(wiki, { action: "export", out })).refused).toContain("not empty");
    expect((await admin(wiki, { action: "export", out, overwrite: true })).ok).toBe(true);
    expect(existsSync(join(out, "stale.md"))).toBe(false);
    expect(posix.basename(tree(out)[0]!)).toBe("a.md");
  });
});
