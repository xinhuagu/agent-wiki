import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { usePlugins } from "../../__tests__/use-plugins.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { Wiki } from "../../wiki.js";
import { handleTool } from "../../server.js";

const FIXTURES = resolve(process.cwd(), "src/jcl/__tests__/fixtures");
const JCL_FILES = ["PAYJOB01.jcl", "PAYRPT.proc", "GLDDS.jcl", "GLJOB.jcl"];
const COBOL_FILES = ["EMPREC.cpy", "PAYEXTR.cbl", "PAYCALC.cbl"];

type ImpactNode = { node_id: string; kind: string; via: Array<{ relationship: string; reason?: string }> };
type Impact = { impactedByDepth: Array<{ depth: number; nodes: ImpactNode[] }>; evidence: { confidence: string } };

describe("JCL through code_parse and code_query", () => {
  usePlugins();
  let tmp: string;
  let wiki: Wiki;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "jcl-test-"));
    wiki = Wiki.init(tmp);
    for (const file of readdirSync(FIXTURES)) {
      wiki.rawAdd(file, { content: readFileSync(join(FIXTURES, file), "utf-8") });
    }
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const parseAll = async (files: string[]): Promise<void> => {
    for (const path of files) await handleTool(wiki, "code_parse", { path });
  };
  const impact = async (node_id: string, extra: Record<string, unknown> = {}): Promise<Impact> =>
    JSON.parse((await handleTool(wiki, "code_query", { query_type: "impact", node_id, ...extra })) as string) as Impact;
  const levels = (result: Impact): string[][] => result.impactedByDepth.map((level) => level.nodes.map((n) => n.node_id).sort());
  const page = (path: string): string => readFileSync(join(tmp, "wiki", path), "utf-8");

  it("parses a job: artifacts, the graph and the job page", async () => {
    const result = JSON.parse((await handleTool(wiki, "code_parse", { path: "PAYJOB01.jcl" })) as string);
    expect(result.summary).toMatchObject({ unitName: "PAYJOB01", language: "JCL", procedureCount: 3 });
    expect(result.artifacts).toEqual(expect.arrayContaining([
      "raw/parsed/jcl/PAYJOB01.jcl.model.json",
      "raw/parsed/jcl/knowledge-graph.json",
    ]));
    expect(result.wikiPages).toEqual(["jcl/jobs/payjob01.md", "jcl/batch-flow.md"]);
    // PAYRPT is not parsed yet: the step that calls it is kept, marked.
    expect(page("jcl/jobs/payjob01.md")).toContain("PAYRPT (not parsed)");
  });

  it("follows a copybook change through programs and steps to the jobs", async () => {
    await parseAll([...COBOL_FILES, ...JCL_FILES]);
    const result = await impact("copybook:EMPREC");
    expect(levels(result)).toEqual([
      ["program:PAYCALC", "program:PAYEXTR"],
      ["step:PAYJOB01.STEP010", "step:PAYJOB01.STEP020"],
      ["job:PAYJOB01"],
    ]);
    const step = result.impactedByDepth[1]!.nodes.find((n) => n.node_id === "step:PAYJOB01.STEP020")!;
    expect(step.via).toEqual([expect.objectContaining({ relationship: "EXECUTES", reason: "EXEC PGM=PAYCALC" })]);

    // With language: cobol the COBOL graph alone answers, and stops at the programs.
    expect(levels(await impact("copybook:EMPREC", { language: "cobol" }))).toEqual([["program:PAYCALC", "program:PAYEXTR"]]);
  });

  it("finds every step, program and job that uses a dataset, through PROCs, overrides and TSO", async () => {
    await parseAll([...COBOL_FILES, ...JCL_FILES]);
    const result = await impact("dataset:PROD.PAYROLL.MASTER");
    expect(levels(result)).toEqual([
      ["program:PAYCALC", "step:GLJOB.POST", "step:PAYJOB01.STEP020", "step:PAYJOB01.STEP030.RPT"],
      ["job:GLJOB", "job:PAYJOB01"],
    ]);
    const program = result.impactedByDepth[0]!.nodes.find((n) => n.node_id === "program:PAYCALC")!;
    expect(program.via[0]!.reason).toBe(
      "PAYCALC assigns MASTER-OUT to DD MASTER; step PAYJOB01.STEP020 binds it to PROD.PAYROLL.MASTER (OPEN OUTPUT)",
    );
    // The program a TSO step runs (RUN PROGRAM in SYSTSIN) is in the graph.
    expect(levels(await impact("program:GLPOST"))).toEqual([["step:GLJOB.POST"], ["job:GLJOB"]]);
    // A DD added by an INCLUDE member belongs to the step it was included in.
    expect(levels(await impact("dataset:PROD.GL.POSTINGS"))).toEqual([["step:GLJOB.POST"], ["job:GLJOB"]]);
    // Temporary datasets belong to their job.
    expect(levels(await impact("dataset:&&EXTRACT@PAYJOB01"))[0]).toEqual([
      "program:PAYCALC",
      "program:PAYEXTR",
      "step:PAYJOB01.STEP010",
      "step:PAYJOB01.STEP020",
    ]);
  });

  it("gives the same graph and pages whether COBOL or JCL is parsed first", async () => {
    await parseAll([...JCL_FILES, ...COBOL_FILES]);
    const jclFirst = readFileSync(join(tmp, "raw/parsed/jcl/knowledge-graph.json"), "utf-8");
    const jobPage = page("jcl/jobs/payjob01.md").replace(/^---[\s\S]*?---/, "");
    expect(jobPage).toContain("[PAYCALC](../../cobol/programs/paycalc.md)");

    const other = mkdtempSync(join(tmpdir(), "jcl-test-"));
    try {
      const second = Wiki.init(other);
      for (const file of readdirSync(FIXTURES)) second.rawAdd(file, { content: readFileSync(join(FIXTURES, file), "utf-8") });
      for (const path of [...COBOL_FILES, ...JCL_FILES]) await handleTool(second, "code_parse", { path });
      expect(readFileSync(join(other, "raw/parsed/jcl/knowledge-graph.json"), "utf-8")).toBe(jclFirst);
      expect(readFileSync(join(other, "wiki/jcl/jobs/payjob01.md"), "utf-8").replace(/^---[\s\S]*?---/, "")).toBe(jobPage);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("rewrites only the JCL pages a COBOL parse changes", async () => {
    await parseAll(JCL_FILES);
    const copybook = JSON.parse((await handleTool(wiki, "code_parse", { path: "EMPREC.cpy" })) as string);
    expect(copybook.wikiPages.filter((p: string) => p.startsWith("jcl/"))).toEqual([]);
    const program = JSON.parse((await handleTool(wiki, "code_parse", { path: "PAYCALC.cbl" })) as string);
    // PAYJOB01 now links PAYCALC to its page and reports its file with no DD; GLJOB does not run it.
    expect(program.wikiPages.filter((p: string) => p.startsWith("jcl/"))).toEqual(["jcl/jobs/payjob01.md", "jcl/batch-flow.md"]);
  });

  it("builds the same graph from a batch, once at the end", async () => {
    await handleTool(wiki, "batch", {
      operations: [...JCL_FILES, ...COBOL_FILES].map((path) => ({ tool: "code_parse", args: { path } })),
    });
    expect(levels(await impact("copybook:EMPREC"))[2]).toEqual(["job:PAYJOB01"]);
    expect(existsSync(join(tmp, "wiki/jcl/batch-flow.md"))).toBe(true);
  });

  it("a rebuild, alone or in a batch, gives the graph and pages code_parse gave", async () => {
    await parseAll([...COBOL_FILES, ...JCL_FILES]);
    const graph = readFileSync(join(tmp, "raw/parsed/jcl/knowledge-graph.json"), "utf-8");
    const body = (path: string): string => page(path).replace(/^---[\s\S]*?---/, "").trim();
    const jobPage = body("jcl/jobs/payjob01.md");
    for (const run of [
      () => handleTool(wiki, "wiki_admin", { action: "rebuild" }),
      () => handleTool(wiki, "batch", { operations: [{ tool: "wiki_admin", args: { action: "rebuild" } }] }),
    ]) {
      await run();
      // The JCL graph is built with the COBOL graph as input, so the program → dataset
      // edges that come from SELECT ... ASSIGN TO are still there.
      expect(readFileSync(join(tmp, "raw/parsed/jcl/knowledge-graph.json"), "utf-8")).toBe(graph);
      expect(body("jcl/jobs/payjob01.md")).toBe(jobPage);
    }
  });

  it("writes job, PROC and batch-flow pages whose links all resolve", async () => {
    await parseAll([...COBOL_FILES, ...JCL_FILES]);

    const job = page("jcl/jobs/payjob01.md");
    expect(job).toContain("| 3 | STEP030.RPT | PAYREPT | [PAYRPT](../procs/payrpt.md) | IF (STEP020.RC = 0) | PAYRPT.proc:3 |");
    expect(job).toContain("| REPORT (overridden by the job) | SYSOUT=A |");
    expect(job).toContain("which opens AUDIT-OUT (ASSIGN TO AUDIT), but the step has no DD AUDIT");

    const gl = page("jcl/jobs/gljob.md");
    expect(gl).toContain("GLPOST (RUN PROGRAM(GLPOST) in SYSTSIN)");
    expect(gl).toContain("| GLOUT | `PROD.GL.POSTINGS` | MOD | extends | GLDDS.jcl:1 |");
    expect(gl).not.toContain("is a system program");

    const proc = page("jcl/procs/payrpt.md");
    expect(proc).toContain("| &ENV | `TEST` |");
    expect(proc).toContain("- [PAYJOB01](../jobs/payjob01.md), step STEP030");

    const flow = page("jcl/batch-flow.md");
    expect(flow).toContain('J1 -->|"PROD.PAYROLL.MASTER"| J2');
    expect(flow).toContain("| `PROD.PAYROLL.MASTER` | PAYJOB01.STEP020 | GLJOB.POST, PAYJOB01.STEP030.RPT |");

    const lint = JSON.parse((await handleTool(wiki, "wiki_lint", {})) as string) as { issues: Array<{ page: string; category: string }> };
    const jclIssues = lint.issues.filter((i) => i.page.startsWith("jcl/"));
    expect(jclIssues).toEqual([]);
  });

  it("names a PROC's page after its member, which is what EXEC finds, whatever its PROC statement says", async () => {
    // Member OUTER, whose PROC statement says INNER: EXEC OUTER finds it, its page is outer.md.
    wiki.rawAdd("OUTER.proc", { content: "//INNER    PROC\n//S1       EXEC PGM=IEFBR14\n//         PEND\n" });
    wiki.rawAdd("ALIASJOB.jcl", { content: "//ALIASJOB JOB (ACCT01),'ALIAS'\n//STEP1    EXEC OUTER\n" });
    await parseAll(["OUTER.proc", "ALIASJOB.jcl"]);

    const job = page("jcl/jobs/aliasjob.md");
    expect(job).toContain("| 1 | STEP1.S1 | IEFBR14 (system) | [OUTER](../procs/outer.md) |");
    expect(job).toContain("- [OUTER](../procs/outer.md): cataloged, `OUTER.proc`, PROC statement INNER");
    expect(existsSync(join(tmp, "wiki", "jcl/procs/inner.md"))).toBe(false);
    const proc = page("jcl/procs/outer.md");
    expect(proc).toContain("# PROC OUTER");
    expect(proc).toContain("its PROC statement names it INNER");
    expect(proc).toContain("- [ALIASJOB](../jobs/aliasjob.md), step STEP1");
    expect(page("jcl/batch-flow.md")).toContain("[OUTER](procs/outer.md)");

    const lint = JSON.parse((await handleTool(wiki, "wiki_lint", {})) as string) as { issues: Array<{ page: string; category: string }> };
    expect(lint.issues.filter((i) => i.page.startsWith("jcl/"))).toEqual([]);
  });

  it("lists among a PROC page's sources the files of the jobs it names as callers", async () => {
    wiki.rawAdd("P.proc", { content: "//P        PROC\n//S1       EXEC PGM=IEFBR14\n//         PEND\n" });
    wiki.rawAdd("CALLER.jcl", { content: "//CALLER   JOB (ACCT01),'C'\n//STEP1    EXEC P\n" });
    wiki.rawAdd("OTHER.jcl", { content: "//OTHER    JOB (ACCT01),'O'\n//STEP1    EXEC PGM=IEFBR14\n" });
    await parseAll(["P.proc", "CALLER.jcl", "OTHER.jcl"]);
    const proc = page("jcl/procs/p.md");
    expect(proc).toContain("- [CALLER](../jobs/caller.md), step STEP1");
    const sources = proc.match(/sources:\n((?:  - .*\n)+)/)![1]!;
    expect(sources).toContain("raw/CALLER.jcl");
    expect(sources).toContain("raw/P.proc");
    expect(sources).not.toContain("raw/OTHER.jcl");
  });

  it("tells UNIX files apart by case: an exact id or path finds its own file", async () => {
    wiki.rawAdd("UPPER.jcl", { content: "//UPPER    JOB (ACCT01),'U'\n//S1       EXEC PGM=BPXBATCH\n//OUT      DD PATH='/u/app/Data',PATHOPTS=OWRONLY\n" });
    wiki.rawAdd("LOWER.jcl", { content: "//LOWER    JOB (ACCT01),'L'\n//S1       EXEC PGM=BPXBATCH\n//OUT      DD PATH='/u/app/data',PATHOPTS=OWRONLY\n" });
    await parseAll(["UPPER.jcl", "LOWER.jcl"]);
    const jobs = (result: Impact) => result.impactedByDepth.flatMap((l) => l.nodes.map((n) => n.node_id)).filter((id) => id.startsWith("job:"));
    expect(jobs(await impact("dataset:/u/app/Data"))).toEqual(["job:UPPER"]);
    expect(jobs(await impact("dataset:/u/app/data"))).toEqual(["job:LOWER"]);
    expect(jobs(await impact("/u/app/data", { kind: "dataset" }))).toEqual(["job:LOWER"]);
    expect(jobs(await impact("/u/app/Data"))).toEqual(["job:UPPER"]);
    // A spelling that is neither still names both.
    await expect(impact("dataset:/U/APP/DATA")).rejects.toThrow(/names more than one thing/);
  });

  it("keeps a job and a PROC with the same file name apart, whichever is parsed first", async () => {
    for (const [name, procFirst] of [["PAY", false], ["PAZ", true]] as const) {
      const lower = name.toLowerCase();
      wiki.rawAdd(`${name}.jcl`, { content: `//${name}JOB   JOB (ACCT01),'PAY'\n//STEP1    EXEC ${name}\n` });
      wiki.rawAdd(`${name}.proc`, { content: `//${name}      PROC\n//S1       EXEC PGM=PAYCALC\n//         PEND\n` });
      await parseAll(procFirst ? [`${name}.proc`, `${name}.jcl`] : [`${name}.jcl`, `${name}.proc`]);
      expect(existsSync(join(tmp, "raw", "parsed", "jcl", `${name}.jcl.model.json`)), name).toBe(true);
      expect(existsSync(join(tmp, "raw", "parsed", "jcl", `${name}.proc.model.json`)), name).toBe(true);
      expect(page(`jcl/jobs/${lower}job.md`), name).toContain(`| 1 | STEP1.S1 | PAYCALC | [${name}](../procs/${lower}.md) |`);
      expect(page(`jcl/procs/${lower}.md`), name).toContain(`- [${name}JOB](../jobs/${lower}job.md), step STEP1`);
      const graph = JSON.parse(readFileSync(join(tmp, "raw", "parsed", "jcl", "knowledge-graph.json"), "utf-8")) as { nodes: Array<{ id: string }> };
      expect(graph.nodes.map((n) => n.id), name).toContain(`job:${name}JOB`);
    }
  });

  it("gives two members with the same PROC statement a page each, linked from their own callers", async () => {
    wiki.rawAdd("PROCA.proc", { content: "//COMMON   PROC\n//S1       EXEC PGM=PGMA\n//         PEND\n" });
    wiki.rawAdd("PROCB.proc", { content: "//COMMON   PROC\n//S1       EXEC PGM=PGMB\n//         PEND\n" });
    wiki.rawAdd("JOBA.jcl", { content: "//JOBA     JOB (ACCT01),'A'\n//STEP1    EXEC PROCA\n" });
    wiki.rawAdd("JOBB.jcl", { content: "//JOBB     JOB (ACCT01),'B'\n//STEP1    EXEC PROCB\n" });
    await parseAll(["PROCA.proc", "PROCB.proc", "JOBA.jcl", "JOBB.jcl"]);

    const a = page("jcl/procs/proca.md");
    const b = page("jcl/procs/procb.md");
    expect(a).toContain("PGMA");
    expect(a).not.toContain("PGMB");
    // Its own file and its caller's, not the other member's.
    expect(a).toMatch(/sources:\n  - raw\/JOBA\.jcl\n  - raw\/PROCA\.proc\n[a-z]/);
    expect(a).toContain("- [JOBA](../jobs/joba.md), step STEP1");
    expect(a).not.toContain("JOBB");
    expect(b).toContain("PGMB");
    expect(b).toContain("- [JOBB](../jobs/jobb.md), step STEP1");
    expect(existsSync(join(tmp, "wiki", "jcl/procs/common.md"))).toBe(false);
    expect(page("jcl/jobs/joba.md")).toContain("[PROCA](../procs/proca.md)");
    expect(page("jcl/jobs/jobb.md")).toContain("[PROCB](../procs/procb.md)");
  });
  it("seals the JCL pages a re-parse rebuilds again, also when their text comes out the same", async () => {
    await parseAll([...COBOL_FILES, ...JCL_FILES]);
    expect(page("jcl/batch-flow.md")).toContain("raw/PAYEXTR.cbl");
    // The source is removed and added again under its name, changed in a comment only:
    // what the pages say stays the same, but the file they were sealed against is not.
    const source = join(tmp, "raw", "PAYEXTR.cbl");
    const lines = readFileSync(source, "utf-8").split("\n");
    lines.splice(1, 0, "      * A NOTE ADDED LATER");
    rmSync(source);
    rmSync(`${source}.meta.yaml`);
    wiki.rawAdd("PAYEXTR.cbl", { content: lines.join("\n") });
    const citing = (): string[] => Object.entries(wiki.sourceDriftState().pages)
      .filter(([, entries]) => entries.some((e) => e.source.includes("PAYEXTR.cbl")))
      .map(([path]) => path)
      .sort();
    expect(citing()).toContain("jcl/batch-flow.md");

    await handleTool(wiki, "code_parse", { path: "PAYEXTR.cbl" });
    expect(citing()).toEqual([]);
  });
});
