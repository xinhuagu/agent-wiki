import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { isOkfActor, okfTrust, sameContent } from "./okf-compat.js";
import { applyTrust } from "./evidence-search.js";
import { VERSION } from "./version.js";

// The suite runs this file twice at once (src/ and dist/): each run needs its own directory.
const BASE = mkdtempSync(join(tmpdir(), "okf-trust-test-"));
let n = 0;
const fresh = () => Wiki.init(join(BASE, `ws-${++n}`));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const call = async (wiki: Wiki, tool: string, args: Record<string, unknown>) =>
  JSON.parse(await handleTool(wiki, tool, args) as string);
const PAGE = (body: string, extra = "") =>
  `---\ntitle: Pangolin Facts\ntype: concept\nsources: ["https://example.com/pangolin"]\n${extra}---\n${body}`;
const fm = (wiki: Wiki, page = "pangolin-facts.md") => wiki.read(page)!.frontmatter;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("okf trust helpers", () => {
  it("recognises actors (§7)", () => {
    for (const ok of ["agent-wiki/0.22.4", "reference_agent/gemini-2.5-pro", "human:ana", "team:finance-fpa", "process:nightly", "x-bot:42"]) {
      expect(isOkfActor(ok), ok).toBe(true);
    }
    for (const bad of ["ana", "human:", "human: ana", "", "a b/c", 42, null]) expect(isOkfActor(bad), String(bad)).toBe(false);
  });

  it("sameContent ignores whitespace and how links are written, nothing else", () => {
    expect(sameContent("YOLO is fast.\n\nSee history.", "YOLO  is fast.\nSee [[yolo-history|history]].\n")).toBe(true);
    expect(sameContent("See yolo-history.", "See [[yolo-history]].")).toBe(true);
    expect(sameContent("See the docs.", "See [the docs](https://example.com/docs).")).toBe(false);
    expect(sameContent("YOLO is fast.", "YOLO is slow.")).toBe(false);
    expect(sameContent("Released in 2015.", "Released in 2016.")).toBe(false);
  });

  it("sameContent keeps code exact: indentation and spacing there are content", () => {
    const py = (cleanup: string) => "Example:\n\n```python\nif done:\n    log()\n" + cleanup + "\n```\n\nEnd.";
    expect(sameContent(py("    cleanup()"), py("cleanup()"))).toBe(false);
    expect(sameContent(py("    cleanup()"), py("    cleanup()").replace("Example:", "Example:  "))).toBe(true);
    expect(sameContent("Run `a  b` now.", "Run `a b` now.")).toBe(false);
    expect(sameContent("Run `a b`  now.", "Run `a b` now.")).toBe(true);
    expect(sameContent("Text\n\n    indented code\n", "Text\n\n      indented code\n")).toBe(false);
    expect(sameContent("```\n[[not-a-link]]\n```", "```\nnot-a-link\n```")).toBe(false);
    expect(sameContent("```\na = 1\n\n\nb = 2\n```", "```\na = 1\n\nb = 2\n```")).toBe(false); // blank lines inside code
    expect(sameContent("Para one.\n\n\nPara two.", "Para one.\n\nPara two.")).toBe(true);
    // a link written out inside a code span is an example, not a link
    expect(sameContent("Use `[service](https://staging.example)` here", "Use `[service](https://production.example)` here")).toBe(false);
    // an external link's address is content; a link to another page is not
    expect(sameContent("Use [service](https://staging.example) here", "Use [service](https://production.example) here")).toBe(false);
    expect(sameContent("See [service](<https://staging.example>).", "See [service](<https://production.example>).")).toBe(false);
    // Markdown links are compared as written; only wikilink markup is ignored
    expect(sameContent("See [history](yolo-history.md).", "See [history](other.md).")).toBe(false);
    expect(sameContent("See history.", "See [[yolo-history|history]].")).toBe(true);
  });

  it("okfTrust says when a review no longer counts", () => {
    expect(okfTrust({ title: "x" })).toBeUndefined();
    expect(okfTrust({ generated: { by: "a/1", at: "2026-01-02T00:00:00Z" } })).toEqual({ tier: "unverified", lapsed: false });
    expect(okfTrust({ generated: { by: "a/1", at: "2026-01-02T00:00:00Z" }, verified: [{ by: "human:ana", at: "2026-01-03T00:00:00Z" }] }))
      .toEqual({ tier: "human-reviewed", lapsed: false });
    expect(okfTrust({ generated: { by: "a/1", at: "2026-01-05T00:00:00Z" }, verified: [{ by: "human:ana", at: "2026-01-03T00:00:00Z" }] }))
      .toEqual({ tier: "unverified", lapsed: true, before_change: "human-reviewed" });
    expect(okfTrust({
      generated: { by: "a/1", at: "2026-01-05T00:00:00Z" },
      verified: [{ by: "human:ana", at: "2026-01-03T00:00:00Z" }, { by: "process:nightly", at: "2026-01-06T00:00:00Z" }],
    })).toEqual({ tier: "machine-confirmed", lapsed: true, before_change: "human-reviewed" });
  });

  it("applyTrust never raises confidence and only lowers it on request", () => {
    const strong = { provenance: [], confidence: "strong" as const, basis: "inferred" as const, abstain: false, rationale: "Top hit." };
    expect(applyTrust(strong, [{ page: "a.md", tier: "unverified" }])).toBe(strong);
    expect(applyTrust(strong, [{ page: "a.md", tier: "human-reviewed" }], "human-reviewed")).toBe(strong);
    expect(applyTrust(strong, [{ page: "a.md" }], "machine-confirmed")).toMatchObject({
      confidence: "weak", rationale: "Top hit. Trust: wiki/a.md is unverified, below the requested machine-confirmed.",
    });
    const weak = { ...strong, confidence: "weak" as const };
    expect(applyTrust(weak, [{ page: "a.md", tier: "human-reviewed" }], "human-reviewed")).toBe(weak);
    expect(applyTrust(strong, [{ page: "a.md", tier: "unverified", lapsed: true, beforeChange: "human-reviewed" }]))
      .toMatchObject({ confidence: "strong", rationale: expect.stringContaining("wiki/a.md was human-reviewed before its last change") });
    const abstaining = { ...strong, confidence: "absent" as const, abstain: true };
    expect(applyTrust(abstaining, [{ page: "a.md" }], "human-reviewed")).toBe(abstaining);
  });
});

describe("wiki_write records generated", () => {
  it("on a new page, with the tool as the actor unless one is given", async () => {
    const wiki = fresh();
    await call(wiki, "wiki_write", { page: "pangolin-facts.md", content: PAGE("Pangolins have scales.") });
    const page = wiki.read("pangolin-facts.md")!;
    expect(page.frontmatter.generated).toEqual({ by: `agent-wiki/${VERSION}`, at: page.updated });
    expect(page.frontmatter).not.toHaveProperty("verified");

    await call(wiki, "wiki_write", { page: "other.md", content: PAGE("Aardvarks dig.").replace("Pangolin Facts", "Other"), actor: "my-agent/opus-5" });
    expect(fm(wiki, "other.md").generated).toMatchObject({ by: "my-agent/opus-5" });
    await expect(call(wiki, "wiki_write", { page: "bad.md", content: PAGE("x"), actor: "just a name" })).rejects.toThrow(/is not an OKF actor/);
  });

  it("moves generated only when the content changes", async () => {
    const wiki = fresh();
    wiki.write("yolo-history.md", "---\ntitle: History\ntype: concept\nsources: [\"https://example.com/h\"]\n---\nA timeline.");
    wiki.write("pangolin-facts.md", PAGE("Pangolins have scales. See history."));
    const first = fm(wiki).generated as { by: string; at: string };
    await wait(5);

    // tags changed, a link added, whitespace changed: a trivial edit (§5.2)
    wiki.write("pangolin-facts.md", PAGE("Pangolins have scales.  See [[yolo-history|history]].\n", "tags: [animals]\n"), undefined, { actor: "human:ana" });
    expect(fm(wiki).generated).toEqual(first);
    expect(Date.parse(wiki.read("pangolin-facts.md")!.updated!)).toBeGreaterThan(Date.parse(first.at));

    wiki.write("pangolin-facts.md", PAGE("Pangolins have keratin scales."), undefined, { actor: "human:ana" });
    const second = fm(wiki).generated as { by: string; at: string };
    expect(second.by).toBe("human:ana");
    expect(Date.parse(second.at)).toBeGreaterThan(Date.parse(first.at));
  });

  it("does not take generated or verified from the submitted frontmatter", async () => {
    const wiki = fresh();
    const forged = 'generated: { by: "human:boss", at: "2099-01-01T00:00:00Z" }\nverified:\n  - { by: "human:boss", at: "2099-01-02T00:00:00Z" }\n';
    wiki.write("pangolin-facts.md", PAGE("Pangolins have scales.", forged));
    expect(fm(wiki).generated).toMatchObject({ by: `agent-wiki/${VERSION}` });
    expect(fm(wiki)).not.toHaveProperty("verified");
    expect(okfTrust(fm(wiki))!.tier).toBe("unverified");

    // nor can a later write add, change or drop reviews
    wiki.verify("pangolin-facts.md", "human:ana");
    const reviews = fm(wiki).verified;
    wiki.write("pangolin-facts.md", PAGE("Pangolins have scales.", forged));
    expect(fm(wiki).verified).toEqual(reviews);
    wiki.write("pangolin-facts.md", PAGE("Pangolins have scales."));
    expect(fm(wiki).verified).toEqual(reviews);
  });

  it("a rewrite lapses the reviews on file even when their dates are ahead of the clock", () => {
    const wiki = fresh();
    writeFileSync(join(wiki.config.wikiDir, "future.md"), '---\ntitle: Future\ntype: concept\nsources: ["https://example.com/f"]\ngenerated: { by: ref/1, at: "2099-01-01T00:00:00Z" }\nverified:\n  - { by: "human:ana", at: "2099-01-02T00:00:00Z" }\n---\nReviewed text.\n');
    expect(okfTrust(fm(wiki, "future.md"))!.tier).toBe("human-reviewed");
    wiki.write("future.md", '---\ntitle: Future\ntype: concept\nsources: ["https://example.com/f"]\n---\nRewritten text.');
    const after = fm(wiki, "future.md");
    expect(Date.parse((after.generated as { at: string }).at)).toBeGreaterThan(Date.parse("2099-01-02T00:00:00Z"));
    expect(okfTrust(after)).toEqual({ tier: "unverified", lapsed: true, before_change: "human-reviewed" });
  });

  it("leaves a page without generated alone when its text does not change", () => {
    const wiki = fresh();
    writeFileSync(join(wiki.config.wikiDir, "old.md"), "---\ntitle: Old\ntype: concept\nsources: [\"https://example.com/o\"]\ncreated: \"2025-01-01T00:00:00.000Z\"\n---\nWritten before trust was recorded.\n");
    wiki.write("old.md", "---\ntitle: Old\ntype: concept\ntags: [legacy]\nsources: [\"https://example.com/o\"]\n---\nWritten before trust was recorded.");
    expect(fm(wiki, "old.md")).not.toHaveProperty("generated"); // how that text was made is not known
    wiki.write("old.md", "---\ntitle: Old\ntype: concept\nsources: [\"https://example.com/o\"]\n---\nRewritten now.");
    expect(fm(wiki, "old.md").generated).toMatchObject({ by: `agent-wiki/${VERSION}` });
  });
});

describe("wiki_admin verify", () => {
  it("appends a review and changes nothing else", async () => {
    const wiki = fresh();
    wiki.rawAdd("pangolin.pdf", { content: "pdf" });
    wiki.write("pangolin-facts.md", PAGE("Pangolins have scales.").replace('"https://example.com/pangolin"', "raw/pangolin.pdf"));
    const before = wiki.read("pangolin-facts.md")!;

    const r = await call(wiki, "wiki_admin", { action: "verify", page: "pangolin-facts", by: "process:nightly-check" });
    expect(r).toMatchObject({ ok: true, page: "pangolin-facts.md", verified: { by: "process:nightly-check" }, trust_tier: "machine-confirmed" });
    const human = await call(wiki, "wiki_admin", { action: "verify", page: "pangolin-facts.md", by: "human:ana" });
    expect(human.trust_tier).toBe("human-reviewed");

    const after = wiki.read("pangolin-facts.md")!;
    expect(after.frontmatter.verified).toEqual([r.verified, human.verified]);
    expect(Date.parse(human.verified.at)).toBeGreaterThanOrEqual(Date.parse((after.frontmatter.generated as { at: string }).at));
    const { verified: _v, ...rest } = after.frontmatter;
    expect(rest).toEqual(before.frontmatter);
    expect(after.content).toBe(before.content);
    expect(readFileSync(join(wiki.config.wikiDir, "log.md"), "utf-8")).toContain("| verify | pangolin-facts.md | Verified by human:ana |");
  });

  it("accepts a bare mapping on file as a list of one, and refuses what it cannot review", async () => {
    const wiki = fresh();
    mkdirSync(join(wiki.config.wikiDir, "metrics"), { recursive: true });
    writeFileSync(join(wiki.config.wikiDir, "metrics/margin.md"), '---\ntype: Metric\ntitle: Margin\ngenerated: { by: ref/1, at: "2026-11-01T00:00:00Z" }\nverified: { by: "process:nightly", at: "2026-11-02T00:00:00Z" }\n---\nRevenue minus cost.\n');
    const r = await call(wiki, "wiki_admin", { action: "verify", page: "metrics/margin.md", by: "human:ana" });
    expect(fm(wiki, "metrics/margin.md").verified).toEqual([{ by: "process:nightly", at: "2026-11-02T00:00:00Z" }, r.verified]);
    expect(r.trust_tier).toBe("human-reviewed");

    await expect(call(wiki, "wiki_admin", { action: "verify", page: "metrics/margin.md", by: "ana" })).rejects.toThrow(/is not an OKF actor/);
    await expect(call(wiki, "wiki_admin", { action: "verify", page: "nope.md", by: "human:ana" })).rejects.toThrow(/page not found/);
    await expect(call(wiki, "wiki_admin", { action: "verify", page: "index.md", by: "human:ana" })).rejects.toThrow(/generated page/);
    await expect(call(wiki, "wiki_admin", { action: "verify", page: "../outside.md", by: "human:ana" })).rejects.toThrow();
    await expect(call(wiki, "wiki_admin", { action: "verify", by: "human:ana" })).rejects.toThrow(/"page" is required/);
    await expect(call(wiki, "wiki_admin", { action: "verify", page: "metrics/margin.md" })).rejects.toThrow(/"by" is required/);
  });

  it("keeps the review in the operation log: a write cannot replace the log", async () => {
    const wiki = fresh();
    wiki.write("pangolin-facts.md", PAGE("Pangolins have scales."));
    await call(wiki, "wiki_admin", { action: "verify", page: "pangolin-facts.md", by: "human:ana" });
    const logPath = join(wiki.config.wikiDir, "log.md");
    const before = readFileSync(logPath, "utf-8");
    expect(before).toContain("| verify | pangolin-facts.md | Verified by human:ana |");

    for (const page of ["log.md", "./log.md", "LOG.md"]) {
      await expect(call(wiki, "wiki_write", { page, content: "---\ntitle: Operation Log\ntype: log\n---\n# Operation Log\n" }), page)
        .rejects.toThrow(/log\.md is the operation log/);
    }
    expect(readFileSync(logPath, "utf-8")).toBe(before);
    // A log.md in a folder is an ordinary page.
    expect((await call(wiki, "wiki_write", { page: "notes/log.md", content: "---\ntitle: Trip log\n---\nDay one.\n" })).ok).toBe(true);
  });
});

describe("trust tier in the search envelope", () => {
  async function seed(): Promise<Wiki> {
    const wiki = fresh();
    wiki.write("pangolin-facts.md", PAGE("Pangolin scales are made of keratin."));
    for (let i = 0; i < 6; i++) {
      wiki.write(`filler-${i}.md`, `---\ntitle: Filler ${i}\ntype: note\nsources: ["https://example.com/f"]\n---\nUnrelated text number ${i} about gardening.`);
    }
    return wiki;
  }
  const search = (wiki: Wiki, extra: Record<string, unknown> = {}) => call(wiki, "wiki_search", { query: "pangolin keratin", ...extra });

  it("a page reviewed by a human and then rewritten by an agent drops to unverified (§5.3)", async () => {
    const wiki = await seed();
    expect((await search(wiki)).results[0].okf).toEqual({ trust_tier: "unverified" });

    await call(wiki, "wiki_admin", { action: "verify", page: "pangolin-facts.md", by: "human:ana" });
    const reviewed = await search(wiki);
    expect(reviewed.results[0].okf).toEqual({ trust_tier: "human-reviewed" });
    expect(reviewed.evidence.rationale).not.toMatch(/Trust/);

    await wait(5);
    await call(wiki, "wiki_write", { page: "pangolin-facts.md", content: PAGE("Pangolin scales are made of keratin and weigh a fifth of the animal."), actor: "my-agent/opus-5" });
    const rewritten = await search(wiki);
    expect(rewritten.results[0].okf).toEqual({ trust_tier: "unverified", review_lapsed: true });
    expect(rewritten.evidence.confidence).toBe(reviewed.evidence.confidence); // told, not punished
    expect(rewritten.evidence.rationale).toContain("Trust: wiki/pangolin-facts.md was human-reviewed before its last change and has not been reviewed since.");
    expect(fm(wiki).verified).toHaveLength(1); // the old review stays as history

    await call(wiki, "wiki_admin", { action: "verify", page: "pangolin-facts.md", by: "human:ana" });
    const again = await search(wiki);
    expect(again.results[0].okf).toEqual({ trust_tier: "human-reviewed" });
    expect(again.evidence.rationale).not.toMatch(/Trust/);
  });

  it("a trivial edit keeps the review current", async () => {
    const wiki = await seed();
    await call(wiki, "wiki_admin", { action: "verify", page: "pangolin-facts.md", by: "human:ana" });
    await wait(5);
    await call(wiki, "wiki_write", { page: "pangolin-facts.md", content: PAGE("Pangolin scales  are made of keratin.\n", "tags: [animals]\n") });
    expect((await search(wiki)).results[0].okf).toEqual({ trust_tier: "human-reviewed" });
  });

  it("min_trust lowers a strong envelope when the top page is below the tier asked for", async () => {
    const wiki = await seed();
    const plain = await search(wiki);
    expect(plain.evidence.confidence).toBe("strong");

    const strict = await search(wiki, { min_trust: "human-reviewed" });
    expect(strict.evidence.confidence).toBe("weak");
    expect(strict.evidence.rationale).toContain("Trust: wiki/pangolin-facts.md is unverified, below the requested human-reviewed.");

    await call(wiki, "wiki_admin", { action: "verify", page: "pangolin-facts.md", by: "process:nightly" });
    expect((await search(wiki, { min_trust: "machine-confirmed" })).evidence.confidence).toBe("strong");
    expect((await search(wiki, { min_trust: "human-reviewed" })).evidence.confidence).toBe("weak");
    await call(wiki, "wiki_admin", { action: "verify", page: "pangolin-facts.md", by: "human:ana" });
    expect((await search(wiki, { min_trust: "human-reviewed" })).evidence.confidence).toBe("strong");

    await expect(search(wiki, { min_trust: "gold" })).rejects.toThrow(/unknown tier "gold"/);
  });
});
