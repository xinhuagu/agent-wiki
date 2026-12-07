/**
 * docs/case-studies/cobol-batch.md, run: what the case study says each step shows is what
 * the code does. The sources are the ones the case study links to.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { Wiki } from "../wiki.js";
import { handleTool } from "../server.js";
import { buildWorklist } from "../worklist.js";

const SOURCES = resolve(process.cwd(), "docs/case-studies/cobol-batch");
const ORDER = ["EMP-REC.cpy", "PAYCALC.cbl", "PAYRPT.cbl", "PAYJOB.jcl"];

type Impact = {
  impactedByDepth: Array<{ depth: number; nodes: Array<{ node_id: string; via: Array<{ confidence?: string }> }> }>;
  evidence: { confidence: string };
};

describe("the COBOL batch case study", () => {
  let tmp: string;
  let wiki: Wiki;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "case-study-"));
    wiki = Wiki.init(tmp);
    for (const file of readdirSync(SOURCES)) {
      wiki.rawAdd(file, { content: readFileSync(join(SOURCES, file), "utf-8") });
    }
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
    JSON.parse((await handleTool(wiki, name, args)) as string);

  it("asks for the plugins before it parses", async () => {
    const before = process.env.AGENT_WIKI_PLUGINS;
    delete process.env.AGENT_WIKI_PLUGINS;
    try {
      await expect(handleTool(wiki, "code_parse", { path: "PAYCALC.cbl" }))
        .rejects.toThrow("add `plugins: [cobol, jcl]` to .agent-wiki.yaml");
    } finally {
      if (before !== undefined) process.env.AGENT_WIKI_PLUGINS = before;
    }
  });

  it("parses, answers impact from the copybook to the job, and goes stale with a new version", async () => {
    expect(process.env.AGENT_WIKI_PLUGINS).toBeUndefined();
    appendFileSync(join(tmp, ".agent-wiki.yaml"), "\nplugins: [cobol, jcl]\n");
    wiki = new Wiki(tmp);
    for (const path of ORDER) await handleTool(wiki, "code_parse", { path });

    for (const page of [
      "cobol/copybooks/emp-rec.md",
      "cobol/programs/paycalc.md",
      "cobol/programs/payrpt.md",
      "cobol/call-graph.md",
      "cobol/system-map.md",
      "cobol/field-lineage.md",
      "jcl/jobs/payjob.md",
      "jcl/batch-flow.md",
    ]) {
      expect(existsSync(join(tmp, "wiki", page)), page).toBe(true);
    }

    const impact = (await call("code_query", { query_type: "impact", node_id: "EMP-REC" })) as Impact;
    expect(impact.impactedByDepth.map((level) => level.nodes.map((n) => n.node_id).sort())).toEqual([
      ["program:PAYCALC", "program:PAYRPT"],
      ["step:PAYJOB.CALC", "step:PAYJOB.REPORT"],
      ["job:PAYJOB"],
    ]);
    expect(impact.evidence.confidence).toBe("strong");

    const fromDataset = (await call("code_query", { query_type: "impact", node_id: "dataset:PROD.EMP.MASTER" })) as Impact;
    const reached = fromDataset.impactedByDepth.flatMap((level) => level.nodes.map((n) => n.node_id));
    expect(reached).toEqual(expect.arrayContaining([
      "step:PAYJOB.CALC", "step:PAYJOB.REPORT", "program:PAYCALC", "program:PAYRPT", "job:PAYJOB",
    ]));

    const lineage = JSON.stringify(await call("code_query", { query_type: "field_lineage", field_name: "EMP-SALARY" }));
    expect(lineage).toContain("deterministic");

    // PAYCALC changes: the new file is the next version of the old one.
    const changed = readFileSync(join(SOURCES, "PAYCALC.cbl"), "utf-8").replace('CALL "TAXCALC"', 'CALL "TAXCALC2"');
    wiki.rawAdd("PAYCALC.cbl", { content: changed, autoVersion: true });
    const due = buildWorklist(wiki, { kind: "rewrite" }).items.map((item) => item.page).sort();
    expect(due).toEqual([
      "cobol/call-graph.md",
      "cobol/field-lineage.md",
      "cobol/programs/paycalc.md",
      "cobol/system-map.md",
      "jcl/batch-flow.md",
    ]);

    // Rewriting means parsing the new version.
    await handleTool(wiki, "code_parse", { path: "PAYCALC_v2.cbl" });
    expect(buildWorklist(wiki, { kind: "rewrite" }).items).toEqual([]);
  });
});
