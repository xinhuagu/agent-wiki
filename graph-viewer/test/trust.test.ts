import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePage } from "../src/parse.js";
import { pageTrust, readTrustIndexes, type TrustIndexes } from "../src/trust.js";

const none: TrustIndexes = { contradictions: {}, drift: {}, sourceCheck: {} };
const page = (path: string, frontmatter: string, body = "Text.") => parsePage(path, `---\n${frontmatter}\n---\n${body}`);
const NOW = Date.parse("2026-12-07T00:00:00Z");

describe("pageTrust", () => {
  it("grounds a page that cites sources, and says when one cites none", () => {
    expect(pageTrust(page("a.md", "title: A\nsources: [raw/a.md]"), none, NOW)).toEqual({ level: "grounded", reasons: [] });
    expect(pageTrust(page("b.md", "title: B"), none, NOW)).toEqual({ level: "ungrounded", reasons: ["cites no source"] });
    // One source, not in a list, is a source.
    expect(pageTrust(page("d.md", "title: D\nsources: raw/report.md"), none, NOW).level).toBe("grounded");
    expect(pageTrust(page("c.md", "title: C\ntype: synthesis"), none, NOW).level).toBe("grounded");
  });

  it("marks a page another page contradicts, whose source moved on, or that says otherwise than its source", () => {
    const idx: TrustIndexes = {
      contradictions: { "a.md": [{ page: "b.md", claim: "kept for ? days" }, { page: "b.md", claim: "runs at ?" }] },
      drift: { "a.md": [{ source: "raw/backup.md", reason: "superseded", newerVersion: "raw/backup_v2.md" }, { source: "raw/old.md", reason: "missing" }] },
      sourceCheck: {
        "a.md": {
          mismatches: [
            { pageSays: "Snapshots are kept for 14 days.", pageValue: "14 days", source: "raw/backup.md", sourceSays: "Snapshots are kept for 30 days.", sourceValue: "30 days" },
            // An index without the values: the sentences stand in.
            { pageSays: "Restores take 2 hours.", source: "raw/backup.md", sourceSays: "Restores take 4 hours." },
          ],
        },
      },
    };
    expect(pageTrust(page("a.md", "title: A\nsources: [raw/backup.md]"), idx, NOW)).toEqual({
      level: "attention",
      reasons: [
        "b.md says otherwise",
        "raw/backup.md has a newer version (raw/backup_v2.md)",
        "raw/old.md is gone",
        "says 14 days where raw/backup.md says 30 days",
        'says "Restores take 2 hours." where raw/backup.md says "Restores take 4 hours."',
      ],
    });
  });

  it("asks for a check on values from nowhere, drafts and pages past stale_after; a deprecated page is retired whatever else", () => {
    const idx: TrustIndexes = { ...none, sourceCheck: { "a.md": { notInSources: [{ value: "40 minutes" }, { value: "2019" }] } } };
    expect(pageTrust(page("a.md", "title: A\nsources: [raw/a.md]"), idx, NOW)).toEqual({
      level: "check", reasons: ["states 40 minutes, 2019, which none of its sources contains"],
    });
    expect(pageTrust(page("d.md", "title: D\nstatus: draft\nsources: [raw/a.md]"), none, NOW).reasons).toEqual(["a draft, not yet reviewed"]);
    expect(pageTrust(page("s.md", "title: S\nstale_after: 2026-06-01\nsources: [raw/a.md]"), none, NOW)).toEqual({
      level: "check", reasons: ["past its stale_after (2026-06-01)"],
    });
    expect(pageTrust(page("s.md", "title: S\nstale_after: 2027-06-01\nsources: [raw/a.md]"), none, NOW).level).toBe("grounded");
    const drifted: TrustIndexes = { ...none, drift: { "old.md": [{ source: "raw/a.md", reason: "changed" }] } };
    expect(pageTrust(page("old.md", "title: Old\nstatus: deprecated\nsuperseded_by: new.md"), drifted, NOW)).toEqual({
      level: "retired", reasons: ["deprecated, superseded by new.md", "raw/a.md changed since the page was written"],
    });
  });

  it("counts a review by a person made since the page last changed", () => {
    const reviewed = page("a.md", [
      "title: A",
      "sources: [raw/a.md]",
      "generated: { by: agent/1, at: 2026-11-01T00:00:00Z }",
      "verified:",
      "  - { by: process:lint, at: 2026-11-03T00:00:00Z }",
      "  - { by: human:kim, at: 2026-11-02T00:00:00Z }",
    ].join("\n"));
    expect(pageTrust(reviewed, none, NOW)).toEqual({ level: "reviewed", reasons: ["reviewed by kim"] });
    const before = page("b.md", "title: B\nsources: [raw/a.md]\ngenerated: { by: agent/1, at: 2026-11-05T00:00:00Z }\nverified: [{ by: human:kim, at: 2026-11-02T00:00:00Z }]");
    expect(pageTrust(before, none, NOW).level).toBe("grounded"); // reviewed before the last change
    // A review does not outweigh a finding.
    const idx: TrustIndexes = { ...none, sourceCheck: { "a.md": { notInSources: [{ value: "3 hours" }] } } };
    expect(pageTrust(reviewed, idx, NOW).level).toBe("check");
  });

  it("leaves navigation pages out", () => {
    expect(pageTrust(page("index.md", "title: Index"), none, NOW).level).toBe("system");
    expect(pageTrust(page("ops/index.md", "title: Ops"), none, NOW).level).toBe("system");
  });
});

describe("readTrustIndexes", () => {
  it("reads the indexes in the workspace, and nothing from one that is missing or unreadable", () => {
    const ws = mkdtempSync(join(tmpdir(), "aw-trust-"));
    try {
      writeFileSync(join(ws, ".source-drift-index.json"), JSON.stringify({ version: 1, pages: { "a.md": [{ source: "raw/a.md", reason: "changed" }] } }));
      writeFileSync(join(ws, ".contradiction-index.json"), "not json");
      const idx = readTrustIndexes(ws);
      expect(idx.drift).toEqual({ "a.md": [{ source: "raw/a.md", reason: "changed" }] });
      expect(idx.contradictions).toEqual({});
      expect(idx.sourceCheck).toEqual({});
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
