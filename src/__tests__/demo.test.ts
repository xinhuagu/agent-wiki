/**
 * `agent-wiki init --demo` end to end: the workspace it builds has one worklist item of
 * each kind, the disputed search says so, the missing one says so, and the README shows
 * what the three commands print (plan B1).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDemo, DEMO_QUERIES } from "../demo.js";
import { Wiki } from "../wiki.js";
import { handleTool } from "../server.js";
import { formatSearch, formatWorklist, type SearchOutput, type WorklistOutput } from "../cli-format.js";

let root: string;
let wiki: Wiki;

const call = async (tool: string, args: Record<string, unknown>) => JSON.parse((await handleTool(wiki, tool, args)) as string);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "demo-"));
  const target = join(root, "kestrel");
  await createDemo(target);
  wiki = new Wiki(target);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("init --demo", () => {
  it("has eight pages and five raw files", () => {
    expect(wiki.listAllPages().filter((p) => !["index.md", "log.md", "timeline.md"].includes(p))).toHaveLength(8);
    expect(wiki.rawList().map((r) => r.path).sort()).toEqual([
      "cutoff-memo-2019.md", "incident-2026-10-14.md", "setl-runbook.md", "setl-schedule.md", "setl-schedule_v2.md",
    ]);
  });

  it("has one worklist item of each kind, each for the reason it was built for", async () => {
    const list = await call("wiki_admin", { action: "worklist" });
    expect(list.summary).toEqual({ rewrite: 1, reconcile: 1, review: 1, ingest: 1, total: 4 });
    const byKind = Object.fromEntries(list.items.map((i: { kind: string }) => [i.kind, i]));
    expect(byKind.rewrite).toMatchObject({ page: "setl01-posting-job.md", raw: ["setl-schedule_v2.md"] });
    expect([byKind.reconcile.page, byKind.reconcile.other_page].sort()).toEqual(["settlement-cutoff.md", "settlement-history.md"]);
    expect(byKind.review).toMatchObject({ page: "bank-file-format.md" });
    expect(byKind.review.reason).toMatch(/human-reviewed before its last change/);
    expect(byKind.ingest).toMatchObject({ raw: ["incident-2026-10-14.md"] });
  });

  it("answers the disputed question with a warning and the missing one with nothing", async () => {
    const disputed = await call("wiki_search", { query: DEMO_QUERIES.disputed, limit: 3 });
    expect(disputed.results[0].path).toBe("settlement-cutoff.md");
    expect(disputed.evidence.confidence).toBe("weak");
    expect(disputed.evidence.rationale).toMatch(/Disputed: wiki\/settlement-cutoff\.md conflicts with wiki\/settlement-history\.md/);

    const missing = await call("wiki_search", { query: DEMO_QUERIES.missing });
    expect(missing.results).toEqual([]);
    expect(missing.evidence).toMatchObject({ abstain: true, confidence: "absent" });
    expect(missing.knowledge_gap.suggested_page).toMatch(/refund-policy/);
  });

  it("refuses a workspace that already has content, and leaves it alone", async () => {
    const used = join(root, "used");
    mkdirSync(join(used, "wiki"), { recursive: true });
    writeFileSync(join(used, "wiki", "mine.md"), "---\ntitle: Mine\n---\nMine.");
    await expect(createDemo(used)).rejects.toThrow(/already has content/);
    expect(readFileSync(join(used, "wiki", "mine.md"), "utf-8")).toBe("---\ntitle: Mine\n---\nMine.");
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

  async function run(command: string): Promise<string> {
    if (command === "agent-wiki worklist") {
      return formatWorklist(await call("wiki_admin", { action: "worklist" }) as WorklistOutput);
    }
    const search = command.match(/^agent-wiki search "([^"]+)"(?: -n (\d+))?$/);
    if (search) {
      return formatSearch(await call("wiki_search", { query: search[1], limit: Number(search[2] ?? 10) }) as SearchOutput);
    }
    throw new Error(`the README runs a command this test does not know: ${command}`);
  }

  it("opens with the demo: init, then the three commands", () => {
    const readme = readFileSync(join(import.meta.dirname, "..", "..", "README.md"), "utf-8");
    expect(readme.indexOf("agent-wiki init kestrel --demo")).toBeLessThan(readme.indexOf("## What is different"));
    expect(examples().map((e) => e.command)).toEqual([
      "agent-wiki worklist",
      `agent-wiki search "${DEMO_QUERIES.disputed}" -n 3`,
      `agent-wiki search "${DEMO_QUERIES.missing}"`,
    ]);
  });

  it("shows what each command prints in a fresh demo workspace", async () => {
    for (const { command, output } of examples()) {
      expect(mask(await run(command)), command).toBe(mask(output));
    }
  });
});
