/**
 * JCL → knowledge graph.
 *
 * Job →EXECUTES→ Step →EXECUTES→ Program, and Step →READS_WRITES→ Dataset.
 * With the COBOL graph as input, a step's DD statement is linked to the file
 * of the program it runs (`SELECT f ASSIGN TO dd`): Program →READS_WRITES→
 * Dataset, so a dataset's impact reaches the programs that read or write it.
 */

import { canonicalNodeId, type GraphDiagnostic, type GraphNode, type KnowledgeGraphBuilder, type SerializedGraph } from "../code-graph.js";
import type { ProgramFile } from "../cobol/graph.js";
import type { JclDD, JclDiagnostic, JclJob, JclStep } from "./types.js";

/** DD names that name libraries or dumps, not data the step works on. */
export const NON_DATA_DDS = new Set([
  "STEPLIB", "JOBLIB", "STEPCAT", "JOBCAT", "SYSUDUMP", "SYSABEND", "SYSMDUMP", "CEEDUMP",
]);

/** IBM programs a step runs that are not part of the application. */
export const SYSTEM_PROGRAMS = new Set([
  "IEFBR14", "IEBGENER", "IEBCOPY", "IEBUPDTE", "IEBPTPCH", "IEBCOMPR", "IEHLIST", "IEHMOVE",
  "IDCAMS", "SORT", "DFSORT", "ICEMAN", "ICETOOL", "SYNCSORT", "IKJEFT01", "IKJEFT1A", "IKJEFT1B",
  "IRXJCL", "DFSRRC00", "DSNUTILB", "DSNTIAUL", "DSNTEP2", "DSNTEP4", "ADRDSSU", "IEWL", "HEWL",
  "IGYCRCTL", "IEV90", "ASMA90", "BPXBATCH", "FTP", "IKJEFT", "DFHCSDUP", "IEBEDIT", "IEHPROGM",
]);

/** The graph id of a dataset. Temporary datasets live only in their job, so the job is part of the id. */
export function datasetNodeId(dd: JclDD, job: string): string | null {
  const ds = dd.dataset;
  if (!ds) return null;
  const name = ds.member ? `${ds.dsn}(${ds.member})` : ds.dsn;
  return canonicalNodeId("Dataset", ds.temporary ? `${name}@${job}` : name);
}

export function stepNodeId(job: JclJob, step: JclStep): string {
  return canonicalNodeId("Step", `${job.name}.${step.path.join(".")}`);
}

export function jobPagePath(jobName: string): string {
  return `jcl/jobs/${jobName.toLowerCase()}.md`;
}

export function procPagePath(procName: string): string {
  return `jcl/procs/${procName.toLowerCase()}.md`;
}

/** What the step runs: PGM=, and the program a TSO or IMS step starts from its control statements. */
export function stepPrograms(step: JclStep): Array<{ program: string; via?: string }> {
  const out: Array<{ program: string; via?: string }> = [];
  if (step.program) out.push({ program: step.program });
  for (const run of step.runs ?? []) out.push({ program: run.program, via: run.via });
  return out;
}

function describeUse(dd: JclDD): string {
  const disp = dd.disp
    ? `DISP=${dd.disp.defaulted ? `${dd.disp.status} (not written)` : [dd.disp.status, dd.disp.normal, dd.disp.abnormal].filter(Boolean).join(",")}`
    : dd.dataset?.path ? "PATH" : "";
  return `${disp}${dd.use ? ` (${dd.use})` : ""}`;
}

/** The DD and the datasets concatenated to it that are read: none from the first DUMMY on, as
 *  the system treats every dataset concatenated after a DUMMY as dummy too. */
export function ddEntries(dd: JclDD): JclDD[] {
  const all = [dd, ...(dd.concatenated ?? [])];
  const dummy = all.findIndex((entry) => entry.dummy);
  return dummy < 0 ? all : all.slice(0, dummy);
}

function ddDatasets(dd: JclDD): Array<{ dd: JclDD; index: number }> {
  const out: Array<{ dd: JclDD; index: number }> = [];
  ddEntries(dd).forEach((entry, k) => {
    if (entry.dataset) out.push({ dd: entry, index: k });
  });
  return out;
}

export interface CobolProgramInfo {
  resolved: boolean;
  sourceFile?: string;
  wikiPage?: string;
  files: ProgramFile[];
}

/** Programs of the COBOL graph, by name: whether they were parsed, their page, their files. */
export function cobolPrograms(cobol: SerializedGraph | null | undefined): Map<string, CobolProgramInfo> {
  const map = new Map<string, CobolProgramInfo>();
  for (const node of cobol?.nodes ?? []) {
    if (node.kind !== "Program") continue;
    const name = node.id.slice(node.id.indexOf(":") + 1).toUpperCase();
    const meta = node.metadata ?? {};
    const info: CobolProgramInfo = {
      resolved: node.resolved === true,
      files: Array.isArray(meta.files) ? (meta.files as ProgramFile[]) : [],
    };
    if (node.sourceFile) info.sourceFile = node.sourceFile;
    if (typeof meta.wikiPage === "string") info.wikiPage = meta.wikiPage;
    map.set(name, info);
  }
  return map;
}

export function populateGraphFromJcl(
  builder: KnowledgeGraphBuilder,
  jobs: JclJob[],
  options: { cobol?: SerializedGraph | null; diagnostics?: JclDiagnostic[] } = {},
): void {
  const programs = cobolPrograms(options.cobol);
  const seenJobs = new Map<string, string>();

  for (const job of [...jobs].sort((a, b) => a.sourceFile.localeCompare(b.sourceFile) || a.line - b.line)) {
    const jobId = canonicalNodeId("Job", job.name);
    const earlier = seenJobs.get(job.name);
    if (earlier) {
      builder.addDiagnostic({
        severity: "warning",
        message: `Two parsed files define ${jobId} (${earlier} and ${job.sourceFile}); the graph keeps ${earlier}.`,
        sourceFile: job.sourceFile,
        line: job.line,
      });
      continue;
    }
    seenJobs.set(job.name, job.sourceFile);

    builder.addNode({
      id: jobId,
      kind: "Job",
      resolved: true,
      sourceFile: job.sourceFile,
      metadata: {
        line: job.line,
        steps: job.steps.length,
        ...(job.params.CLASS ? { class: job.params.CLASS } : {}),
        procs: job.procsUsed.map((p) => p.name),
        wikiPage: jobPagePath(job.name),
      },
    });

    job.steps.forEach((step, index) => {
      const stepId = stepNodeId(job, step);
      builder.addNode({
        id: stepId,
        kind: "Step",
        resolved: true,
        sourceFile: step.sourceFile,
        metadata: {
          job: job.name,
          step: step.path.join("."),
          order: index + 1,
          line: step.line,
          ...(step.program ? { program: step.program } : {}),
          ...(step.procs ? { procs: step.procs } : {}),
          ...(step.unresolvedProc ? { unresolvedProc: step.unresolvedProc } : {}),
          ...(step.conditions ? { conditions: step.conditions } : {}),
          ...(step.params.COND ? { cond: step.params.COND } : {}),
          wikiPage: jobPagePath(job.name),
        },
      });
      builder.addEdge({
        from: jobId,
        to: stepId,
        kind: "EXECUTES",
        confidence: "deterministic",
        evidence: {
          sourceFile: step.sourceFile,
          line: step.line,
          reason: step.procs
            ? `Step ${index + 1} of job ${job.name}: ${step.path.join(".")}, from PROC ${step.procs.join(" → ")}`
            : `Step ${index + 1} of job ${job.name}: EXEC at line ${step.line}`,
        },
        metadata: { order: index + 1 },
      });

      if (step.unresolvedProc) {
        builder.addDiagnostic({
          severity: "info",
          message: `${stepId} calls PROC ${step.unresolvedProc}, which was not parsed; its programs and datasets are missing from the graph.`,
          sourceFile: step.sourceFile,
          line: step.line,
        });
      }
      if (step.programReferback) {
        builder.addDiagnostic({
          severity: "info",
          message: `${stepId} runs a program from an earlier step's dataset (PGM=${step.programReferback}); which program it is cannot be read from the JCL.`,
          sourceFile: step.sourceFile,
          line: step.line,
        });
      }
      if (step.unresolvedSymbols?.length) {
        builder.addDiagnostic({
          severity: "warning",
          message: `${stepId} uses symbols that have no value: ${step.unresolvedSymbols.map((s) => `&${s}`).join(", ")}. Names built from them are kept as written.`,
          sourceFile: step.sourceFile,
          line: step.line,
        });
      }

      // Step → Program
      const runs = stepPrograms(step);
      for (const run of runs) {
        const programId = canonicalNodeId("Program", run.program);
        const cobol = programs.get(run.program);
        const node: GraphNode = {
          id: programId,
          kind: "Program",
          resolved: cobol?.resolved ?? false,
          metadata: {
            ...(cobol?.wikiPage ? { wikiPage: cobol.wikiPage } : {}),
            ...(SYSTEM_PROGRAMS.has(run.program) ? { systemProgram: true } : {}),
          },
        };
        if (cobol?.sourceFile) node.sourceFile = cobol.sourceFile;
        builder.addNode(node);
        builder.addEdge({
          from: stepId,
          to: programId,
          kind: "EXECUTES",
          confidence: "deterministic",
          evidence: {
            sourceFile: step.sourceFile,
            line: step.line,
            reason: run.via ? `${run.via} in step ${step.path.join(".")}` : `EXEC PGM=${run.program}`,
          },
          metadata: run.via ? { via: run.via } : undefined,
        });
      }

      // Step → Dataset
      for (const dd of step.dds) {
        if (NON_DATA_DDS.has(dd.name)) continue;
        for (const { dd: entry, index: concat } of ddDatasets(dd)) {
          const datasetId = datasetNodeId(entry, job.name)!;
          builder.addNode({
            id: datasetId,
            kind: "Dataset",
            resolved: true,
            metadata: {
              ...(entry.dataset!.temporary ? { temporary: true, job: job.name } : {}),
              ...(entry.dataset!.path ? { path: true } : {}),
            },
          });
          builder.addEdge({
            from: stepId,
            to: datasetId,
            kind: "READS_WRITES",
            confidence: "deterministic",
            evidence: {
              sourceFile: entry.sourceFile,
              line: entry.line,
              reason: `DD ${dd.name}${concat ? ` (concatenation ${concat + 1})` : ""} ${describeUse(entry)}`.trim(),
            },
            metadata: {
              dd: dd.name,
              ...(entry.use ? { use: entry.use } : {}),
              ...(entry.disp ? { disp: entry.disp } : {}),
              ...(entry.dataset!.generation ? { generation: entry.dataset!.generation } : {}),
              ...(entry.referback ? { referback: entry.referback } : {}),
              ...(entry.overridden ? { overridden: entry.overridden } : {}),
            },
          });
        }
      }

      // Program → Dataset, through the DD names the program's files are assigned to
      for (const run of runs) {
        const cobol = programs.get(run.program);
        if (!cobol?.resolved) continue;
        const programId = canonicalNodeId("Program", run.program);
        for (const file of cobol.files) {
          if (!file.ddname) continue;
          const dd = step.dds.find((d) => d.name === file.ddname);
          if (!dd) {
            if (file.openModes.length > 0) {
              builder.addDiagnostic({
                severity: "info",
                message: `${stepId} runs ${programId}, which opens ${file.file} (ASSIGN TO ${file.assign}), but the step has no DD ${file.ddname}.`,
                sourceFile: step.sourceFile,
                line: step.line,
              });
            }
            continue;
          }
          for (const { dd: entry } of ddDatasets(dd)) {
            builder.addEdge({
              from: programId,
              to: datasetNodeId(entry, job.name)!,
              kind: "READS_WRITES",
              confidence: "deterministic",
              evidence: {
                sourceFile: entry.sourceFile,
                line: entry.line,
                reason: `${run.program} assigns ${file.file} to DD ${file.ddname}; step ${job.name}.${step.path.join(".")} binds it to ${entry.dataset!.dsn}${file.openModes.length ? ` (OPEN ${file.openModes.join(", ")})` : ""}`,
              },
              metadata: {
                file: file.file,
                dd: file.ddname,
                job: job.name,
                step: step.path.join("."),
                ...(file.openModes.length ? { openModes: file.openModes } : {}),
                ...(entry.use ? { use: entry.use } : {}),
              },
            });
          }
        }
      }
    });
  }

  for (const d of options.diagnostics ?? []) {
    const diag: GraphDiagnostic = { severity: d.severity, message: d.message };
    if (d.sourceFile) diag.sourceFile = d.sourceFile;
    if (d.line !== undefined) diag.line = d.line;
    // A PROC that could not be expanded leaves the job short of steps, whatever file the PROC is in.
    if (d.job) diag.nodes = [canonicalNodeId("Job", d.job)];
    builder.addDiagnostic(diag);
  }
}
