/**
 * Fetching raw files again from where they came from (raw_ingest mode refresh): what
 * changed upstream becomes the next version of the file, what did not adds nothing, and the
 * pages written from the earlier version are listed. Network calls are stubbed.
 */

import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { hostResolver } from "./fetch-guard.js";
import { formatRawRefresh } from "./cli-format.js";

const BASE = mkdtempSync(join(tmpdir(), "raw-refresh-test-"));
let n = 0;
const fresh = () => Wiki.init(join(BASE, `ws-${++n}`));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const call = async (wiki: Wiki, tool: string, args: Record<string, unknown>) =>
  JSON.parse(await handleTool(wiki, tool, args) as string);
const meta = (wiki: Wiki, path: string) =>
  yaml.load(readFileSync(join(wiki.config.rawDir, `${path}.meta.yaml`), "utf-8")) as Record<string, unknown>;

/** What each URL answers now; change it between calls to change "upstream". */
let upstream: Record<string, { body: string; type: string } | number> = {};

beforeEach(() => {
  upstream = {};
  vi.spyOn(hostResolver, "lookup").mockResolvedValue(["93.184.215.14"]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const hit = Object.entries(upstream).find(([prefix]) => url.startsWith(prefix))?.[1];
    if (hit === undefined) return new Response("not routed", { status: 404 });
    if (typeof hit === "number") return new Response("failed", { status: hit, statusText: "Error" });
    return new Response(hit.body, { status: 200, headers: { "content-type": hit.type } });
  });
  process.env.CONFLUENCE_API_TOKEN = "someone@example.com:token";
  process.env.JIRA_API_TOKEN = "someone@example.com:token";
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CONFLUENCE_API_TOKEN;
  delete process.env.JIRA_API_TOKEN;
});

const text = (body: string) => ({ body, type: "text/plain" });
const json = (body: unknown) => ({ body: JSON.stringify(body), type: "application/json" });
const page = (title: string, body: string, source: string) =>
  `---\ntitle: ${title}\ntype: concept\nsources: [${source}]\n---\n${body}`;

describe("raw_ingest mode refresh", () => {
  it("adds what changed at a URL as the next version, lists the pages written from the earlier one, and adds nothing when nothing changed", async () => {
    const wiki = fresh();
    upstream["https://example.com/retention.txt"] = text("Snapshots are kept for 14 days.");
    await handleTool(wiki, "raw_fetch", { url: "https://example.com/retention.txt" });
    await call(wiki, "wiki_write", { page: "retention.md", content: page("Retention", "Snapshots are kept for 14 days.", "raw/retention.txt") });

    const same = await call(wiki, "raw_ingest", { mode: "refresh" });
    expect(same).toMatchObject({ ok: true, checked: 1, updated: [], unchanged: 1 });
    expect(same.next).toBe("Nothing changed upstream.");

    upstream["https://example.com/retention.txt"] = text("Snapshots are kept for 30 days.");
    const changed = await call(wiki, "raw_ingest", { mode: "refresh" });
    expect(changed).toMatchObject({
      checked: 1,
      updated: [{ path: "raw/retention_v2.txt", supersedes: "raw/retention.txt" }],
      unchanged: 0,
      affected_pages: ["retention.md"],
    });
    expect(readFileSync(join(wiki.config.rawDir, "retention_v2.txt"), "utf-8")).toBe("Snapshots are kept for 30 days.");
    expect(readFileSync(join(wiki.config.rawDir, "retention.txt"), "utf-8")).toBe("Snapshots are kept for 14 days."); // immutable
    expect(meta(wiki, "retention_v2.txt")).toMatchObject({ path: "retention_v2.txt", sourceUrl: "https://example.com/retention.txt", mimeType: "text/plain" });

    // The latest version is what the next refresh compares with.
    expect(await call(wiki, "raw_ingest", { mode: "refresh", paths: ["raw/retention.txt"] })).toMatchObject({ checked: 1, updated: [], unchanged: 1 });
    expect(existsSync(join(wiki.config.rawDir, "retention_v3.txt"))).toBe(false);

    // The page is due for a rewrite.
    const worklist = await call(wiki, "wiki_admin", { action: "worklist" });
    expect(worklist.items.find((i: { page: string }) => i.page === "retention.md")).toMatchObject({ kind: "rewrite" });
  });

  it("takes an HTML page whose text is the same as unchanged, whatever its markup", async () => {
    const wiki = fresh();
    const html = (nonce: string, words: string) =>
      `<html><head><script nonce="${nonce}">track()</script><style>p{}</style></head><body><p>${words}</p></body></html>`;
    upstream["https://example.com/limits.html"] = { body: html("a1", "Uploads up to 50 MB."), type: "text/html; charset=utf-8" };
    await handleTool(wiki, "raw_fetch", { url: "https://example.com/limits.html" });

    upstream["https://example.com/limits.html"] = { body: html("b2", "Uploads   up to 50 MB."), type: "text/html" };
    expect(await call(wiki, "raw_ingest", { mode: "refresh" })).toMatchObject({ updated: [], unchanged: 1 });

    upstream["https://example.com/limits.html"] = { body: html("c3", "Uploads up to 100 MB."), type: "text/html" };
    expect((await call(wiki, "raw_ingest", { mode: "refresh" })).updated).toEqual([{ path: "raw/limits_v2.html", supersedes: "raw/limits.html" }]);
  });

  it("reports what it could not fetch, and a file that came from nowhere, and goes on with the rest", async () => {
    const wiki = fresh();
    upstream["https://example.com/a.txt"] = text("A");
    upstream["https://example.com/b.txt"] = text("B");
    await handleTool(wiki, "raw_fetch", { url: "https://example.com/a.txt" });
    await handleTool(wiki, "raw_fetch", { url: "https://example.com/b.txt" });
    wiki.rawAdd("notes.md", { content: "Written here." });

    upstream["https://example.com/a.txt"] = 503;
    upstream["https://example.com/b.txt"] = text("B, changed");
    const r = await call(wiki, "raw_ingest", { mode: "refresh", paths: ["a.txt", "raw/b.txt", "raw/notes.md"] });
    expect(r.checked).toBe(2);
    expect(r.updated).toEqual([{ path: "raw/b_v2.txt", supersedes: "raw/b.txt" }]);
    expect(r.failed).toEqual([
      { path: "raw/notes.md", error: expect.stringMatching(/was not fetched from a URL, Confluence or Jira/) },
      { path: "raw/a.txt", error: expect.stringMatching(/HTTP 503/) },
    ]);
    expect(r.next).toBe("No page cites the files that changed.");
    expect(existsSync(join(wiki.config.rawDir, "a_v2.txt"))).toBe(false);
    // Nothing left behind by the download.
    expect(readFileSync(join(wiki.config.rawDir, "a.txt"), "utf-8")).toBe("A");
  });

  it("says so when no raw file came from anywhere", async () => {
    const wiki = fresh();
    wiki.rawAdd("notes.md", { content: "Written here." });
    const r = await call(wiki, "raw_ingest", { mode: "refresh" });
    expect(r).toMatchObject({ checked: 0, updated: [], unchanged: 0 });
    expect(formatRawRefresh(r)).toBe("No raw file was fetched from a URL, Confluence or Jira: there is nothing to fetch again.");
  });

  it("imports a Confluence page again as a new version when it was edited, and leaves the page tree alone", async () => {
    const wiki = fresh();
    const confluence = (html: string, version: number, title = "Release Checklist", id = "42") =>
      json({ id, title, body: { storage: { value: html } }, version: { createdAt: "2026-11-01T10:00:00Z", number: version }, createdAt: "2026-01-01T08:00:00Z" });
    upstream["https://acme.atlassian.net/wiki/api/v2/pages/42?"] = confluence("<p>Tag the release on Friday.</p>", 3);
    upstream["https://acme.atlassian.net/wiki/api/v2/pages/42/attachments"] = json({ results: [] });
    upstream["https://acme.atlassian.net/wiki/api/v2/pages/42/children"] = json({ results: [] });
    const first = await call(wiki, "raw_ingest", { mode: "import_confluence", url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/42/Release-Checklist" });
    expect(first.files).toEqual(["confluence/ENG/release-checklist.html"]);
    expect(first).not.toHaveProperty("new_versions");
    const tree = readFileSync(join(wiki.config.rawDir, "confluence/ENG/_tree.yaml"), "utf-8");
    await call(wiki, "wiki_write", { page: "release.md", content: page("Release", "Tag the release on Friday.", "raw/confluence/ENG/release-checklist.html") });

    expect(await call(wiki, "raw_ingest", { mode: "refresh" })).toMatchObject({ checked: 1, updated: [], unchanged: 1 });

    upstream["https://acme.atlassian.net/wiki/api/v2/pages/42?"] = confluence("<p>Tag the release on Thursday.</p>", 4);
    const r = await call(wiki, "raw_ingest", { mode: "refresh" });
    expect(r).toMatchObject({
      updated: [{ path: "raw/confluence/ENG/release-checklist_v2.html", supersedes: "raw/confluence/ENG/release-checklist.html" }],
      affected_pages: ["release.md"],
    });
    expect(meta(wiki, "confluence/ENG/release-checklist_v2.html")).toMatchObject({
      sourceUrl: "https://acme.atlassian.net/wiki/spaces/ENG/pages/42",
      confluence: { version: { number: 4 } },
      importOptions: { authEnv: "CONFLUENCE_API_TOKEN" },
    });
    expect(readFileSync(join(wiki.config.rawDir, "confluence/ENG/_tree.yaml"), "utf-8")).toBe(tree);

    // Importing it again by hand does the same: no new version, the same file.
    const again = await call(wiki, "raw_ingest", { mode: "import_confluence", url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/42/Release-Checklist" });
    expect(again.files).toEqual([]);
    expect(again.tree.file).toBe("confluence/ENG/release-checklist_v2.html");

    // Renamed upstream and edited: the page goes on in its chain, not in a file of its new title.
    upstream["https://acme.atlassian.net/wiki/api/v2/pages/42?"] = confluence("<p>Tag the release on Wednesday.</p>", 5, "Release Process");
    const renamed = await call(wiki, "raw_ingest", { mode: "refresh" });
    expect(renamed).toMatchObject({
      updated: [{ path: "raw/confluence/ENG/release-checklist_v3.html", supersedes: "raw/confluence/ENG/release-checklist_v2.html" }],
      affected_pages: ["release.md"],
    });
    expect(existsSync(join(wiki.config.rawDir, "confluence/ENG/release-process.html"))).toBe(false);
    expect(meta(wiki, "confluence/ENG/release-checklist_v3.html").description).toBe("Confluence: Release Process");

    // Another page that takes the old title is no version of this one: it gets a name with its id.
    upstream["https://acme.atlassian.net/wiki/api/v2/pages/43?"] = confluence("<p>Freeze merges a day before.</p>", 1, "Release Checklist", "43");
    upstream["https://acme.atlassian.net/wiki/api/v2/pages/43/attachments"] = json({ results: [] });
    upstream["https://acme.atlassian.net/wiki/api/v2/pages/43/children"] = json({ results: [] });
    const other = await call(wiki, "raw_ingest", { mode: "import_confluence", url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/43/Release-Checklist" });
    expect(other.files).toEqual(["confluence/ENG/release-checklist-43.html"]);
    expect(other).not.toHaveProperty("new_versions");

    // Moved to another space, imported by its new address: the same page, by its id.
    upstream["https://acme.atlassian.net/wiki/api/v2/pages/42?"] = confluence("<p>Tag the release on Tuesday.</p>", 6, "Release Process");
    const moved = await call(wiki, "raw_ingest", { mode: "import_confluence", url: "https://acme.atlassian.net/wiki/spaces/OPS/pages/42/Release-Process" });
    expect(moved).toMatchObject({
      new_versions: [{ path: "raw/confluence/ENG/release-checklist_v4.html", supersedes: "raw/confluence/ENG/release-checklist_v3.html" }],
      affected_pages: ["release.md"],
    });
    expect(meta(wiki, "confluence/ENG/release-checklist_v4.html").sourceUrl).toBe("https://acme.atlassian.net/wiki/spaces/OPS/pages/42");
  });

  it("imports a Jira issue again as a new version when it changed, not when someone only looked at it", async () => {
    const wiki = fresh();
    const issue = (status: string, lastViewed: string) => json({
      key: "SHOP-7",
      fields: {
        summary: "Checkout button hidden on small screens",
        status: { name: status },
        issuetype: { name: "Bug" },
        priority: { name: "High" },
        lastViewed,
        comment: { comments: [{ id: "1", created: "2026-11-02T09:00:00.000+0000", author: { displayName: "Kim" }, body: "Seen on phones." }] },
      },
      renderedFields: { comment: { comments: [{ id: "1", created: "Yesterday 9:00 AM", author: { displayName: "Kim" }, body: "<p>Seen on phones.</p>" }] } },
    });
    upstream["https://shop.atlassian.net/rest/api/3/issue/SHOP-7?"] = issue("Open", "2026-12-01T10:00:00.000+0000");
    await call(wiki, "raw_ingest", { mode: "import_jira", url: "https://shop.atlassian.net/browse/SHOP-7", include_links: false });
    expect(readFileSync(join(wiki.config.rawDir, "jira/SHOP-7/SHOP-7.md"), "utf-8")).toContain("### Kim — 2026-11-02");
    expect(meta(wiki, "jira/SHOP-7/SHOP-7.md").importOptions).toEqual({ authEnv: "JIRA_API_TOKEN", includeComments: true, includeAttachments: true, includeLinks: false });

    upstream["https://shop.atlassian.net/rest/api/3/issue/SHOP-7?"] = issue("Open", "2026-12-07T08:00:00.000+0000");
    expect(await call(wiki, "raw_ingest", { mode: "refresh" })).toMatchObject({ checked: 2, updated: [], unchanged: 2 });
    await call(wiki, "wiki_write", { page: "checkout.md", content: page("Checkout", "The checkout button is hidden on small screens.", "raw/jira/SHOP-7/SHOP-7.json") });

    upstream["https://shop.atlassian.net/rest/api/3/issue/SHOP-7?"] = issue("Done", "2026-12-07T08:00:00.000+0000");
    const r = await call(wiki, "raw_ingest", { mode: "refresh", paths: ["raw/jira/SHOP-7/SHOP-7.md"] });
    // Asked for the Markdown, the fetch writes the JSON export's next version too: it is
    // reported, and so is the page written from it.
    expect(r.checked).toBe(2);
    expect([...r.updated].sort((a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path))).toEqual([
      { path: "raw/jira/SHOP-7/SHOP-7_v2.json", supersedes: "raw/jira/SHOP-7/SHOP-7.json" },
      { path: "raw/jira/SHOP-7/SHOP-7_v2.md", supersedes: "raw/jira/SHOP-7/SHOP-7.md" },
    ]);
    expect(r.affected_pages).toEqual(["checkout.md"]);
    expect(readFileSync(join(wiki.config.rawDir, "jira/SHOP-7/SHOP-7.md"), "utf-8")).toContain("| Status | Open |"); // immutable

    // Imported again by hand without comments: only the Markdown changes, and a later
    // refresh keeps that setting, though the JSON's sidecar still holds the earlier one.
    await call(wiki, "raw_ingest", { mode: "import_jira", url: "https://shop.atlassian.net/browse/SHOP-7", include_links: false, include_comments: false });
    expect(existsSync(join(wiki.config.rawDir, "jira/SHOP-7/SHOP-7_v3.md"))).toBe(true);
    expect(existsSync(join(wiki.config.rawDir, "jira/SHOP-7/SHOP-7_v3.json"))).toBe(false);
    upstream["https://shop.atlassian.net/rest/api/3/issue/SHOP-7?"] = issue("Closed", "2026-12-07T08:00:00.000+0000");
    await call(wiki, "raw_ingest", { mode: "refresh" });
    const v4 = readFileSync(join(wiki.config.rawDir, "jira/SHOP-7/SHOP-7_v4.md"), "utf-8");
    expect(v4).toContain("| Status | Closed |");
    expect(v4).not.toContain("### Kim");
  });

  it("keeps the options of an import that changed nothing, for the next refresh", async () => {
    const wiki = fresh();
    const issue = (comments: Array<{ id: string; body: string }>) => json({
      key: "SHOP-9",
      fields: {
        summary: "Search ignores accents",
        status: { name: "Open" },
        comment: { comments: comments.map((c) => ({ ...c, created: "2026-11-03T09:00:00.000+0000", author: { displayName: "Ana" } })) },
      },
      renderedFields: { comment: { comments: comments.map((c) => ({ ...c, created: "Today", author: { displayName: "Ana" }, body: `<p>${c.body}</p>` })) } },
    });
    upstream["https://shop.atlassian.net/rest/api/3/issue/SHOP-9?"] = issue([]);
    await call(wiki, "raw_ingest", { mode: "import_jira", url: "https://shop.atlassian.net/browse/SHOP-9", include_links: false });
    // No comments yet: without them the files are the same, but the setting is kept.
    const again = await call(wiki, "raw_ingest", { mode: "import_jira", url: "https://shop.atlassian.net/browse/SHOP-9", include_links: false, include_comments: false });
    expect(again).not.toHaveProperty("new_versions");
    expect(meta(wiki, "jira/SHOP-9/SHOP-9.md").importOptions).toMatchObject({ includeComments: false });
    expect(meta(wiki, "jira/SHOP-9/SHOP-9.json").importOptions).toMatchObject({ includeComments: false });

    upstream["https://shop.atlassian.net/rest/api/3/issue/SHOP-9?"] = issue([{ id: "1", body: "Also on mobile." }]);
    await call(wiki, "raw_ingest", { mode: "refresh" });
    // The JSON export holds the comment either way; the Markdown, asked without, is as it was.
    expect(existsSync(join(wiki.config.rawDir, "jira/SHOP-9/SHOP-9_v2.json"))).toBe(true);
    expect(existsSync(join(wiki.config.rawDir, "jira/SHOP-9/SHOP-9_v2.md"))).toBe(false);
  });

  it("prints what changed and what is due", () => {
    expect(formatRawRefresh({
      checked: 3,
      updated: [{ path: "raw/limits_v2.html", supersedes: "raw/limits.html" }],
      unchanged: 1,
      failed: [{ path: "raw/a.txt", error: "Download failed: HTTP 503" }],
      affected_pages: ["upload-limit.md"],
    })).toBe([
      "Fetched 3 file(s) again: 1 changed upstream, 1 unchanged.",
      "  raw/limits_v2.html, a newer version of raw/limits.html",
      "1 could not be fetched:",
      "  raw/a.txt: Download failed: HTTP 503",
      "1 page(s) were written from an earlier version and are due for a rewrite:",
      "  upload-limit.md",
      "-> Check them against the new versions and write them again. agent-wiki worklist lists everything that is due.",
    ].join("\n"));
  });
});
