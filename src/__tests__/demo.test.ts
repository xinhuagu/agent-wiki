/**
 * `agent-wiki init --demo` end to end: the workspace it builds, the loop the reader runs in
 * it (a source changes, search stops vouching for the page, the worklist has it), the
 * disputed and the missing search, and the README showing what each command prints.
 */

import { describe, it, expect, afterAll, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createDemo, DEMO_QUERIES } from "../demo.js";
import { Wiki } from "../wiki.js";
import { handleTool } from "../server.js";
import {
  formatDemoCreated, formatRawAdd, formatSearch, formatWorklist,
  type RawAddOutput, type SearchOutput, type WorklistOutput,
} from "../cli-format.js";

const root = mkdtempSync(join(tmpdir(), "demo-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A new demo workspace, and a way to call tools in it. */
async function demo(name: string) {
  const dir = join(root, name);
  await createDemo(dir);
  const wiki = new Wiki(dir);
  const call = async (tool: string, args: Record<string, unknown>) => JSON.parse((await handleTool(wiki, tool, args)) as string);
  /** What `agent-wiki raw-add <file>` does, run from the workspace. */
  const rawAdd = (file: string) => call("raw_add", { filename: file.split("/").pop(), source_path: join(dir, file), auto_version: true });
  return { dir, wiki, call, rawAdd };
}

describe("init --demo", () => {
  it("has eight pages, four raw files, and a newer schedule waiting in inbox/", async () => {
    const { dir, wiki } = await demo("contents");
    expect(wiki.listAllPages().filter((p) => !["index.md", "log.md", "timeline.md"].includes(p))).toHaveLength(8);
    expect(wiki.rawList().map((r) => r.path).sort()).toEqual([
      "backup-schedule.md", "incident-2026-10-14.md", "ops-runbook.md", "upload-limit-memo-2019.md",
    ]);
    expect(readFileSync(join(dir, "inbox", "backup-schedule.md"), "utf-8")).toMatch(/valid from 2026-11-01/);
  });

  it("has a rewrite, a reconcile, a review and an ingest item, each for the reason it was built for", async () => {
    const { call } = await demo("worklist");
    const list = await call("wiki_admin", { action: "worklist" });
    expect(list.summary).toEqual({ rewrite: 1, reconcile: 1, review: 1, parse: 0, ingest: 1, total: 4 });
    const byKind = Object.fromEntries(list.items.map((i: { kind: string }) => [i.kind, i]));
    expect(byKind.rewrite).toMatchObject({ page: "nightly-backup.md", raw: ["ops-runbook.md"] });
    expect(byKind.rewrite.reason).toBe('The page says "Snapshots are kept for 14 days" where raw/ops-runbook.md says "Snapshots are kept for 30 days".');
    expect([byKind.reconcile.page, byKind.reconcile.other_page].sort()).toEqual(["upload-history.md", "upload-size-limit.md"]);
    expect(byKind.review).toMatchObject({ page: "backup-format.md" });
    expect(byKind.review.reason).toMatch(/human-reviewed before its last change/);
    expect(byKind.ingest).toMatchObject({ raw: ["incident-2026-10-14.md"] });
  });

  it("adding the newer schedule: the page written from the old one searches as weak and is due for a rewrite", async () => {
    const { call, rawAdd } = await demo("loop");
    const before = await call("wiki_search", { query: DEMO_QUERIES.changing, limit: 2 });
    expect(before.results[0].path).toBe("snapshot-job.md");
    expect(before.evidence.confidence).toBe("strong");

    const added = await rawAdd("inbox/backup-schedule.md");
    expect(added.document.path).toBe("backup-schedule_v2.md");
    expect(added.affected_pages).toEqual(["snapshot-job.md"]);

    const after = await call("wiki_search", { query: DEMO_QUERIES.changing, limit: 2 });
    expect(after.results[0].path).toBe("snapshot-job.md");
    expect(after.evidence.confidence).toBe("weak");
    expect(after.evidence.rationale).toContain("wiki/snapshot-job.md: raw/backup-schedule.md has a newer version (raw/backup-schedule_v2.md)");

    const list = await call("wiki_admin", { action: "worklist" });
    expect(list.summary).toEqual({ rewrite: 2, reconcile: 1, review: 1, parse: 0, ingest: 1, total: 5 });
    expect(list.items.map((i: { kind: string; page?: string }) => `${i.kind} ${i.page}`).slice(0, 2)).toEqual(["rewrite nightly-backup.md", "rewrite snapshot-job.md"]);
    expect(list.items[1]).toMatchObject({ raw: ["backup-schedule_v2.md"] });
  });

  it("answers the question a page gets wrong and the disputed one with a warning, the missing one with nothing", async () => {
    const { call } = await demo("searches");
    const wrong = await call("wiki_search", { query: DEMO_QUERIES.wrong, limit: 2 });
    expect(wrong.results[0].path).toBe("nightly-backup.md");
    expect(wrong.evidence.confidence).toBe("weak");
    expect(wrong.evidence.rationale).toContain('Source mismatch: wiki/nightly-backup.md says "Snapshots are kept for 14 days", raw/ops-runbook.md says "Snapshots are kept for 30 days"');

    const disputed = await call("wiki_search", { query: DEMO_QUERIES.disputed, limit: 3 });
    expect(disputed.results[0].path).toBe("upload-size-limit.md");
    expect(disputed.evidence.confidence).toBe("weak");
    expect(disputed.evidence.rationale).toMatch(/Disputed: wiki\/upload-size-limit\.md conflicts with wiki\/upload-history\.md/);

    const missing = await call("wiki_search", { query: DEMO_QUERIES.missing });
    expect(missing.results).toEqual([]);
    expect(missing.evidence).toMatchObject({ abstain: true, confidence: "absent" });
    expect(missing.knowledge_gap.suggested_page).toMatch(/dark-mode/);
  });

  it("refuses a workspace that already has content, and leaves it alone", async () => {
    const used = join(root, "used");
    mkdirSync(join(used, "wiki"), { recursive: true });
    writeFileSync(join(used, "wiki", "mine.md"), "---\ntitle: Mine\n---\nMine.");
    await expect(createDemo(used)).rejects.toThrow(/already has content/);
    expect(readFileSync(join(used, "wiki", "mine.md"), "utf-8")).toBe("---\ntitle: Mine\n---\nMine.");

    const inbox = join(root, "inbox-taken");
    mkdirSync(join(inbox, "inbox"), { recursive: true });
    writeFileSync(join(inbox, "inbox", "backup-schedule.md"), "mine");
    await expect(createDemo(inbox)).rejects.toThrow(/already exists/);
    expect(readFileSync(join(inbox, "inbox", "backup-schedule.md"), "utf-8")).toBe("mine");
    expect(existsSync(join(inbox, "wiki"))).toBe(false);

    const settled = join(root, "settled");
    Wiki.init(settled);
    const config = readFileSync(join(settled, ".agent-wiki.yaml"), "utf-8");
    await expect(createDemo(settled)).rejects.toThrow(/already exists/);
    expect(readFileSync(join(settled, ".agent-wiki.yaml"), "utf-8")).toBe(config);
  });

  it("checks and fills the workspace AGENT_WIKI_WORKSPACE names, not the directory given", async () => {
    const used = join(root, "env-used");
    mkdirSync(join(used, "wiki"), { recursive: true });
    writeFileSync(join(used, "wiki", "mine.md"), "---\ntitle: Mine\n---\nMine.");
    try {
      vi.stubEnv("AGENT_WIKI_WORKSPACE", used);
      await expect(createDemo(join(root, "env-fresh"))).rejects.toThrow(/already has content/);
      expect(readFileSync(join(used, "wiki", "mine.md"), "utf-8")).toBe("---\ntitle: Mine\n---\nMine.");
      expect(existsSync(join(root, "env-fresh"))).toBe(false);

      const empty = join(root, "env-empty");
      vi.stubEnv("AGENT_WIKI_WORKSPACE", empty);
      const made = await createDemo(join(root, "env-config"));
      expect(made.workspace).toBe(resolve(empty));
      expect(existsSync(join(empty, "wiki", "snapshot-job.md"))).toBe(true);
      expect(existsSync(join(empty, "inbox", "backup-schedule.md"))).toBe(true);
      expect(existsSync(join(root, "env-config", "wiki", "snapshot-job.md"))).toBe(false);
      // The raw-add the message suggests names the file where it is, not under the config directory.
      const message = formatDemoCreated(join(root, "env-config"), made.pages.length, made.raw.length, made.inbox, made.workspace);
      expect(message).toContain(`agent-wiki raw-add ${join(resolve(empty), "inbox", "backup-schedule.md")} `);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fills the workspace --workspace names when it is the directory given, whatever AGENT_WIKI_WORKSPACE says", async () => {
    const used = join(root, "env-kept");
    mkdirSync(join(used, "wiki"), { recursive: true });
    writeFileSync(join(used, "wiki", "mine.md"), "---\ntitle: Mine\n---\nMine.");
    const fresh = join(root, "explicit");
    try {
      vi.stubEnv("AGENT_WIKI_WORKSPACE", used);
      const made = await createDemo(fresh, fresh);
      expect(made.workspace).toBe(resolve(fresh));
      expect(existsSync(join(fresh, "wiki", "snapshot-job.md"))).toBe(true);
      expect(existsSync(join(fresh, "raw"))).toBe(true);
      expect(readdirSync(join(used, "wiki"))).toEqual(["mine.md"]);
      expect(existsSync(join(used, "raw"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("README", () => {
  /** Dates and scores change from run to run; everything else must match. */
  const mask = (text: string) => text.replace(/\d{4}-\d{2}-\d{2}/g, "DATE").replace(/\d+\.\d+/g, "N").trimEnd();

  /** The commands the README runs in the demo, each with the output it shows. */
  function examples(): Array<{ command: string; output: string }> {
    const readme = readFileSync(join(import.meta.dirname, "..", "..", "README.md"), "utf-8");
    const out: Array<{ command: string; output: string }> = [];
    for (const m of readme.matchAll(/```bash\n([\s\S]*?)```\s*```text\n([\s\S]*?)```/g)) {
      const lines = m[1]!.trim().split("\n");
      out.push({ command: lines[lines.length - 1]!.trim(), output: m[2]! });
    }
    return out;
  }

  async function run(ws: Awaited<ReturnType<typeof demo>>, command: string): Promise<string> {
    const { call, rawAdd } = ws;
    const add = command.match(/^agent-wiki raw-add (\S+)$/);
    if (add) return formatRawAdd(await rawAdd(add[1]!) as RawAddOutput, add[1]!.split("/").pop()!);
    if (command === "agent-wiki worklist") {
      return formatWorklist(await call("wiki_admin", { action: "worklist" }) as WorklistOutput);
    }
    const search = command.match(/^agent-wiki search "([^"]+)"(?: -n (\d+))?$/);
    if (search) {
      return formatSearch(await call("wiki_search", { query: search[1], limit: Number(search[2] ?? 10) }) as SearchOutput);
    }
    throw new Error(`the README runs a command this test does not know: ${command}`);
  }

  it("opens with the demo: init, an answer, a page its source contradicts, the loop, then the disputed and the missing search", () => {
    const readme = readFileSync(join(import.meta.dirname, "..", "..", "README.md"), "utf-8");
    const demoAt = readme.indexOf("agent-wiki init kestrel --demo");
    expect(demoAt).toBeGreaterThan(-1);
    // Only the pitch comes before it; setup and reference come after.
    expect(demoAt).toBeLessThan(readme.indexOf("## Connect your agent"));
    expect(examples().map((e) => e.command)).toEqual([
      `agent-wiki search "${DEMO_QUERIES.changing}" -n 2`,
      `agent-wiki search "${DEMO_QUERIES.wrong}" -n 2`,
      "agent-wiki raw-add inbox/backup-schedule.md",
      `agent-wiki search "${DEMO_QUERIES.changing}" -n 2`,
      "agent-wiki worklist",
      `agent-wiki search "${DEMO_QUERIES.disputed}" -n 2`,
      `agent-wiki search "${DEMO_QUERIES.missing}"`,
    ]);
  });

  it("shows what each command prints, run in order in a fresh demo workspace", async () => {
    const ws = await demo("readme");
    for (const { command, output } of examples()) {
      expect(mask(await run(ws, command)), command).toBe(mask(output));
    }
  });
});
