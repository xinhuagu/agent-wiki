import { describe, it, expect } from "vitest";
import {
  extractLinks,
  isExactLink,
  isOkfReservedFile,
  lifecycleConcerns,
  okfLifecycle,
  okfTrustTier,
  parseOkfTimestamp,
  readSources,
  readTags,
  resolveBundlePath,
  scanLinks,
} from "./okf-compat.js";

describe("readSources", () => {
  it("reads agent-wiki strings and OKF mappings alike", () => {
    expect(readSources(["raw/report.md", "https://example.com/a"])).toEqual(["raw/report.md", "https://example.com/a"]);
    expect(readSources([
      { id: "ga4", resource: "https://example.com/schema", title: "Schema", usage_count: 5000 },
      { resource: "/tables/customers.md" },
      "raw/notes.md",
    ])).toEqual(["https://example.com/schema", "/tables/customers.md", "raw/notes.md"]);
  });
  it("ignores an entry without resource, and treats empty values as absent", () => {
    expect(readSources([{ id: "x", title: "no resource" }, { resource: "  " }, null, ""])).toEqual([]);
    expect(readSources(null)).toEqual([]);
    expect(readSources(undefined)).toEqual([]);
    expect(readSources("")).toEqual([]);
    expect(readSources([])).toEqual([]);
  });
  it("accepts one item without the list dash", () => {
    expect(readSources({ resource: "https://example.com/one" })).toEqual(["https://example.com/one"]);
    expect(readSources("raw/one.md")).toEqual(["raw/one.md"]);
  });
});

describe("readTags", () => {
  it("keeps a scalar as one tag and does not split at commas", () => {
    expect(readTags("finance, retail")).toEqual(["finance, retail"]);
    expect(readTags(["a", 2, null, ""])).toEqual(["a", "2"]);
    expect(readTags(null)).toEqual([]);
  });
});

describe("resolveBundlePath", () => {
  it("resolves a leading slash from the root and anything else from the file's directory", () => {
    expect(resolveBundlePath("/tables/customers.md", "metrics/gm.md")).toBe("tables/customers.md");
    expect(resolveBundlePath("./other.md", "metrics/gm.md")).toBe("metrics/other.md");
    expect(resolveBundlePath("../tables/orders.md", "metrics/gm.md")).toBe("tables/orders.md");
    expect(resolveBundlePath("other.md", "gm.md")).toBe("other.md");
  });
  it("drops fragments and queries and decodes percent-encoding", () => {
    expect(resolveBundlePath("my%20concept.md#schema", "a.md")).toBe("my concept.md");
    expect(resolveBundlePath("b.md?x=1", "a.md")).toBe("b.md");
    expect(resolveBundlePath("#top", "a.md")).toBeNull();
  });
  it("returns null for URLs and for targets that leave the root", () => {
    expect(resolveBundlePath("https://example.com/x.md", "a.md")).toBeNull();
    expect(resolveBundlePath("mailto:a@example.com", "a.md")).toBeNull();
    expect(resolveBundlePath("//cdn.example.com/x.md", "a.md")).toBeNull();
    expect(resolveBundlePath("../outside.md", "a.md")).toBeNull();
    expect(resolveBundlePath("/../outside.md", "a.md")).toBeNull();
    expect(resolveBundlePath("", "a.md")).toBeNull();
  });
});

describe("extractLinks", () => {
  it("returns wikilinks as written and Markdown links as exact root paths, once each, in order", () => {
    const body = [
      "See [[alpha]] and [[topic/beta|Beta]].",
      "Join on the [customers table](/tables/customers.md#schema) and [its sibling](./orders.md).",
      "Again [[alpha]] and [customers](/tables/customers.md).",
    ].join("\n");
    expect(extractLinks(body, "tables/overview.md")).toEqual(["alpha", "topic/beta", "/tables/customers", "/tables/orders"]);
    expect(isExactLink("/tables/customers")).toBe(true);
    expect(isExactLink("alpha")).toBe(false);
  });
  it("counts full, collapsed and shortcut reference links", () => {
    const body = [
      "See [the metric][gm], [gm][] and [orders].",
      "Not a link: [undefined label] and [x]: inline text.",
      "",
      "[gm]: ../metrics/gross-margin.md \"Gross margin\"",
      "[orders]: /tables/orders.md",
    ].join("\n");
    expect(extractLinks(body, "tables/a.md")).toEqual(["/metrics/gross-margin", "/tables/orders"]);
  });
  it("ignores URLs, images, assets, directories and links inside fenced or inline code", () => {
    const body = [
      "[site](https://example.com/page.md) ![diagram](./diagram.md) [chart](viz.html) [dir](tables/)",
      "`[inline](./code.md)`",
      "```",
      "[fenced](./fenced.md)",
      "```",
      "[real](./real.md)",
    ].join("\n");
    expect(extractLinks(body, "a.md")).toEqual(["/real"]);
  });
  it("skips indented code blocks but not indented text in a paragraph or a list", () => {
    const body = [
      "A paragraph.",
      "",
      "    [example](not-a-real-page.md)",
      "",
      "    [second line of code](also-not-real.md)",
      "Back to prose with [one](one.md),",
      "    a lazy continuation with [two](two.md).",
      "",
      "- an item",
      "",
      "    still the item: [three](three.md)",
      "",
      "After the list.",
      "",
      "\t[tabbed code](tabbed.md)",
    ].join("\n");
    expect(extractLinks(body, "a.md")).toEqual(["/one", "/two", "/three"]);
  });
  it("reads destinations in angle brackets and with balanced parentheses", () => {
    const body = [
      "[overview](<my concept.md>) and [table](orders(legacy).md) and [nested](a(b(c)).md \"t\")",
      "[encoded](my%20other.md) and [titled](<with space.md> 'title')",
      "[text [with] brackets](bracketed.md)",
      "[unbalanced](broken(.md) and [no close](<never.md and [empty]()",
    ].join("\n");
    expect(extractLinks(body, "a.md")).toEqual([
      "/my concept", "/orders(legacy)", "/a(b(c))", "/my other", "/with space", "/bracketed",
    ]);
    expect(extractLinks("[ref]\n\n[ref]: <dir/my page.md>", "a.md")).toEqual(["/dir/my page"]);
  });
  it("closes a fence only with a run at least as long, of the same character", () => {
    const outer = [
      "````markdown",
      "```",
      "[example](missing.md)",
      "```",
      "[still code](also-missing.md)",
      "````",
      "[after](after.md)",
    ].join("\n");
    expect(extractLinks(outer, "a.md")).toEqual(["/after"]);
    const tilde = ["~~~", "```", "[in tilde block](x.md)", "~~~", "[out](out.md)"].join("\n");
    expect(extractLinks(tilde, "a.md")).toEqual(["/out"]);
    const unclosed = ["[before](before.md)", "```", "[never closed](x.md)", "more [text](y.md)"].join("\n");
    expect(extractLinks(unclosed, "a.md")).toEqual(["/before"]);
  });
  it("recognises fences inside blockquotes and list items", () => {
    const quoted = ["> ```", "> [example](missing.md)", "> ```", "> [quoted prose](quoted.md)"].join("\n");
    expect(extractLinks(quoted, "a.md")).toEqual(["/quoted"]);
    const listed = ["- step one:", "", "  ```sh", "  [in list fence](x.md)", "  ```", "- ```", "  [same line fence](y.md)", "  ```", "- [item](item.md)"].join("\n");
    expect(extractLinks(listed, "a.md")).toEqual(["/item"]);
    const nested = ["> - ~~~", ">   [deep](z.md)", ">   ~~~", "> [out](out.md)"].join("\n");
    expect(extractLinks(nested, "a.md")).toEqual(["/out"]);
  });
  it("skips code spans with any number of backticks, also across a line break", () => {
    const body = "`` a ` [x](x.md) `` then [real](real.md) and ```[y](y.md)``` end";
    expect(extractLinks(body, "a.md")).toEqual(["/real"]);
    const multiline = "Before `Example:\n[link](missing.md)` after [kept](kept.md).\n\nA stray ` backtick\n\n[next paragraph](next.md) and ` another.";
    expect(extractLinks(multiline, "a.md")).toEqual(["/kept", "/next"]);
  });
  it("removes backslash escapes from a destination", () => {
    expect(extractLinks("[legacy](orders\\(legacy\\).md) and [u](a\\_b.md)", "a.md")).toEqual(["/orders(legacy)", "/a_b"]);
    expect(extractLinks("[r]\n\n[r]: c\\_d.md", "a.md")).toEqual(["/c_d"]);
  });
  it("does not read the inside of a wikilink as a Markdown link", () => {
    expect(extractLinks("[[a|label]](x.md) and [b](b.md)", "p.md")).toEqual(["a", "/b"]);
  });
  it("reports the line each link is on", () => {
    const body = "intro\n[[alpha]] then [b](b.md)\n\n[c]\n\n[c]: c.md";
    expect(scanLinks(body, "p.md")).toEqual([
      { link: "alpha", line: 1 }, { link: "/b", line: 1 }, { link: "/c", line: 3 },
    ]);
  });
});

describe("isOkfReservedFile", () => {
  it("is true for index.md and log.md at any level, and for nothing else", () => {
    for (const p of ["index.md", "log.md", "tables/index.md", "a/b/log.md", "a\\log.md"]) expect(isOkfReservedFile(p)).toBe(true);
    for (const p of ["changelog.md", "tables/orders.md", "log.md.bak", "logs/2026.md", "timeline.md"]) expect(isOkfReservedFile(p)).toBe(false);
  });
});

describe("parseOkfTimestamp", () => {
  it("accepts a date-time with an offset and a date only", () => {
    expect(parseOkfTimestamp("2026-06-30T14:00:00Z")).toBe(Date.UTC(2026, 5, 30, 14));
    expect(parseOkfTimestamp("2026-06-30T16:00:00+02:00")).toBe(Date.UTC(2026, 5, 30, 14));
    expect(parseOkfTimestamp("2026-06-30")).toBe(Date.UTC(2026, 5, 30));
    expect(parseOkfTimestamp(new Date(Date.UTC(2026, 5, 30)))).toBe(Date.UTC(2026, 5, 30));
  });
  it("rejects a date-time without an offset and anything else", () => {
    expect(parseOkfTimestamp("2026-06-30T14:00:00")).toBeNull();
    expect(parseOkfTimestamp("next quarter")).toBeNull();
    expect(parseOkfTimestamp(20260630)).toBeNull();
    expect(parseOkfTimestamp(null)).toBeNull();
  });
});

describe("okfTrustTier", () => {
  const generated = { by: "reference_agent/gemini-2.5-pro", at: "2026-06-20T00:00:00Z" };
  it("is undefined for a page that carries no trust fields", () => {
    expect(okfTrustTier({ title: "native page", sources: ["raw/a.md"] })).toBeUndefined();
  });
  it("is unverified when generated but never verified", () => {
    expect(okfTrustTier({ generated })).toBe("unverified");
  });
  it("counts only verifications at or after generated.at", () => {
    expect(okfTrustTier({ generated, verified: [{ by: "human:ana", at: "2026-06-19T00:00:00Z" }] })).toBe("unverified");
    expect(okfTrustTier({ generated, verified: [{ by: "human:ana", at: "2026-06-20T00:00:00Z" }] })).toBe("human-reviewed");
    expect(okfTrustTier({
      generated,
      verified: [{ by: "human:ana", at: "2026-06-01T00:00:00Z" }, { by: "process:nightly", at: "2026-06-25T02:00:00Z" }],
    })).toBe("machine-confirmed");
  });
  it("gives the human tier only to human: actors", () => {
    expect(okfTrustTier({ generated, verified: [{ by: "team:finance", at: "2026-06-25T00:00:00Z" }] })).toBe("machine-confirmed");
    expect(okfTrustTier({ generated, verified: [{ by: "auditbot/1.2", at: "2026-06-25T00:00:00Z" }] })).toBe("machine-confirmed");
  });
  it("treats all events as current when generated is absent, accepts a bare mapping, skips incomplete events", () => {
    expect(okfTrustTier({ verified: { by: "human:ana", at: "2020-01-01" } })).toBe("human-reviewed");
    expect(okfTrustTier({ generated, verified: [{ by: "human:ana" }, { at: "2026-06-25T00:00:00Z" }] })).toBe("unverified");
  });
});

describe("okfLifecycle", () => {
  const now = Date.UTC(2026, 11, 6);
  it("a page with no lifecycle fields is current and makes no staleness statement", () => {
    const lc = okfLifecycle({ title: "x" }, "a.md", now);
    expect(lc).toEqual({ current: true, staleness: "unset" });
    expect(lifecycleConcerns(lc)).toEqual([]);
  });
  it("deprecated follows superseded_by; draft and unknown values are not current", () => {
    const dep = okfLifecycle({ status: "deprecated", superseded_by: "/metrics/gross-margin.md" }, "metrics/old.md", now);
    expect(dep).toMatchObject({ status: "deprecated", current: false, supersededBy: "metrics/gross-margin.md" });
    expect(lifecycleConcerns(dep)).toEqual(["is deprecated, superseded by wiki/metrics/gross-margin.md"]);
    expect(okfLifecycle({ status: "draft" }, "a.md", now).current).toBe(false);
    expect(okfLifecycle({ status: "archived" }, "a.md", now)).toMatchObject({ status: "archived", current: false });
    expect(okfLifecycle({ status: "stable" }, "a.md", now).current).toBe(true);
    // superseded_by means something only on a deprecated page
    expect(okfLifecycle({ status: "stable", superseded_by: "/b.md" }, "a.md", now).supersededBy).toBeUndefined();
  });
  it("is stale on or after stale_after, and never fresh when the value cannot be read", () => {
    expect(okfLifecycle({ stale_after: "2026-12-06T00:00:00Z" }, "a.md", now).staleness).toBe("stale");
    expect(okfLifecycle({ stale_after: "2026-12-07" }, "a.md", now).staleness).toBe("fresh");
    const bad = okfLifecycle({ stale_after: "soon" }, "a.md", now);
    expect(bad.staleness).toBe("malformed");
    expect(lifecycleConcerns(bad)[0]).toContain("not treated as fresh");
    expect(okfLifecycle({ stale_after: null }, "a.md", now).staleness).toBe("unset");
    expect(okfLifecycle({ stale_after: "" }, "a.md", now).staleness).toBe("unset");
  });
});
