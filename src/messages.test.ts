/**
 * Plan B4: every lint issue says what is the matter in plain words and what to do next.
 * One workspace with one issue of each kind; the messages themselves are pinned in the
 * tests of each check, and listed before and after in
 * docs/contradictions-and-onboarding-plan.md.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Wiki } from "./wiki.js";

/** Words that used to appear in messages and that a reader has to know the code to act on. */
const INTERNAL = /sidecar|SHA-256 mismatch|Cited source|Broken link:|Orphan page|Missing YAML|Stale content|Path traversal|immutable|reserved path|wiki_write rejected|raw_add\b|re-?seal/i;

let root: string;
let wiki: Wiki;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "messages-"));
  Wiki.init(root);
  wiki = new Wiki(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function seed(): Promise<void> {
  const page = (title: string, body: string, extra = "") => `---\ntitle: ${title}\ntype: concept\ntags: [yolo]\n${extra}---\n${body}\n`;
  wiki.rawAdd("report.md", { content: "Q3 revenue: 10" });
  wiki.write("cited.md", page("Revenue", "Revenue was 10 in Q3. See [[nowhere]].", "sources: [raw/report.md]\n"));
  wiki.write("a.md", page("YOLO Facts A", "YOLO was first released in 2015."));
  wiki.write("b.md", page("YOLO Facts B", "YOLO was first released in 2018."));
  wiki.write("summary.md", `---\ntitle: Summary\ntype: synthesis\nderived_from: [gone.md]\n---\nCombines others.\n`);
  // Files put into the folders directly, as a person might.
  writeFileSync(join(wiki.config.wikiDir, "bare.md"), "Just text, no frontmatter.\n");
  writeFileSync(join(wiki.config.wikiDir, "old.md"), page("Old", "Written long ago.", "sources: [raw/report.md]\n"));
  const longAgo = new Date(Date.now() - 400 * 86_400_000);
  utimesSync(join(wiki.config.wikiDir, "old.md"), longAgo, longAgo);
  writeFileSync(join(wiki.config.rawDir, "loose.txt"), "dropped in by hand");
  wiki.rawAdd("tampered.txt", { content: "as added" });
  writeFileSync(join(wiki.config.rawDir, "tampered.txt"), "changed by hand");
  await new Promise((done) => setTimeout(done, 15));
  wiki.rawAdd("report.md", { content: "Q3 revenue: 12", autoVersion: true });
}

describe("lint messages", () => {
  it("say what is the matter and what to do, for every kind of issue", async () => {
    await seed();
    const report = wiki.lint();
    const categories = new Set(report.issues.map((i) => i.category));
    expect([...categories].sort()).toEqual(
      ["broken-link", "contradiction", "integrity", "missing-source", "orphan", "source-drift", "stale", "structure"],
    );
    for (const issue of report.issues) {
      const where = `${issue.category} on ${issue.page}: ${issue.message}`;
      expect(issue.message, where).toMatch(/\S.*\.$/s);
      expect(issue.suggestion, where).toMatch(/\S.*\.$/s);
      expect(`${issue.message} ${issue.suggestion}`, where).not.toMatch(INTERNAL);
    }
  });

  it("offer apply_fixes where it fixes the issue, and only there", async () => {
    await seed();
    const issues = wiki.lint().issues;
    for (const issue of issues) {
      expect((issue.suggestion ?? "").includes("apply_fixes"), `${issue.category} on ${issue.page}: ${issue.suggestion}`).toBe(issue.autoFixable);
    }
    expect(issues.filter((i) => i.autoFixable).length).toBeGreaterThan(0);
    wiki.lint(true);
    const after = wiki.lint().issues.filter((i) => i.autoFixable);
    expect(after).toEqual([]);
  });
});
