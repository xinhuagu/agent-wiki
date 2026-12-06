/**
 * wiki_admin action:status (plan B2): every number in it is one of an existing report's
 * numbers, and agrees with it.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDemo } from "./demo.js";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { formatStatus } from "./cli-format.js";
import { VERSION } from "./version.js";

let root: string;
let wiki: Wiki;
const call = async (tool: string, args: Record<string, unknown>) => JSON.parse((await handleTool(wiki, tool, args)) as string);
const status = () => call("wiki_admin", { action: "status" });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "status-"));
  await createDemo(root);
  wiki = new Wiki(root);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("wiki_admin status", () => {
  it("takes its page counts from the evidence report", async () => {
    const { report } = await call("wiki_admin", { action: "evidence-report" });
    expect((await status()).pages).toEqual(report.source);
  });

  it("takes its raw counts from raw_coverage", async () => {
    const coverage = await call("raw_coverage", {});
    expect((await status()).raw).toEqual({ total: coverage.totalRaw, cited: coverage.coveredRaw, uncited: coverage.uncoveredRaw });
  });

  it("takes what is due from the worklist", async () => {
    const list = await call("wiki_admin", { action: "worklist" });
    expect((await status()).due).toEqual(list.summary);
  });

  it("takes the last lint from the log, and says when lint has not run", async () => {
    expect((await status()).lastLint).toBeNull();
    const lint = await call("wiki_admin", { action: "lint" });
    const last = (await status()).lastLint;
    expect(last.summary).toMatch(new RegExp(`^Checked ${lint.pagesChecked} pages \\+ ${lint.rawChecked} raw files`));
    const logged = wiki.getLog(Number.MAX_SAFE_INTEGER).filter((e) => e.operation === "lint");
    expect(logged).toHaveLength(1);
    expect(last).toEqual({ at: logged[0]!.time, summary: logged[0]!.summary });
  });

  it("names the version and the workspace, with a deterministic envelope", async () => {
    const st = await status();
    expect(st).toMatchObject({ version: VERSION, workspace: wiki.config.workspace });
    expect(st.evidence).toMatchObject({ confidence: "strong", basis: "deterministic" });
  });

  it("fits on one screen as text", async () => {
    const text = formatStatus(await status());
    expect(text.split("\n").length).toBeLessThanOrEqual(8);
    expect(text).toMatch(/^Pages {5}8: 8 with sources, 0 synthesis, 0 without sources$/m);
    expect(text).toMatch(/^Raw {7}5 file\(s\): 3 cited by a page, 2 not$/m);
    expect(text).toMatch(/^Due {7}4: 1 rewrite, 1 reconcile, 1 review, 1 ingest \(agent-wiki worklist\)$/m);
  });
});
