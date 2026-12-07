/**
 * JCL plugin: jobs, steps, PROCs and the datasets they use.
 *
 * code_parse on a `.jcl`, `.proc` or `.prc` file parses it on its own; the
 * knowledge graph then interprets every parsed job with every parsed PROC and
 * INCLUDE member, and with the COBOL graph (graphInputs) to link steps to the
 * programs they run and DD statements to the programs' files.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { latestVersions } from "../raw-version.js";
import type { CodeAnalysisPlugin, CodeDiagnostic, CodeRelation, NormalizedCodeModel } from "../code-analysis.js";
import { KnowledgeGraphBuilder, serializeGraph, type SerializedGraph } from "../code-graph.js";
import { cobolPrograms, ddEntries, populateGraphFromJcl, stepNodeId, stepPrograms } from "./graph.js";
import { buildFileModel, buildLibrary, interpretJobs, interpretProc, memberName, type JclLibrary } from "./model.js";
import { parseJcl } from "./parser.js";
import type { JclAst, JclDiagnostic, JclFileModel, JclJob, JclProc } from "./types.js";
import { diagnosticsForJob, generateBatchFlowPage, generateJobPage, generateProcPage } from "./wiki-gen.js";

type Page = { path: string; content: string };

function loadJclModels(parsedDir: string): JclFileModel[] {
  if (!existsSync(parsedDir)) return [];
  const paths: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".model.json")) paths.push(full);
    }
  };
  walk(parsedDir);
  const models: JclFileModel[] = [];
  for (const full of paths.sort((a, b) => a.localeCompare(b))) {
    try {
      const raw = JSON.parse(readFileSync(full, "utf-8")) as Partial<JclFileModel>;
      if (typeof raw.sourceFile === "string" && Array.isArray(raw.statements)) {
        models.push({
          sourceFile: raw.sourceFile,
          kind: raw.kind ?? "include",
          statements: raw.statements,
          jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
          procs: Array.isArray(raw.procs) ? raw.procs : [],
          diagnostics: Array.isArray(raw.diagnostics) ? raw.diagnostics : [],
          parserDiagnostics: Array.isArray(raw.parserDiagnostics) ? raw.parserDiagnostics : [],
        });
      }
    } catch {
      // A model that cannot be read is skipped; parsing the file again rewrites it.
    }
  }
  // A job or member added again as a new version: only the latest one counts.
  return latestVersions(models);
}

function jclToNormalized(model: JclFileModel): NormalizedCodeModel {
  const normalized: NormalizedCodeModel = { units: [], procedures: [], symbols: [], relations: [], diagnostics: [] };
  for (const job of model.jobs) {
    normalized.units.push({ name: job.name, kind: "job", language: "JCL", sourceFile: model.sourceFile, loc: { line: job.line, column: 1 } });
  }
  for (const proc of model.procs) {
    normalized.units.push({ name: proc.name, kind: "proc", language: "JCL", sourceFile: model.sourceFile, loc: { line: proc.line, column: 1 } });
  }
  if (normalized.units.length === 0) {
    normalized.units.push({ name: memberName(model.sourceFile), kind: "include", language: "JCL", sourceFile: model.sourceFile });
  }

  for (const job of model.jobs) {
    for (const include of job.includes) {
      normalized.relations.push({ type: "include", from: job.name, to: include.member, loc: { line: include.line, column: 1 } });
    }
    for (const step of job.steps) {
      const stepName = `${job.name}.${step.path.join(".")}`;
      const loc = { line: step.line, column: 1 };
      normalized.procedures.push({ name: stepName, kind: "step", parentUnit: job.name, loc });
      for (const run of stepPrograms(step)) {
        const relation: CodeRelation = { type: "executes", from: stepName, to: run.program, loc };
        if (run.via) relation.metadata = { via: run.via };
        normalized.relations.push(relation);
      }
      if (step.unresolvedProc) {
        normalized.relations.push({ type: "calls-proc", from: stepName, to: step.unresolvedProc, loc, metadata: { resolved: false } });
      } else if (step.procs?.length) {
        normalized.relations.push({ type: "calls-proc", from: stepName, to: step.procs[step.procs.length - 1]!, loc, metadata: { resolved: true } });
      }
      for (const dd of step.dds) {
        const ddLoc = { line: dd.line, column: 1 };
        normalized.symbols.push({ name: `${stepName}.${dd.name}`, kind: "dd", dataType: dd.dataset?.dsn ?? (dd.sysout !== undefined ? "SYSOUT" : dd.instream ? "in-stream" : dd.dummy ? "DUMMY" : undefined), loc: ddLoc });
        for (const entry of ddEntries(dd)) {
          if (!entry.dataset) continue;
          normalized.relations.push({
            type: "dataset",
            from: stepName,
            to: entry.dataset.dsn,
            loc: { line: entry.line, column: 1 },
            metadata: { dd: dd.name, use: entry.use, ...(entry.disp ? { disp: entry.disp } : {}) },
          });
        }
      }
    }
  }
  normalized.diagnostics = model.diagnostics.map((d): CodeDiagnostic => {
    const out: CodeDiagnostic = { severity: d.severity, message: d.message };
    if (d.line !== undefined) out.loc = { line: d.line, column: 1 };
    return out;
  });
  return normalized;
}

/** The cataloged PROCs of a library, each once. */
function catalogedProcs(library: JclLibrary): JclProc[] {
  const seen = new Set<JclProc>();
  const out: JclProc[] = [];
  for (const proc of library.procs.values()) {
    if (seen.has(proc)) continue;
    seen.add(proc);
    out.push(proc);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

interface Compiled {
  jobs: JclJob[];
  instreamProcs: Map<string, JclProc[]>;
  library: JclLibrary;
  diagnostics: JclDiagnostic[];
}

function compile(models: JclFileModel[]): Compiled {
  const { library, diagnostics } = buildLibrary(models);
  // What the parser found in each file; what interpretation finds is found again below, with every file at hand.
  for (const model of models) {
    for (const d of model.parserDiagnostics) diagnostics.push(d.sourceFile ? d : { ...d, sourceFile: model.sourceFile });
  }
  const jobs: JclJob[] = [];
  const instreamProcs = new Map<string, JclProc[]>();
  for (const model of models) {
    if (model.kind !== "job") continue;
    const fileDiagnostics: JclDiagnostic[] = [];
    const result = interpretJobs(model.sourceFile, model.statements, library, fileDiagnostics);
    for (const d of fileDiagnostics) diagnostics.push(d.sourceFile ? d : { ...d, sourceFile: model.sourceFile });
    jobs.push(...result.jobs);
    for (const job of result.jobs) instreamProcs.set(job.name, result.instreamProcs);
  }
  return { jobs, instreamProcs, library, diagnostics };
}

export const jclPlugin: CodeAnalysisPlugin = {
  id: "jcl",
  languages: ["JCL"],
  extensions: [".jcl", ".proc", ".prc"],
  // A job PAY.jcl and a PROC PAY.proc are two files: their artifacts keep the extension.
  artifactStem: (filePath: string) => filePath,
  graphInputs: ["cobol"],

  parse(source: string, filename: string): unknown {
    return parseJcl(source, filename);
  },

  normalize(ast: unknown): NormalizedCodeModel {
    return jclToNormalized(buildFileModel(ast as JclAst));
  },

  generateWikiPages(_model: NormalizedCodeModel, _sourceFile: string, ast?: unknown): Page[] {
    // The file on its own: PROCs and INCLUDEs in other files are expanded when the graph is built.
    const jclAst = ast as JclAst;
    const model = buildFileModel(jclAst);
    const { library } = buildLibrary([{ sourceFile: jclAst.sourceFile, statements: jclAst.statements }]);
    const programs = cobolPrograms(null);
    const pages: Page[] = [];
    if (model.kind === "job") {
      const { instreamProcs } = interpretJobs(jclAst.sourceFile, jclAst.statements, library, []);
      for (const job of model.jobs) {
        const ids = job.steps.map((step) => stepNodeId(job, step));
        pages.push(generateJobPage(job, programs, diagnosticsForJob(job, model.jobs, model.diagnostics, ids), instreamProcs));
      }
    } else if (model.kind === "proc") {
      for (const proc of catalogedProcs(library)) {
        const { steps, filesRead } = interpretProc(proc, library);
        pages.push(generateProcPage(proc, steps, programs, [], filesRead));
      }
    }
    return pages;
  },

  extractLanguageModel(ast: unknown): unknown {
    return buildFileModel(ast as JclAst);
  },

  buildKnowledgeGraph(parsedDir: string, inputs?: { graphs: Record<string, unknown> }): {
    serialized: SerializedGraph;
    wikiPages: Page[];
  } | null {
    const models = loadJclModels(parsedDir);
    if (models.length === 0) return null;
    const cobol = (inputs?.graphs?.cobol as SerializedGraph | undefined) ?? null;
    const programs = cobolPrograms(cobol);
    const { jobs, instreamProcs, library, diagnostics } = compile(models);

    const builder = new KnowledgeGraphBuilder();
    populateGraphFromJcl(builder, jobs, { cobol, diagnostics });
    const serialized = serializeGraph(builder.build());

    const pages: Page[] = [];
    const seenJobs = new Set<string>();
    for (const job of [...jobs].sort((a, b) => a.sourceFile.localeCompare(b.sourceFile) || a.line - b.line)) {
      if (seenJobs.has(job.name)) continue;
      seenJobs.add(job.name);
      // The graph's diagnostics hold the interpreter's and what linking found (a program's file with no DD).
      const graphDiagnostics = serialized.diagnostics.map((d): JclDiagnostic => {
        const out: JclDiagnostic = { severity: d.severity, message: d.message };
        if (d.sourceFile) out.sourceFile = d.sourceFile;
        if (d.line !== undefined) out.line = d.line;
        return out;
      });
      const ids = job.steps.map((step) => stepNodeId(job, step));
      pages.push(generateJobPage(job, programs, diagnosticsForJob(job, jobs, graphDiagnostics, ids), instreamProcs.get(job.name) ?? []));
    }
    const procs = catalogedProcs(library);
    for (const proc of procs) {
      const usedBy: Array<{ job: string; step: string; sources: string[] }> = [];
      for (const job of jobs) {
        // The names this job calls the PROC by: its member name, or its PROC statement's.
        const names = new Set(job.procsUsed.filter((u) => u.kind === "cataloged" && u.sourceFile === proc.sourceFile).map((u) => u.name));
        if (names.size === 0) continue;
        for (const step of job.steps) {
          const at = step.procs?.findIndex((n) => names.has(n)) ?? -1;
          if (at < 0) continue;
          const caller = step.path.slice(0, at + 1).join(".");
          // Where the calling EXEC can be: the job's file, an INCLUDE member, an outer PROC.
          const sources = [job.sourceFile, ...[...job.includes, ...job.procsUsed].flatMap((u) => (u.sourceFile ? [u.sourceFile] : []))];
          if (!usedBy.some((u) => u.job === job.name && u.step === caller)) usedBy.push({ job: job.name, step: caller, sources });
        }
      }
      const { steps, filesRead } = interpretProc(proc, library);
      pages.push(generateProcPage(proc, steps, programs, usedBy, filesRead));
    }
    pages.push(generateBatchFlowPage(jobs.filter((j, k) => jobs.findIndex((o) => o.name === j.name) === k), procs, programs, serialized.diagnostics.length));
    return { serialized, wikiPages: pages };
  },
};
