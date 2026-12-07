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
    // The pages written from it are not to rewrite by hand: the one thing due is to parse
    // the new version, which writes them again.
    expect(buildWorklist(wiki, { kind: "rewrite" }).items).toEqual([]);
    const due = buildWorklist(wiki, { kind: "parse" }).items;
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      kind: "parse",
      raw: ["PAYCALC_v2.cbl"],
      reason: expect.stringContaining("newer version of raw/PAYCALC.cbl, the version parsed"),
      action: expect.stringContaining('code_parse path:"PAYCALC_v2.cbl"'),
    });
    // call-graph, field-lineage, programs/paycalc, system-map, batch-flow
    expect(due[0]!.dependents).toBe(5);

    // Until it is parsed, what the graph says of PAYCALC describes the earlier version.
    const stale = (await call("code_query", { query_type: "impact", node_id: "EMP-REC" })) as Impact & {
      freshness: { current: boolean; total: number; files: Array<{ raw: string; rests_on: boolean; reason: string; action: string }> };
    };
    expect(stale.evidence.confidence).toBe("weak");
    expect(stale.freshness).toEqual({
      current: false,
      total: 1,
      files: [{
        raw: "PAYCALC_v2.cbl",
        rests_on: true,
        reason: "raw/PAYCALC_v2.cbl is a newer version of raw/PAYCALC.cbl, the version parsed: the graph describes the earlier one.",
        action: 'code_parse path:"PAYCALC_v2.cbl", then ask again.',
      }],
    });
    const staleLineage = (await call("code_query", { query_type: "field_lineage", field_name: "EMP-SALARY" })) as {
      evidence: { confidence: string; rationale: string };
      freshness?: { files: Array<{ raw: string }> };
    };
    expect(staleLineage.evidence.confidence).not.toBe("strong");
    expect(staleLineage.evidence.rationale).toContain("Not current: raw/PAYCALC_v2.cbl is a newer version");
    expect(staleLineage.freshness?.files.map((f) => f.raw)).toEqual(["PAYCALC_v2.cbl"]);

    await handleTool(wiki, "code_parse", { path: "PAYCALC_v2.cbl" });
    const fresh = (await call("code_query", { query_type: "impact", node_id: "EMP-REC" })) as Impact & { freshness?: unknown };
    expect(fresh.evidence.confidence).toBe("strong");
    expect(fresh.freshness).toBeUndefined();
    expect(buildWorklist(wiki, { kind: "parse" }).items).toEqual([]);
    expect(buildWorklist(wiki, { kind: "rewrite" }).items).toEqual([]);

    // The new version replaces the old one: PAYCALC_v2.cbl is what PAYCALC is now, and the
    // old file's parsed form, still in raw/parsed/, no longer describes the system.
    const graph = cobolGraph();
    expect(graph.nodes.map((n) => n.id)).toContain("program:TAXCALC2");
    expect(graph.nodes.map((n) => n.id)).not.toContain("program:TAXCALC");
    expect(graph.nodes.find((n) => n.id === "program:PAYCALC")?.sourceFile).toBe("PAYCALC_v2.cbl");
    const after = JSON.stringify(await call("code_query", { query_type: "field_lineage", field_name: "EMP-SALARY" }));
    expect(after).toContain("PAYCALC_v2.cbl");
    expect(after).not.toMatch(/"PAYCALC\.cbl"/);
    expect(readFileSync(join(tmp, "wiki/cobol/call-graph.md"), "utf-8")).not.toMatch(/\bTAXCALC\b(?!2)/);
  });

  it("takes a new version of a copybook or a PROC member as the same member", async () => {
    appendFileSync(join(tmp, ".agent-wiki.yaml"), "\nplugins: [cobol, jcl]\n");
    wiki = new Wiki(tmp);
    const proc = "//PAYPROC  PROC\n//CALC     EXEC PGM=PAYCALC\n//EMPIN    DD DSN=PROD.EMP.MASTER,DISP=SHR\n";
    wiki.rawAdd("PAYPROC.jcl", { content: proc });
    wiki.rawAdd("PAYJOB2.jcl", { content: "//PAYJOB2  JOB (ACCT),'PAYROLL VIA PROC',CLASS=A\n//RUN      EXEC PAYPROC\n" });
    for (const path of [...ORDER, "PAYPROC.jcl", "PAYJOB2.jcl"]) await handleTool(wiki, "code_parse", { path });

    const copybook = readFileSync(join(SOURCES, "EMP-REC.cpy"), "utf-8");
    wiki.rawAdd("EMP-REC.cpy", { content: `${copybook.trimEnd()}\n`.replace(/\n$/, "\n      *> v2\n"), autoVersion: true });
    wiki.rawAdd("PAYPROC.jcl", { content: proc.replace("PGM=PAYCALC", "PGM=PAYRPT"), autoVersion: true });
    const program = readFileSync(join(SOURCES, "PAYCALC.cbl"), "utf-8").replace('CALL "TAXCALC"', 'CALL "TAXCALC2"');
    wiki.rawAdd("PAYCALC.cbl", { content: program, autoVersion: true });
    await handleTool(wiki, "code_parse", { path: "PAYCALC_v2.cbl" });
    await handleTool(wiki, "code_parse", { path: "EMP-REC_v2.cpy" });
    await handleTool(wiki, "code_parse", { path: "PAYPROC_v2.jcl" });

    const ids = cobolGraph().nodes.map((n) => n.id);
    expect(ids).toContain("copybook:EMP-REC");
    expect(ids.filter((id) => /EMP-REC/i.test(id))).toEqual(["copybook:EMP-REC"]);
    expect(existsSync(join(tmp, "wiki/cobol/copybooks/emp-rec.md"))).toBe(true);
    expect(existsSync(join(tmp, "wiki/cobol/copybooks/emp-rec_v2.md"))).toBe(false);
    expect(readFileSync(join(tmp, "wiki/cobol/copybooks/emp-rec.md"), "utf-8")).toContain("raw/EMP-REC_v2.cpy");

    const impact = (await call("code_query", { query_type: "impact", node_id: "EMP-REC" })) as Impact;
    const reached = impact.impactedByDepth.flatMap((level) => level.nodes.map((n) => n.node_id));
    expect(reached).toEqual(expect.arrayContaining(["program:PAYCALC", "program:PAYRPT", "job:PAYJOB"]));

    // The job calls PAYPROC; its new version runs PAYRPT, not PAYCALC.
    const jcl = JSON.parse(readFileSync(join(tmp, "raw/parsed/jcl/knowledge-graph.json"), "utf-8")) as Graph;
    const runs = jcl.edges.filter((e) => e.from.startsWith("step:PAYJOB2.") && e.to.startsWith("program:")).map((e) => e.to);
    expect(runs).toEqual(["program:PAYRPT"]);
    expect(jcl.diagnostics.map((d) => d.message).join("\n")).not.toMatch(/PAYPROC/);
    expect(existsSync(join(tmp, "wiki/jcl/procs/payproc_v2.md"))).toBe(false);
    expect(readFileSync(join(tmp, "wiki/jcl/procs/payproc.md"), "utf-8")).toContain("PAYPROC_v2.jcl");

    // Parsing an old version again refreshes its parsed form, but its pages are the new
    // version's now: they stay as they are. (A PROC page is the JCL graph's, rebuilt from
    // the new version.)
    for (const path of ["EMP-REC.cpy", "PAYPROC.jcl", "PAYCALC.cbl"]) {
      const result = (await call("code_parse", { path })) as { wikiPages: string[]; newerVersion?: string; note?: string };
      expect(result.newerVersion, path).toBe(path.replace(".", "_v2."));
      expect(result.note, path).toContain("not written");
      expect(result.wikiPages, path).not.toContain("cobol/copybooks/emp-rec.md");
    }
    expect(readFileSync(join(tmp, "wiki/cobol/copybooks/emp-rec.md"), "utf-8")).not.toContain("raw/EMP-REC.cpy");
    expect(readFileSync(join(tmp, "wiki/jcl/procs/payproc.md"), "utf-8")).toContain("PAYPROC_v2.jcl");
    expect(readFileSync(join(tmp, "wiki/cobol/programs/paycalc.md"), "utf-8")).toContain("raw/PAYCALC_v2.cbl");
    expect(cobolGraph().nodes.find((n) => n.id === "copybook:EMP-REC")?.sourceFile).toBe("EMP-REC_v2.cpy");
  });

  type Graph = {
    nodes: Array<{ id: string; sourceFile?: string }>;
    edges: Array<{ from: string; to: string }>;
    diagnostics: Array<{ message: string }>;
  };

  const cobolGraph = (): Graph =>
    JSON.parse(readFileSync(join(tmp, "raw/parsed/cobol/knowledge-graph.json"), "utf-8")) as Graph;
});
