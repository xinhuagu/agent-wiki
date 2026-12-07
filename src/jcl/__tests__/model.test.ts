import { describe, expect, it } from "vitest";
import { parseJcl } from "../parser.js";
import { buildFileModel, buildLibrary, interpretJobs, interpretProc, parseDataset, parseDisp, dispUse, substituteSymbols } from "../model.js";
import { populateGraphFromJcl, stepNodeId, type CobolProgramInfo } from "../graph.js";
import { KnowledgeGraphBuilder } from "../../cobol/graph.js";
import type { JclDiagnostic, JclJob } from "../types.js";
import { ddDirection, generateBatchFlowPage, generateJobPage, generateProcPage } from "../wiki-gen.js";
import { resolveBundlePath } from "../../okf-compat.js";

function jobsOf(files: Record<string, string>, jobFile: string): { jobs: JclJob[]; diagnostics: JclDiagnostic[] } {
  const asts = Object.entries(files).map(([name, text]) => parseJcl(text, name));
  const { library } = buildLibrary(asts);
  const diagnostics: JclDiagnostic[] = [];
  const ast = asts.find((a) => a.sourceFile === jobFile)!;
  return { jobs: interpretJobs(jobFile, ast.statements, library, diagnostics).jobs, diagnostics };
}

const lines = (...l: string[]): string => l.join("\n");

describe("symbols", () => {
  it("substitutes &NAME and &NAME., keeps &&TEMP, and reports what has no value", () => {
    const unresolved = new Set<string>();
    expect(substituteSymbols("DSN=&HLQ..DATA.&ENV,X=&&TEMP,Y=&MISSING", { HLQ: "PROD", ENV: "T" }, unresolved)).toBe(
      "DSN=PROD.DATA.T,X=&&TEMP,Y=&MISSING",
    );
    expect([...unresolved]).toEqual(["MISSING"]);
  });

  it("applies SET values to the statements after them", () => {
    const { jobs } = jobsOf(
      {
        "J.jcl": lines(
          "//J JOB",
          "//  SET HLQ=TEST",
          "//S1 EXEC PGM=A",
          "//IN DD DSN=&HLQ..IN,DISP=SHR",
          "//  SET HLQ=PROD",
          "//S2 EXEC PGM=B",
          "//IN DD DSN=&HLQ..IN,DISP=SHR",
        ),
      },
      "J.jcl",
    );
    expect(jobs[0]!.steps.map((s) => s.dds[0]!.dataset!.dsn)).toEqual(["TEST.IN", "PROD.IN"]);
  });
});

describe("datasets and DISP", () => {
  it("reads members, generations, temporary and UNIX files", () => {
    expect(parseDataset("PROD.SALES(+1)")).toEqual({ dsn: "PROD.SALES", generation: "+1" });
    expect(parseDataset("PROD.SALES(0)")).toEqual({ dsn: "PROD.SALES", generation: "0" });
    expect(parseDataset("PROD.SALES(-1)")).toEqual({ dsn: "PROD.SALES", generation: "-1" });
    expect(parseDataset("prod.src(member)")).toEqual({ dsn: "PROD.SRC", member: "MEMBER" });
    expect(parseDataset("&&WORK")).toEqual({ dsn: "&&WORK", temporary: true });
    expect(parseDataset("'/u/app/In.txt'", true)).toEqual({ dsn: "/u/app/In.txt", path: true });
  });

  it("takes the use from DISP, NEW when it is left out", () => {
    expect(dispUse(parseDisp("SHR"))).toBe("reads");
    expect(dispUse(parseDisp("(NEW,CATLG,DELETE)"))).toBe("creates");
    expect(dispUse(parseDisp("MOD"))).toBe("extends");
    expect(dispUse(parseDisp("(OLD,DELETE)"))).toBe("exclusive");
    expect(parseDisp(undefined)).toEqual({ status: "NEW", defaulted: true });
    expect(parseDisp("(,PASS)")).toEqual({ status: "NEW", normal: "PASS", defaulted: true });
  });
});

describe("jobs", () => {
  it("reads steps, DDs, concatenations, SYSOUT, DUMMY, in-stream data and conditions", () => {
    const { jobs, diagnostics } = jobsOf(
      {
        "J.jcl": lines(
          "//J JOB (A),'NAME',CLASS=A",
          "//S1 EXEC PGM=ONE,PARM='X'",
          "//LIB DD DSN=A.LIB,DISP=SHR",
          "//   DD DSN=B.LIB,DISP=SHR",
          "//OUT DD SYSOUT=*",
          "//NUL DD DUMMY",
          "//IN DD *",
          "DATA",
          "/*",
          "// IF (S1.RC = 0) THEN",
          "//S2 EXEC PGM=TWO",
          "// ELSE",
          "//S3 EXEC PGM=THREE",
          "// ENDIF",
          "//S4 EXEC PGM=FOUR,COND=(4,LT)",
        ),
      },
      "J.jcl",
    );
    expect(diagnostics).toEqual([]);
    const job = jobs[0]!;
    expect(job).toMatchObject({ name: "J", accounting: "(A)", programmer: "NAME", params: { CLASS: "A" } });
    const [s1, s2, s3, s4] = job.steps;
    expect(s1!.params).toEqual({ PARM: "'X'" });
    expect(s1!.dds.map((d) => d.name)).toEqual(["LIB", "OUT", "NUL", "IN"]);
    expect(s1!.dds[0]!.concatenated!.map((c) => c.dataset!.dsn)).toEqual(["B.LIB"]);
    expect(s1!.dds[1]!.sysout).toBe("*");
    expect(s1!.dds[2]!.dummy).toBe(true);
    expect(s1!.dds[3]!.instream).toEqual({ lines: ["DATA"], total: 1 });
    expect(s2!.conditions).toEqual(["IF (S1.RC = 0)"]);
    expect(s3!.conditions).toEqual(["ELSE of IF (S1.RC = 0)"]);
    expect(s4!.conditions).toBeUndefined();
    expect(s4!.params.COND).toBe("(4,LT)");
  });

  it("resolves backward references to the dataset of an earlier DD", () => {
    const { jobs } = jobsOf(
      {
        "J.jcl": lines(
          "//J JOB",
          "//S1 EXEC PGM=A",
          "//OUT DD DSN=&&TEMP,DISP=(NEW,PASS)",
          "//S2 EXEC PGM=B",
          "//IN DD DSN=*.S1.OUT,DISP=(OLD,DELETE)",
          "//S3 EXEC PGM=C",
          "//BAD DD DSN=*.S9.OUT,DISP=SHR",
        ),
      },
      "J.jcl",
    );
    const input = jobs[0]!.steps[1]!.dds[0]!;
    expect(input.referback).toBe("*.S1.OUT");
    expect(input.dataset).toEqual({ dsn: "&&TEMP", temporary: true });
    expect(input.use).toBe("exclusive");
    expect(jobs[0]!.steps[2]!.dds[0]!.dataset).toBeUndefined();
  });

  it("finds the programs a TSO batch step and an IMS region start", () => {
    const { jobs } = jobsOf(
      {
        "J.jcl": lines(
          "//J JOB",
          "//TSO EXEC PGM=IKJEFT01",
          "//SYSTSIN DD *",
          " DSN SYSTEM(DB2P)",
          " RUN PROGRAM(PAYDB2) PLAN(PAYPLAN)",
          "/*",
          "//IMS EXEC PGM=DFSRRC00,PARM='BMP,PAYIMS,PAYPSB'",
        ),
      },
      "J.jcl",
    );
    expect(jobs[0]!.steps[0]!.runs).toEqual([{ program: "PAYDB2", via: "RUN PROGRAM(PAYDB2) in SYSTSIN", line: 5 }]);
    expect(jobs[0]!.steps[1]!.runs).toEqual([{ program: "PAYIMS", via: "PARM of DFSRRC00 (BMP region)", line: 7 }]);
  });

  it("finds a program started past the lines of SYSTSIN it keeps", () => {
    const setup = Array.from({ length: 45 }, (_, k) => ` ALLOC FI(F${k}) DUMMY`);
    const { jobs } = jobsOf(
      { "J.jcl": lines("//J JOB", "//TSO EXEC PGM=IKJEFT01", "//SYSTSIN DD *", ...setup, " RUN PROGRAM(PAYDB2) PLAN(P)", "/*") },
      "J.jcl",
    );
    const step = jobs[0]!.steps[0]!;
    expect(step.runs).toEqual([{ program: "PAYDB2", via: "RUN PROGRAM(PAYDB2) in SYSTSIN", line: 49 }]);
    expect(step.dds[0]!.instream).toMatchObject({ total: 46 });
    expect(step.dds[0]!.instream!.lines).toHaveLength(40);
  });

  it("joins a TSO command continued with - or +, and skips comments, in the excerpt and past it", () => {
    const setup = Array.from({ length: 38 }, (_, k) => ` ALLOC FI(F${k}) DUMMY`);
    const { jobs } = jobsOf(
      {
        "J.jcl": lines(
          "//J JOB",
          "//TSO EXEC PGM=IKJEFT01",
          "//SYSTSIN DD *",
          " DSN SYSTEM(DB2P)",
          " RUN -",
          "   PROGRAM(PAYROLL) PLAN(P)",
          " RUN PROG+",
          "     RAM(PAYDB3)",
          " * RUN PROGRAM(OLDPGM)",
          "*RUN PROGRAM(OLD2)",
          " RUN PROGRAM(NEWPGM) /* was RUN PROGRAM(OLD3) */",
          ...setup.slice(0, 31),
          " RUN -",
          "   PROGRAM(EDGE)",
          ...setup,
          " RUN -",
          "   PROGRAM(LATE)",
          " * RUN PROGRAM(OLD4)",
          "/*",
        ),
      },
      "J.jcl",
    );
    const step = jobs[0]!.steps[0]!;
    expect(step.runs!.map((r) => [r.program, r.line])).toEqual([
      ["PAYROLL", 5],
      ["PAYDB3", 7],
      ["NEWPGM", 11],
      ["EDGE", 43],
      ["LATE", 83],
    ]);
    expect(step.dds[0]!.instream!.lines).toHaveLength(40);
  });

  it("reads the PROGRAM operand of a RUN command, in any order, and nothing in quotes", () => {
    const { jobs } = jobsOf(
      {
        "J.jcl": lines(
          "//J JOB",
          "//TSO EXEC PGM=IKJEFT01",
          "//SYSTSIN DD *",
          " DSN SYSTEM(DB2P)",
          " RUN PROGRAM(REALPGM) PARMS('RUN PROGRAM(FAKEPGM)')",
          " RUN PLAN(PAYPLAN) PROGRAM(LATEOP) LIB('PROD.LOAD')",
          " RUN PARMS('A/*B') PROGRAM(SLASH)",
          " RUN PARMS('IT''S RUN PROGRAM(FAKE2)') PROG(QUOTED)",
          " RUN PARMS('SPLIT -",
          "   RUN PROGRAM(FAKE3)') PROGRAM(CONT)",
          " FREE FI(RUN) PARMS(RUN PROGRAM(NOTRUN))",
          " END",
          "/*",
        ),
      },
      "J.jcl",
    );
    expect(jobs[0]!.steps[0]!.runs!.map((r) => [r.program, r.line])).toEqual([
      ["REALPGM", 5],
      ["LATEOP", 6],
      ["SLASH", 7],
      ["QUOTED", 8],
      ["CONT", 9],
    ]);
  });

  it("reads in-stream data to column 80, past where a statement ends", () => {
    const { jobs } = jobsOf(
      {
        "J.jcl": lines(
          "//J JOB",
          "//TSO EXEC PGM=IKJEFT01",
          "//SYSTSIN DD *",
          `${" ".repeat(60)}RUN PROGRAM(PAYDB2)`,
          ` DSN SYSTEM(DB2P)${" ".repeat(55)}00020000`,
          "/*",
        ),
      },
      "J.jcl",
    );
    const step = jobs[0]!.steps[0]!;
    expect(step.runs).toEqual([{ program: "PAYDB2", via: "RUN PROGRAM(PAYDB2) in SYSTSIN", line: 4 }]);
    // A sequence number in columns 73-80 is not data.
    expect(step.dds[0]!.instream!.lines).toEqual([`${" ".repeat(60)}RUN PROGRAM(PAYDB2)`, " DSN SYSTEM(DB2P)"]);
  });

  it("drops a PROC's in-stream data when the job puts a dataset in its place", () => {
    const { jobs } = jobsOf(
      {
        "TSOPROC.proc": lines(
          "//TSOPROC PROC",
          "//S EXEC PGM=IKJEFT01",
          "//SYSTSIN DD *",
          " RUN PROGRAM(OLDPGM)",
          "/*",
          "//  PEND",
        ),
        "J.jcl": lines("//J JOB", "//STEP1 EXEC TSOPROC", "//S.SYSTSIN DD DSN=PROD.CONTROL,DISP=SHR"),
      },
      "J.jcl",
    );
    const step = jobs[0]!.steps[0]!;
    const systsin = step.dds.find((d) => d.name === "SYSTSIN")!;
    expect(systsin).toMatchObject({ overridden: "override", dataset: { dsn: "PROD.CONTROL" } });
    expect(systsin.instream).toBeUndefined();
    expect(step.runs).toBeUndefined();
  });
});

describe("PROCs", () => {
  it("takes a .proc file with steps and no PROC statement as a cataloged PROC named after its member", () => {
    const { jobs, diagnostics } = jobsOf(
      {
        "PAYPROC.proc": lines("//S EXEC PGM=PAYROLL", "//IN DD DSN=PROD.PAY.IN,DISP=SHR"),
        "J.jcl": lines("//J JOB", "//CALL EXEC PAYPROC"),
      },
      "J.jcl",
    );
    const step = jobs[0]!.steps[0]!;
    expect(step).toMatchObject({ program: "PAYROLL", procs: ["PAYPROC"], path: ["CALL", "S"] });
    expect(step.unresolvedProc).toBeUndefined();
    expect(step.dds[0]!.dataset).toEqual({ dsn: "PROD.PAY.IN" });
    expect(diagnostics.filter((d) => /PAYPROC/.test(d.message))).toEqual([]);
    expect(buildFileModel(parseJcl(lines("//S EXEC PGM=PAYROLL"), "PAYPROC.proc"))).toMatchObject({ kind: "proc", procs: [{ name: "PAYPROC", steps: 1 }] });
    // In a .jcl file the same lines are an INCLUDE member.
    expect(buildFileModel(parseJcl(lines("//S EXEC PGM=PAYROLL"), "STEPS.jcl")).kind).toBe("include");
  });

  const proc = lines(
    "//MYPROC PROC ENV=TEST,OUT=REPORT",
    "//P1 EXEC PGM=READER,PARM='&ENV'",
    "//IN DD DSN=&ENV..INPUT,DISP=SHR",
    "//OUT DD DSN=&ENV..&OUT,DISP=(NEW,CATLG)",
    "//P2 EXEC PGM=WRITER",
    "//LOG DD SYSOUT=*",
    "//OLD DD DUMMY",
    "// PEND",
  );

  it("expands a cataloged PROC with its defaults and the EXEC's values", () => {
    const { jobs, diagnostics } = jobsOf(
      { "MYPROC.proc": proc, "J.jcl": lines("//J JOB", "//  SET OUT=SETVALUE", "//S1 EXEC MYPROC,ENV=PROD") },
      "J.jcl",
    );
    expect(diagnostics).toEqual([]);
    const [p1, p2] = jobs[0]!.steps;
    expect(p1!.path).toEqual(["S1", "P1"]);
    expect(p1!.procs).toEqual(["MYPROC"]);
    expect(p1!.sourceFile).toBe("MYPROC.proc");
    expect(p1!.params.PARM).toBe("'PROD'");
    // EXEC value over the default; the PROC default over SET
    expect(p1!.dds.map((d) => d.dataset?.dsn)).toEqual(["PROD.INPUT", "PROD.REPORT"]);
    expect(p2!.path).toEqual(["S1", "P2"]);
    expect(jobs[0]!.procsUsed).toEqual([{ name: "MYPROC", kind: "cataloged", sourceFile: "MYPROC.proc" }]);
  });

  it("applies DD overrides and additions, qualified and not, and EXEC parameter overrides", () => {
    const { jobs, diagnostics } = jobsOf(
      {
        "MYPROC.proc": proc,
        "J.jcl": lines(
          "//J JOB",
          "//S1 EXEC MYPROC,PARM.P2='Z',TIME=5",
          "//P1.IN DD DSN=OTHER.INPUT",
          "//EXTRA DD DSN=EXTRA.FILE,DISP=SHR",
          "//P2.LOG DD DSN=LOG.FILE,DISP=MOD",
          "//P2.OLD DD DSN=NOW.REAL,DISP=SHR",
          "//P9.X DD DUMMY",
        ),
      },
      "J.jcl",
    );
    const [p1, p2] = jobs[0]!.steps;
    const input = p1!.dds.find((d) => d.name === "IN")!;
    expect(input).toMatchObject({ overridden: "override", dataset: { dsn: "OTHER.INPUT" }, disp: { status: "SHR" }, sourceFile: "J.jcl", line: 3 });
    // An unqualified DD after P1.IN goes to P1 (the step the last qualified DD named).
    expect(p1!.dds.find((d) => d.name === "EXTRA")).toMatchObject({ overridden: "added", dataset: { dsn: "EXTRA.FILE" } });
    // SYSOUT gives way to the DSN that overrides it; DUMMY gives way to a dataset.
    expect(p2!.dds.find((d) => d.name === "LOG")).toMatchObject({ dataset: { dsn: "LOG.FILE" }, use: "extends" });
    expect(p2!.dds.find((d) => d.name === "LOG")!.sysout).toBeUndefined();
    expect(p2!.dds.find((d) => d.name === "OLD")).toMatchObject({ dataset: { dsn: "NOW.REAL" } });
    expect(p2!.dds.find((d) => d.name === "OLD")!.dummy).toBeUndefined();
    expect(p2!.params).toMatchObject({ PARM: "'Z'", TIME: "5" });
    expect(p1!.params.TIME).toBe("5");
    expect(diagnostics.map((d) => d.message)).toEqual([expect.stringContaining("names step P9, which PROC MYPROC does not have")]);
  });

  it("undoes a PROC's DUMMY with a path or SYSOUT, but not with /dev/null or NULLFILE", () => {
    const { jobs } = jobsOf(
      {
        "OUTP.proc": lines("//OUTP PROC", "//S EXEC PGM=RPT", "//OUT DD DUMMY", "//IN DD DUMMY", "//LOG DD DUMMY", "//NUL DD DUMMY", "//  PEND"),
        "J.jcl": lines(
          "//J JOB",
          "//STEP1 EXEC OUTP",
          "//S.OUT DD PATH='/u/app/report',PATHOPTS=OWRONLY",
          "//S.IN DD PATH='/dev/null'",
          "//S.LOG DD SYSOUT=*",
          "//S.NUL DD DSN=NULLFILE",
        ),
      },
      "J.jcl",
    );
    const dds = jobs[0]!.steps[0]!.dds;
    const dd = (name: string) => dds.find((d) => d.name === name)!;
    expect(dd("OUT").dummy).toBeUndefined();
    expect(dd("OUT").dataset).toEqual({ dsn: "/u/app/report", path: true });
    expect(dd("LOG").dummy).toBeUndefined();
    expect(dd("LOG").sysout).toBe("*");
    expect(dd("IN").dummy).toBe(true);
    expect(dd("NUL").dummy).toBe(true);
  });

  it("reads /dev/null and NULLFILE as dummy on their own, quoted or not, and makes no dataset of them", () => {
    const { jobs } = jobsOf(
      {
        "J.jcl": lines(
          "//J JOB",
          "//S EXEC PGM=RPT",
          "//OUT DD PATH='/dev/null',PATHOPTS=OWRONLY",
          "//NUL1 DD DSN=NULLFILE",
          "//NUL2 DD DSN='NULLFILE'",
          "//NUL3 DD DSNAME=nullfile",
          "//REAL DD DSN='PROD.NULLFILE',DISP=SHR",
        ),
      },
      "J.jcl",
    );
    const dds = jobs[0]!.steps[0]!.dds;
    const dd = (name: string) => dds.find((d) => d.name === name)!;
    for (const name of ["OUT", "NUL1", "NUL2", "NUL3"]) {
      expect(dd(name).dummy, name).toBe(true);
      expect(dd(name).dataset, name).toBeUndefined();
    }
    expect(dd("REAL").dummy).toBeUndefined();
    expect(dd("REAL").dataset).toMatchObject({ dsn: "PROD.NULLFILE" });
  });

  it("takes a UNIX file's direction from PATHOPTS, and passes it between jobs", () => {
    const files = {
      "W.jcl": lines("//W JOB", "//S EXEC PGM=BPXBATCH", "//OUT DD PATH='/u/app/data',PATHOPTS=OWRONLY", "//RW DD PATH='/u/app/both',PATHOPTS=ORDWR"),
      "R.jcl": lines("//R JOB", "//S EXEC PGM=BPXBATCH", "//IN DD PATH='/u/app/data',PATHOPTS=ORDONLY"),
    };
    const writer = jobsOf(files, "W.jcl").jobs[0]!;
    const reader = jobsOf(files, "R.jcl").jobs[0]!;
    const dd = (job: JclJob, name: string) => job.steps[0]!.dds.find((d) => d.name === name)!;
    expect(dd(writer, "OUT").use).toBe("writes");
    expect(dd(writer, "RW").use).toBe("updates");
    expect(dd(reader, "IN").use).toBe("reads");
    // No COBOL program says how it opens these: PATHOPTS does.
    expect(ddDirection(dd(writer, "OUT"), writer.steps[0]!, new Map())).toEqual({ writes: true, reads: false });
    expect(ddDirection(dd(writer, "RW"), writer.steps[0]!, new Map())).toEqual({ writes: true, reads: true });
    const flow = generateBatchFlowPage([writer, reader], [], new Map(), 0).content;
    expect(flow).toMatch(/\| `\/u\/app\/data` \|[^\n]*W\.S[^\n]*R\.S/);
  });

  it("takes a dataset's direction from how the program opens it, whatever DISP says", () => {
    const files = {
      "W.jcl": lines("//WRITE JOB", "//S EXEC PGM=WRITER", "//OUT DD DSN=PROD.DATA,DISP=SHR"),
      "R.jcl": lines("//READ JOB", "//S EXEC PGM=READER", "//IN DD DSN=PROD.DATA,DISP=SHR"),
      "N.jcl": lines("//NEW JOB", "//S EXEC PGM=LOADER", "//IN DD DSN=PROD.SEED,DISP=(NEW,CATLG)"),
    };
    const writer = jobsOf(files, "W.jcl").jobs[0]!;
    const reader = jobsOf(files, "R.jcl").jobs[0]!;
    const loader = jobsOf(files, "N.jcl").jobs[0]!;
    const opens = (ddname: string, mode: string): CobolProgramInfo => ({ resolved: true, files: [{ file: "F", assign: ddname, ddname, openModes: [mode], line: 1 }] });
    const programs = new Map([
      ["WRITER", opens("OUT", "OUTPUT")],
      ["READER", opens("IN", "INPUT")],
      ["LOADER", opens("IN", "INPUT")],
    ]);
    const first = (job: JclJob) => job.steps[0]!.dds[0]!;
    expect(ddDirection(first(writer), writer.steps[0]!, programs)).toEqual({ writes: true, reads: false });
    expect(ddDirection(first(reader), reader.steps[0]!, programs)).toEqual({ writes: false, reads: true });
    expect(ddDirection(first(loader), loader.steps[0]!, programs)).toEqual({ writes: false, reads: true });
    // Without the programs' OPEN modes, DISP is all there is.
    expect(ddDirection(first(writer), writer.steps[0]!, new Map())).toEqual({ writes: false, reads: true });
    expect(ddDirection(first(loader), loader.steps[0]!, new Map())).toEqual({ writes: true, reads: false });
    const flow = generateBatchFlowPage([writer, reader], [], programs, 0).content;
    expect(flow).toMatch(/\| `PROD\.DATA` \|[^\n]*WRITE\.S[^\n]*READ\.S/);
  });

  it("reads no dataset concatenated after a DUMMY, as the system reads none", () => {
    const files = {
      "S.jcl": lines(
        "//SORTJOB JOB",
        "//S EXEC PGM=SORT",
        "//SORTIN DD DUMMY",
        "//  DD DSN=PROD.UNUSED,DISP=SHR",
        "//IN2 DD DSN=PROD.FIRST,DISP=SHR",
        "//  DD DUMMY",
        "//  DD DSN=PROD.AFTER,DISP=SHR",
      ),
      "W.jcl": lines("//WRITE JOB", "//S EXEC PGM=W", "//A DD DSN=PROD.UNUSED,DISP=MOD", "//B DD DSN=PROD.AFTER,DISP=MOD", "//C DD DSN=PROD.FIRST,DISP=MOD"),
    };
    const sort = jobsOf(files, "S.jcl").jobs[0]!;
    const writer = jobsOf(files, "W.jcl").jobs[0]!;
    const builder = new KnowledgeGraphBuilder();
    populateGraphFromJcl(builder, [sort, writer]);
    const read = builder.edgesFrom(stepNodeId(sort, sort.steps[0]!)).filter((e) => e.kind === "READS_WRITES").map((e) => e.to);
    expect(read).toEqual(["dataset:PROD.FIRST"]);
    const flow = generateBatchFlowPage([writer, sort], [], new Map(), 0).content;
    expect(flow).toMatch(/\| `PROD\.FIRST` \| WRITE\.S \| SORTJOB\.S \|/);
    expect(flow).not.toMatch(/PROD\.(UNUSED|AFTER)[^\n]*SORTJOB/);
    const page = generateJobPage(sort, new Map()).content;
    const datasets = page.slice(page.indexOf("## Datasets"), page.indexOf("## Step details"));
    expect(datasets).toContain("PROD.FIRST");
    expect(datasets).not.toMatch(/PROD\.(UNUSED|AFTER)/);
    // The step's DD table still shows every statement, and says the ones after DUMMY are not read.
    expect(page).toMatch(/\| ↳ \| `PROD\.UNUSED` \|[^\n]*not read, after DUMMY/);
    expect(page).toMatch(/\| ↳ \| `PROD\.AFTER` \|[^\n]*not read, after DUMMY/);
  });

  it("takes a UNIX file's direction from its access mode when PATHOPTS also creates or appends", () => {
    const files = {
      "W.jcl": lines(
        "//W JOB",
        "//S EXEC PGM=BPXBATCH",
        "//A DD PATH='/u/a',PATHOPTS=(ORDWR,OCREAT)",
        "//B DD PATH='/u/b',PATHOPTS=(OWRONLY,OCREAT)",
        "//C DD PATH='/u/c',PATHOPTS=(ORDONLY,OCREAT)",
        "//D DD PATH='/u/d',PATHOPTS=(OAPPEND,ORDWR)",
        "//E DD PATH='/u/e',PATHOPTS=(OWRONLY,OAPPEND)",
        "//F DD PATH='/u/f',PATHOPTS=OCREAT",
        "//G DD PATH='/u/g',PATHOPTS=OAPPEND",
      ),
      "O.jcl": lines("//O JOB", "//S EXEC PGM=BPXBATCH", "//OUT DD PATH='/u/a',PATHOPTS=OWRONLY"),
    };
    const job = jobsOf(files, "W.jcl").jobs[0]!;
    const other = jobsOf(files, "O.jcl").jobs[0]!;
    const use = (name: string) => job.steps[0]!.dds.find((d) => d.name === name)!.use;
    expect(["A", "B", "C", "D", "E", "F", "G"].map(use)).toEqual(["updates", "creates", "reads", "updates", "extends", "creates", "extends"]);
    const flow = generateBatchFlowPage([job, other], [], new Map(), 0).content;
    // W opens /u/a for reading and writing, so it reads what O writes.
    expect(flow).toContain("| `/u/a` | W.S, O.S | W.S |");
    expect(flow).toMatch(/J\d\["O"\][\s\S]*J\d -->\|"\/u\/a"\| J\d/);
  });

  it("lists among a page's sources the COBOL programs whose files it reports on", () => {
    const files = {
      "W.jcl": lines("//WRITE JOB", "//S EXEC PGM=WRITER", "//OUT DD DSN=PROD.DATA,DISP=OLD"),
      "R.jcl": lines("//READ JOB", "//S EXEC PGM=READER", "//IN DD DSN=PROD.DATA,DISP=OLD", "//LOG DD DSN=PROD.LOG,DISP=SHR"),
      "M.jcl": lines("//MISS JOB", "//S EXEC PGM=LOGGER"),
    };
    const writer = jobsOf(files, "W.jcl").jobs[0]!;
    const reader = jobsOf(files, "R.jcl").jobs[0]!;
    const missing = jobsOf(files, "M.jcl").jobs[0]!;
    const program = (sourceFile: string, ddname: string, mode: string): CobolProgramInfo => ({
      resolved: true,
      sourceFile,
      files: [{ file: "F", assign: ddname, ddname, openModes: mode ? [mode] : [], line: 1 }],
    });
    const programs = new Map([
      ["WRITER", program("cobol/W.cbl", "OUT", "OUTPUT")],
      ["READER", program("cobol/R.cbl", "IN", "INPUT")],
      ["LOGGER", program("cobol/L.cbl", "LOG", "EXTEND")],
      ["UNUSED", program("cobol/U.cbl", "OUT", "OUTPUT")],
    ]);
    const sources = (content: string) => content.match(/^sources: (.*)$/m)![1]!;
    const flow = generateBatchFlowPage([writer, reader, missing], [], programs, 0).content;
    expect(flow).toMatch(/\| `PROD\.DATA` \| WRITE\.S \| READ\.S \|/);
    expect(sources(flow)).toBe('["raw/M.jcl", "raw/R.jcl", "raw/W.jcl", "raw/cobol/R.cbl", "raw/cobol/W.cbl"]');
    // A job page reports a file the program opens that the step has no DD for.
    expect(sources(generateJobPage(missing, programs).content)).toBe('["raw/M.jcl", "raw/cobol/L.cbl"]');
    // Nothing on WRITE's page comes from WRITER's source.
    expect(sources(generateJobPage(writer, programs).content)).toBe('["raw/W.jcl"]');
  });

  it("expands a PROC that calls another member named like its own PROC statement", () => {
    // Member A says //COMMON PROC and runs EXEC COMMON, which is the member COMMON: no recursion.
    const asts = [
      parseJcl(lines("//COMMON PROC", "//S EXEC COMMON", "//  PEND"), "A.proc"),
      parseJcl(lines("//COMMON PROC", "//S1 EXEC PGM=PAYROLL", "//  PEND"), "COMMON.proc"),
    ];
    const { library } = buildLibrary(asts);
    const { steps, diagnostics } = interpretProc(library.procs.get("A")!, library);
    expect(diagnostics.filter((d) => /calls itself/.test(d.message))).toEqual([]);
    expect(steps.map((s) => s.program)).toEqual(["PAYROLL"]);
    // A member that does call itself is still stopped.
    const self = [parseJcl(lines("//LOOP PROC", "//S EXEC LOOP", "//  PEND"), "LOOP.proc")];
    const lib = buildLibrary(self).library;
    expect(interpretProc(lib.procs.get("LOOP")!, lib).diagnostics.some((d) => /calls itself/.test(d.message))).toBe(true);
  });

  it("encodes a name's # in the links to its page, and the link reaches that page", () => {
    const files = {
      "PAY.jcl": lines("//PAY#1 JOB", "//S EXEC PAY@P"),
      "PAY@P.proc": lines("//PAY@P PROC", "//S EXEC PGM=RPT", "//  PEND"),
    };
    const job = jobsOf(files, "PAY.jcl").jobs[0]!;
    const flow = generateBatchFlowPage([job], [], new Map(), 0);
    expect(flow.content).toContain("[PAY#1](jobs/pay%231.md)");
    expect(flow.content).toContain("[PAY@P](procs/pay@p.md)");
    expect(resolveBundlePath("jobs/pay%231.md", flow.path)).toBe("jcl/jobs/pay#1.md");
  });

  it("puts the job's in-stream data in place of a PROC's dataset, path or SYSOUT", () => {
    const { jobs } = jobsOf(
      {
        "INP.proc": lines(
          "//INP PROC",
          "//S EXEC PGM=RPT",
          "//IN DD PATH='/u/app/input',PATHOPTS=ORDONLY",
          "//CTL DD DSN=PROD.CTL,DISP=SHR",
          "//PRT DD SYSOUT=A",
          "//  PEND",
        ),
        "J.jcl": lines("//J JOB", "//STEP1 EXEC INP", "//S.IN DD *", "A", "/*", "//S.CTL DD *", "B", "/*", "//S.PRT DD *", "C", "/*"),
      },
      "J.jcl",
    );
    for (const dd of jobs[0]!.steps[0]!.dds) {
      expect(dd.instream, dd.name).toBeDefined();
      expect(dd.dataset, dd.name).toBeUndefined();
      expect(dd.sysout, dd.name).toBeUndefined();
      expect(dd.params, dd.name).toEqual({});
    }
  });

  it("keeps the values the calling EXEC gives over a SET in the PROC", () => {
    const { jobs } = jobsOf(
      {
        "P.proc": lines(
          "//P PROC",
          "//  SET PG=OLDPGM,HLQ=TEST,ENV=T",
          "//S EXEC PGM=&PG",
          "//IN DD DSN=&HLQ..INPUT.&ENV,DISP=SHR",
          "//  PEND",
        ),
        "J.jcl": lines("//J JOB", "//STEP1 EXEC P,PG=NEWPGM,HLQ=PROD"),
      },
      "J.jcl",
    );
    const step = jobs[0]!.steps[0]!;
    expect(step.program).toBe("NEWPGM");
    // ENV is not on the EXEC, so the PROC's SET gives it.
    expect(step.dds[0]!.dataset!.dsn).toBe("PROD.INPUT.T");
  });

  it("keeps a PROC's defaults over a SET in the PROC, in a job and on the PROC's own page", () => {
    const files = {
      "P.proc": lines(
        "//P PROC PG=PAYROLL,HLQ=PROD",
        "//  SET PG=OLDPGM,HLQ=TEST,ENV=T",
        "//S EXEC PGM=&PG",
        "//IN DD DSN=&HLQ..INPUT.&ENV,DISP=SHR",
        "//  PEND",
      ),
      "J.jcl": lines("//J JOB", "//STEP1 EXEC P"),
    };
    const step = jobsOf(files, "J.jcl").jobs[0]!.steps[0]!;
    expect(step.program).toBe("PAYROLL");
    // ENV has no default on the PROC statement, so the SET gives it.
    expect(step.dds[0]!.dataset!.dsn).toBe("PROD.INPUT.T");
    const { library } = buildLibrary([parseJcl(files["P.proc"], "P.proc")]);
    const own = interpretProc(library.procs.get("P")!, library).steps[0]!;
    expect(own.program).toBe("PAYROLL");
    expect(own.dds[0]!.dataset!.dsn).toBe("PROD.INPUT.T");
  });

  it("keeps a SET made in a PROC for the rest of the job, but not a PROC default or an EXEC value", () => {
    const files = {
      "P.proc": lines(
        "//P PROC HLQ=PROD",
        "//  SET PG=PAYROLL,HLQ=TEST",
        "//S EXEC PGM=&PG",
        "//  PEND",
      ),
      "Q.proc": lines("//Q PROC", "//  SET DS=FROM.INNER", "//S EXEC PGM=INNER", "//  PEND"),
      "R.proc": lines("//R PROC DS=FROM.OUTER", "//S EXEC Q", "//T EXEC PGM=X", "//IN DD DSN=&DS,DISP=SHR", "//  PEND"),
      "J.jcl": lines(
        "//J JOB",
        "//  SET HLQ=JOB",
        "//STEP1 EXEC P,ENV=E",
        "//STEP2 EXEC PGM=&PG",
        "//IN DD DSN=&HLQ..IN.&ENV,DISP=SHR",
        "//STEP3 EXEC R",
        "//STEP4 EXEC PGM=Y",
        "//IN DD DSN=&DS,DISP=SHR",
      ),
    };
    const { jobs } = jobsOf(files, "J.jcl");
    const steps = jobs[0]!.steps;
    const byPath = new Map(steps.map((s) => [s.path.join("."), s]));
    expect(byPath.get("STEP1.S")!.program).toBe("PAYROLL");
    // The PROC's SET of PG holds after it returns; its HLQ default and the EXEC's ENV do not.
    expect(byPath.get("STEP2")!.program).toBe("PAYROLL");
    expect(byPath.get("STEP2")!.dds[0]!.dataset!.dsn).toBe("JOB.IN.&ENV");
    // A SET in a nested PROC holds for the rest of the job, but not where the calling PROC fixes the symbol.
    expect(byPath.get("STEP3.T")!.dds[0]!.dataset!.dsn).toBe("FROM.OUTER");
    expect(byPath.get("STEP4")!.dds[0]!.dataset!.dsn).toBe("FROM.INNER");
  });

  it("expands in-stream PROCs, nested PROCs, and records a PROC that was not parsed", () => {
    const { jobs, diagnostics } = jobsOf(
      {
        "INNER.proc": lines("//INNER PROC", "//I1 EXEC PGM=DEEP"),
        "J.jcl": lines(
          "//J JOB",
          "//LOCAL PROC",
          "//L1 EXEC PGM=SHALLOW",
          "//L2 EXEC INNER",
          "// PEND",
          "//S1 EXEC LOCAL",
          "//S2 EXEC NOWHERE",
          "//X DD DSN=SOME.FILE,DISP=SHR",
        ),
      },
      "J.jcl",
    );
    const steps = jobs[0]!.steps;
    expect(steps.map((s) => [s.path.join("."), s.program ?? s.unresolvedProc, s.procs])).toEqual([
      ["S1.L1", "SHALLOW", ["LOCAL"]],
      ["S1.L2.I1", "DEEP", ["LOCAL", "INNER"]],
      ["S2", "NOWHERE", undefined],
    ]);
    expect(steps[2]!.dds[0]!.dataset!.dsn).toBe("SOME.FILE");
    expect(jobs[0]!.procsUsed.map((p) => [p.name, p.kind])).toEqual([
      ["LOCAL", "in-stream"],
      ["INNER", "cataloged"],
      ["NOWHERE", "unresolved"],
    ]);
    expect(diagnostics.some((d) => d.message.includes("calls PROC NOWHERE"))).toBe(true);
  });

  it("stops a PROC that calls itself", () => {
    const { jobs, diagnostics } = jobsOf(
      { "LOOP.proc": lines("//LOOP PROC", "//L EXEC LOOP"), "J.jcl": lines("//J JOB", "//S EXEC LOOP") },
      "J.jcl",
    );
    expect(jobs[0]!.steps.map((s) => s.unresolvedProc)).toEqual(["LOOP"]);
    expect(diagnostics.some((d) => d.severity === "error" && d.message.includes("calls itself"))).toBe(true);
  });

  it("shows a PROC's steps with its defaults", () => {
    const ast = parseJcl(proc, "MYPROC.proc");
    const { library } = buildLibrary([ast]);
    const { steps } = interpretProc(library.procs.get("MYPROC")!, library);
    expect(steps.map((s) => [s.path.join("."), s.program, s.dds.map((d) => d.dataset?.dsn ?? null)])).toEqual([
      ["P1", "READER", ["TEST.INPUT", "TEST.REPORT"]],
      ["P2", "WRITER", [null, null]],
    ]);
  });
});

describe("INCLUDE and file kinds", () => {
  it("splices a parsed INCLUDE member in place and records a missing one", () => {
    const { jobs, diagnostics } = jobsOf(
      {
        "DDS.jcl": lines("//ADDED DD DSN=FROM.INCLUDE,DISP=SHR"),
        "J.jcl": lines("//J JOB", "//S1 EXEC PGM=A", "// INCLUDE MEMBER=DDS", "// INCLUDE MEMBER=GONE"),
      },
      "J.jcl",
    );
    const dd = jobs[0]!.steps[0]!.dds[0]!;
    expect(dd).toMatchObject({ name: "ADDED", sourceFile: "DDS.jcl", dataset: { dsn: "FROM.INCLUDE" } });
    expect(jobs[0]!.includes).toEqual([
      { member: "DDS", line: 3, resolved: true, sourceFile: "DDS.jcl" },
      { member: "GONE", line: 4, resolved: false },
    ]);
    expect(diagnostics.some((d) => d.message.includes("MEMBER=GONE"))).toBe(true);
  });

  it("names every file a page was built from in its sources: INCLUDE members and concatenated DDs too", () => {
    const files = {
      "ENV.jcl": lines("//  SET PG=PAYROLL,HLQ=PROD"),
      "MORE.jcl": lines("//         DD DSN=&HLQ..EXTRA,DISP=SHR"),
      "P.proc": lines("//P PROC", "// INCLUDE MEMBER=ENV", "//S EXEC PGM=&PG", "//IN DD DSN=&HLQ..IN,DISP=SHR", "//  PEND"),
      "J.jcl": lines("//J JOB", "// INCLUDE MEMBER=ENV", "//S1 EXEC PGM=&PG", "//IN DD DSN=&HLQ..IN,DISP=SHR", "// INCLUDE MEMBER=MORE"),
    };
    const { jobs } = jobsOf(files, "J.jcl");
    const job = jobs[0]!;
    expect(job.steps[0]!.program).toBe("PAYROLL");
    expect(job.includes).toEqual([
      { member: "ENV", line: 2, resolved: true, sourceFile: "ENV.jcl" },
      { member: "MORE", line: 5, resolved: true, sourceFile: "MORE.jcl" },
    ]);
    const sourcesOf = (content: string) => /^sources: \[(.*)\]$/m.exec(content)![1]!.split(", ").map((s) => JSON.parse(s) as string).sort();
    expect(sourcesOf(generateJobPage(job, new Map()).content)).toEqual(["raw/ENV.jcl", "raw/J.jcl", "raw/MORE.jcl"]);

    const asts = Object.entries(files).map(([name, text]) => parseJcl(text, name));
    const { library } = buildLibrary(asts);
    const proc = library.procs.get("P")!;
    const { steps, filesRead } = interpretProc(proc, library);
    expect(steps[0]!.program).toBe("PAYROLL");
    expect(sourcesOf(generateProcPage(proc, steps, new Map(), [], filesRead).content)).toEqual(["raw/ENV.jcl", "raw/P.proc"]);
  });

  it("names in its sources every PROC a step was expanded through, not only the one the step is in", () => {
    const files = {
      "TOP.proc": lines("//TOP PROC", "//T EXEC OUTER", "//  PEND"),
      "OUTER.proc": lines("//OUTER PROC", "//O EXEC INNER,PG=PAYROLL", "//  PEND"),
      "INNER.proc": lines("//INNER PROC PG=X", "//S EXEC PGM=&PG", "//  PEND"),
      "J.jcl": lines("//J JOB", "//S1 EXEC OUTER"),
    };
    const sourcesOf = (content: string) => /^sources: \[(.*)\]$/m.exec(content)![1]!.split(", ").map((s) => JSON.parse(s) as string).sort();
    const job = jobsOf(files, "J.jcl").jobs[0]!;
    expect(job.steps.map((s) => s.program)).toEqual(["PAYROLL"]);
    expect(sourcesOf(generateJobPage(job, new Map()).content)).toEqual(["raw/INNER.proc", "raw/J.jcl", "raw/OUTER.proc"]);

    const { library } = buildLibrary(Object.entries(files).map(([name, text]) => parseJcl(text, name)));
    const top = library.procs.get("TOP")!;
    const { steps, filesRead } = interpretProc(top, library);
    expect(steps.map((s) => s.program)).toEqual(["PAYROLL"]);
    expect(sourcesOf(generateProcPage(top, steps, new Map(), [], filesRead).content)).toEqual(["raw/INNER.proc", "raw/OUTER.proc", "raw/TOP.proc"]);
  });

  it("tells a job, a cataloged PROC and an INCLUDE member apart", () => {
    expect(buildFileModel(parseJcl("//J JOB\n//S EXEC PGM=X", "J.jcl")).kind).toBe("job");
    const procModel = buildFileModel(parseJcl("//P PROC A=1\n//S EXEC PGM=X\n// PEND", "P.proc"));
    expect(procModel.kind).toBe("proc");
    expect(procModel.procs).toEqual([{ name: "P", line: 1, sourceFile: "P.proc", defaults: { A: "1" }, instream: false, steps: 1 }]);
    expect(buildFileModel(parseJcl("//X DD DUMMY", "X.jcl")).kind).toBe("include");
  });
});

describe("text that is not quite JCL", () => {
  it("never throws, and says what it skipped", () => {
    const samples = [
      "",
      "//* only a comment",
      "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. X.",
      "//J JOB\n// IF (RC = 0)\n//S EXEC\n//  DD\n// ELSE\n// ENDIF\n// ENDIF\n// PEND",
      "//J JOB\n//S1 EXEC PGM=A,\n//X DD DSN=(,\n//Y DD DSN='UNCLOSED",
      "//J JOB\n//S1 EXEC PGM=A\n//IN DD *\nno delimiter at all",
      "//J JOB\n//S EXEC PGM=*.S0.DD,PARM=(&A,&&B,'C''D')\n//D DD DSN=&&,DISP=(,,)",
    ];
    for (const text of samples) {
      const ast = parseJcl(text, "X.jcl");
      const model = buildFileModel(ast);
      expect(Array.isArray(model.diagnostics)).toBe(true);
    }
    const cobol = buildFileModel(parseJcl(samples[2]!, "X.jcl"));
    expect(cobol.kind).toBe("include");
    expect(cobol.diagnostics[0]!.message).toContain("are not JCL statements");
  });
});
