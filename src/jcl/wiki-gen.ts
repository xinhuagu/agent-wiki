/**
 * JCL wiki pages: one per job, one per cataloged PROC, and the batch flow.
 *
 * Every page is generated from parsed files only, so the same files give the
 * same pages. Programs link to their COBOL page when the COBOL graph has it.
 */

import { posix } from "node:path";
import type { CobolProgramInfo } from "./graph.js";
import { NON_DATA_DDS, SYSTEM_PROGRAMS, ddEntries, jobPagePath, procPagePath, stepPrograms } from "./graph.js";
import { memberName } from "./model.js";
import type { JclDD, JclDiagnostic, JclJob, JclProc, JclStep } from "./types.js";

type Page = { path: string; content: string };

export const BATCH_FLOW_PAGE = "jcl/batch-flow.md";

/** The most edges the batch-flow diagram draws; past that the tables carry it. */
const MAX_DIAGRAM_EDGES = 80;

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function quote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** A path as a link destination: the characters that would start a fragment or a query,
 *  end the destination, or read as an escape are percent-encoded. A JCL name may hold #. */
function linkTarget(path: string): string {
  return path.replace(/[%#?()<>[\]\\ ]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

function link(from: string, to: string, label: string): string {
  return `[${label}](${linkTarget(posix.relative(posix.dirname(from), to))})`;
}

function frontmatter(title: string, type: string, tags: string[], sources: string[]): string[] {
  const unique = [...new Set(sources)].sort();
  return [
    "---",
    `title: ${quote(title)}`,
    `type: ${type}`,
    `tags: [${tags.join(", ")}]`,
    `sources: [${unique.map((s) => quote(`raw/${s}`)).join(", ")}]`,
    "---",
    "",
  ];
}

function programCell(page: string, program: string, programs: Map<string, CobolProgramInfo>): string {
  const info = programs.get(program);
  if (info?.resolved && info.wikiPage) return link(page, info.wikiPage, program);
  if (SYSTEM_PROGRAMS.has(program)) return `${program} (system)`;
  return program;
}

function datasetLabel(dd: JclDD): string {
  const ds = dd.dataset;
  if (!ds) return "";
  let name = ds.member ? `${ds.dsn}(${ds.member})` : ds.dsn;
  if (ds.generation) name += `(${ds.generation})`;
  return name;
}

function ddWhat(dd: JclDD): string {
  if (dd.dummy) return "DUMMY";
  if (dd.sysout !== undefined) return `SYSOUT=${dd.sysout}`;
  if (dd.instream) return `in-stream data (${dd.instream.total} line${dd.instream.total === 1 ? "" : "s"})`;
  if (dd.dataset) {
    const name = `\`${datasetLabel(dd)}\``;
    const notes = [dd.dataset.temporary ? "temporary" : "", dd.dataset.path ? "UNIX file" : "", dd.referback ? `from ${dd.referback}` : ""].filter(Boolean);
    return notes.length ? `${name} (${notes.join(", ")})` : name;
  }
  if (dd.referback) return `${dd.referback} (not found)`;
  return "—";
}

function dispText(dd: JclDD): string {
  if (!dd.disp) return "—";
  if (dd.disp.defaulted) return `${dd.disp.status} (default)`;
  return [dd.disp.status, dd.disp.normal, dd.disp.abnormal].filter(Boolean).join(",");
}

function runsWhen(step: JclStep): string {
  const parts = [...(step.conditions ?? [])];
  if (step.params.COND) parts.push(`COND=${step.params.COND}`);
  return parts.length ? parts.join("; ") : "always";
}

/** Which way a DD moves data. How the step's program opens the file says it, where the COBOL
 *  graph has that: DISP says how the dataset is allocated and shared, not which way data goes.
 *  Without it, DISP or PATHOPTS; where they leave it open (OLD, ORDWR), both or neither. */
export function ddDirection(dd: JclDD, step: JclStep, programs: Map<string, CobolProgramInfo>): { writes: boolean; reads: boolean } {
  const modes = new Set(programsOpening(dd, step, programs).flatMap((p) => p.files.filter((f) => f.ddname === dd.name).flatMap((f) => f.openModes)));
  if (modes.size > 0) {
    return {
      writes: modes.has("OUTPUT") || modes.has("EXTEND") || modes.has("I-O"),
      reads: modes.has("INPUT") || modes.has("I-O"),
    };
  }
  switch (dd.use) {
    case "reads":
      return { writes: false, reads: true };
    case "creates":
    case "extends":
    case "writes":
      return { writes: true, reads: false };
    case "updates":
      return { writes: true, reads: true };
    default:
      return { writes: false, reads: false };
  }
}

/** The parsed programs a step runs that say how they open the file bound to this DD. */
function programsOpening(dd: JclDD, step: JclStep, programs: Map<string, CobolProgramInfo>): CobolProgramInfo[] {
  const out: CobolProgramInfo[] = [];
  for (const program of new Set(stepPrograms(step).map((r) => r.program))) {
    const info = programs.get(program);
    if (info?.files.some((f) => f.ddname === dd.name && f.openModes.length > 0)) out.push(info);
  }
  return out;
}

/** The COBOL sources behind a job page's notes on files a program opens that its step has no
 *  DD for. */
function missingDdSources(job: JclJob, programs: Map<string, CobolProgramInfo>): string[] {
  const files: string[] = [];
  for (const step of job.steps) {
    for (const { program } of stepPrograms(step)) {
      const info = programs.get(program);
      if (!info?.resolved || !info.sourceFile) continue;
      const missing = info.files.some((f) => f.ddname && f.openModes.length > 0 && !step.dds.some((d) => d.name === f.ddname));
      if (missing) files.push(info.sourceFile);
    }
  }
  return files;
}

/** Every file a page about these steps was built from: the steps' and DDs' files (a
 *  concatenated DD may come from another), and the other files read on the way: INCLUDE
 *  members that set only symbols, and PROCs that only call another PROC. */
function addStepSources(files: Set<string>, steps: JclStep[], filesRead: Iterable<string> = []): void {
  for (const step of steps) {
    files.add(step.sourceFile);
    for (const dd of step.dds) {
      files.add(dd.sourceFile);
      for (const c of dd.concatenated ?? []) files.add(c.sourceFile);
    }
  }
  for (const file of filesRead) files.add(file);
}

function stepSources(job: JclJob): string[] {
  const files = new Set<string>([job.sourceFile]);
  const read = [...job.includes, ...job.procsUsed].flatMap((u) => (u.sourceFile ? [u.sourceFile] : []));
  addStepSources(files, job.steps, read);
  return [...files];
}

const NODE_ID_RE = /\b(?:program|copybook|dataset|job|step):[^\s"'`\],)]+/g;

/**
 * The diagnostics that concern a job: those at its lines of its file, and those
 * that name the job or one of its steps (a program's file with no DD, a PROC or
 * program that was not parsed).
 */
export function diagnosticsForJob(
  job: JclJob,
  jobs: JclJob[],
  diagnostics: JclDiagnostic[],
  stepIds: string[],
): JclDiagnostic[] {
  const next = jobs
    .filter((j) => j.sourceFile === job.sourceFile && j.line > job.line)
    .reduce((min, j) => Math.min(min, j.line), Number.POSITIVE_INFINITY);
  const ids = new Set([`job:${job.name}`, ...stepIds]);
  const seen = new Set<string>();
  return diagnostics.filter((d) => {
    const key = `${d.severity}|${d.message}|${d.sourceFile ?? ""}|${d.line ?? ""}`;
    if (seen.has(key)) return false;
    // IEFBR14, SORT and the like have no source; saying so on every job is noise.
    if (/ is a system program; /.test(d.message)) return false;
    const file = d.sourceFile ?? job.sourceFile;
    const atJob = file === job.sourceFile && d.line !== undefined && d.line >= job.line && d.line < next;
    const named = (d.message.match(NODE_ID_RE) ?? []).some((id) => ids.has(id.replace(/\.$/, "")));
    if (!atJob && !named) return false;
    seen.add(key);
    return true;
  });
}

/** The page of a cataloged PROC a job calls: named after its PROC statement, which may
 *  differ from the member name the job calls it by. */
/** A cataloged PROC's page is named after its member: that is what EXEC finds it by, and two
 *  members may hold PROC statements of the same name. */
function catalogedProcPage(sourceFile: string): string {
  return procPagePath(memberName(sourceFile));
}

function usedProcPage(used: JclJob["procsUsed"][number]): string {
  return used.sourceFile ? catalogedProcPage(used.sourceFile) : procPagePath(used.name);
}

// ---------------------------------------------------------------------------
// Job page
// ---------------------------------------------------------------------------

export function generateJobPage(
  job: JclJob,
  programs: Map<string, CobolProgramInfo>,
  diagnostics: JclDiagnostic[] = [],
  inStreamProcs: JclProc[] = [],
): Page {
  const path = jobPagePath(job.name);
  const lines = frontmatter(`Job ${job.name}`, "code", ["jcl", "job"], [...stepSources(job), ...missingDdSources(job, programs)]);

  lines.push(`# Job ${job.name}`);
  lines.push("");
  const facts = [`Defined in \`${job.sourceFile}\` at line ${job.line}.`];
  const params = Object.entries(job.params).filter(([k]) => k !== "JOBLIB" && k !== "JOBCAT");
  if (params.length) facts.push(params.map(([k, v]) => `${k}=${v}`).join(", ") + ".");
  if (job.params.JOBLIB) facts.push(`Programs are loaded from \`${job.params.JOBLIB}\` (JOBLIB).`);
  facts.push(`${job.steps.length} step${job.steps.length === 1 ? "" : "s"}.`);
  lines.push(facts.join(" "));
  lines.push("");
  lines.push(`Part of the ${link(path, BATCH_FLOW_PAGE, "batch flow")}. For what a change reaches, call \`code_query\` with \`query_type: impact\` and a program, copybook or dataset of this job: the answer runs through the steps up to the jobs.`);
  lines.push("");

  lines.push("## Steps");
  lines.push("");
  if (job.steps.length === 0) {
    lines.push("No steps.");
  } else {
    lines.push("| # | Step | Program | PROC | Runs when | Line |");
    lines.push("|---|------|---------|------|-----------|------|");
    job.steps.forEach((step, k) => {
      const runs = stepPrograms(step);
      const program = runs.length
        ? runs.map((r) => (r.via ? `${programCell(path, r.program, programs)} (${r.via})` : programCell(path, r.program, programs))).join(", ")
        : step.unresolvedProc
          ? "—"
          : step.programReferback
            ? `from ${step.programReferback}`
            : "—";
      const proc = step.unresolvedProc
        ? `${step.unresolvedProc} (not parsed)`
        : step.procs?.length
          ? step.procs.map((p) => {
              const used = job.procsUsed.find((u) => u.name === p);
              return used?.kind === "cataloged" ? link(path, usedProcPage(used), p) : p;
            }).join(" → ")
          : "—";
      const where = step.sourceFile === job.sourceFile ? String(step.line) : `${step.sourceFile}:${step.line}`;
      lines.push(`| ${k + 1} | ${cell(step.path.join("."))} | ${cell(program)} | ${cell(proc)} | ${cell(runsWhen(step))} | ${cell(where)} |`);
    });
  }
  lines.push("");

  // Datasets: what the job reads and writes
  const datasetRows: string[] = [];
  for (const step of job.steps) {
    for (const dd of step.dds) {
      if (NON_DATA_DDS.has(dd.name)) continue;
      for (const entry of ddEntries(dd)) {
        if (!entry.dataset) continue;
        datasetRows.push(`| \`${cell(datasetLabel(entry))}\`${entry.dataset.temporary ? " (temporary)" : ""} | ${cell(step.path.join("."))} | ${cell(dd.name)} | ${cell(dispText(entry))} | ${entry.use ?? "—"} |`);
      }
    }
  }
  lines.push("## Datasets");
  lines.push("");
  if (datasetRows.length === 0) {
    lines.push("No datasets.");
  } else {
    lines.push("| Dataset | Step | DD | DISP | Use |");
    lines.push("|---------|------|----|------|-----|");
    lines.push(...datasetRows);
  }
  lines.push("");

  lines.push("## Step details");
  lines.push("");
  job.steps.forEach((step, k) => {
    const runs = stepPrograms(step);
    const title = runs.length ? runs.map((r) => r.program).join(", ") : step.unresolvedProc ? `PROC ${step.unresolvedProc}` : "no program";
    lines.push(`### ${k + 1}. ${step.path.join(".")}: ${title}`);
    lines.push("");
    const notes: string[] = [];
    if (step.procs?.length) notes.push(`From PROC ${step.procs.join(" → ")}, \`${step.sourceFile}\` line ${step.line}.`);
    if (step.unresolvedProc) notes.push(`Calls PROC ${step.unresolvedProc}, which was not parsed: parse it to see its steps.`);
    const stepParams = Object.entries(step.params);
    if (stepParams.length) notes.push(stepParams.map(([key, value]) => `${key}=${value}`).join(", "));
    if (step.conditions?.length) notes.push(`Runs only ${step.conditions.join(", inside ")}.`);
    if (step.unresolvedSymbols?.length) notes.push(`Symbols with no value: ${step.unresolvedSymbols.map((s) => `&${s}`).join(", ")}.`);
    for (const note of notes) lines.push(`- ${note.replace(/\n/g, " ")}`);
    if (notes.length) lines.push("");
    if (step.dds.length === 0) {
      lines.push("No DD statements.");
      lines.push("");
      return;
    }
    lines.push("| DD | What | DISP | Use | Line |");
    lines.push("|----|------|------|-----|------|");
    for (const dd of step.dds) {
      const where = dd.sourceFile === job.sourceFile ? String(dd.line) : `${dd.sourceFile}:${dd.line}`;
      const change = dd.overridden === "override" ? " (overridden by the job)" : dd.overridden === "added" ? " (added by the job)" : "";
      lines.push(`| ${cell(dd.name)}${change} | ${cell(ddWhat(dd))} | ${cell(dispText(dd))} | ${dd.use ?? "—"} | ${cell(where)} |`);
      const read = ddEntries(dd);
      for (const c of dd.concatenated ?? []) {
        const use = read.includes(c) ? c.use ?? "—" : c.dummy ? "—" : "not read, after DUMMY";
        lines.push(`| ↳ | ${cell(ddWhat(c))} | ${cell(dispText(c))} | ${use} | ${cell(c.sourceFile === job.sourceFile ? String(c.line) : `${c.sourceFile}:${c.line}`)} |`);
      }
    }
    lines.push("");
    for (const dd of step.dds) {
      if (!dd.instream || dd.instream.lines.length === 0) continue;
      const shown = dd.instream.lines.length;
      lines.push(`In-stream data for ${dd.name}${dd.instream.total > shown ? ` (first ${shown} of ${dd.instream.total} lines)` : ""}:`);
      lines.push("");
      lines.push("```");
      lines.push(...dd.instream.lines.map((l) => l.replace(/```/g, "'''")));
      lines.push("```");
      lines.push("");
    }
  });

  if (job.procsUsed.length > 0 || inStreamProcs.length > 0) {
    lines.push("## PROCs");
    lines.push("");
    for (const used of job.procsUsed) {
      if (used.kind === "cataloged") lines.push(`- ${link(path, usedProcPage(used), used.name)}: cataloged, \`${used.sourceFile}\`${used.procName ? `, PROC statement ${used.procName}` : ""}`);
      else if (used.kind === "in-stream") lines.push(`- ${used.name}: in-stream, defined in this job`);
      else lines.push(`- ${used.name}: not parsed; parse the file that defines it to expand the steps that call it`);
    }
    for (const proc of inStreamProcs) {
      if (job.procsUsed.some((u) => u.name === proc.name)) continue;
      lines.push(`- ${proc.name}: in-stream, defined at line ${proc.line} and not called`);
    }
    lines.push("");
  }

  if (job.includes.length > 0) {
    lines.push("## INCLUDE members");
    lines.push("");
    for (const inc of job.includes) {
      lines.push(`- ${inc.member} (line ${inc.line})${inc.resolved ? "" : ": not parsed, so its statements are missing above"}`);
    }
    lines.push("");
  }

  if (job.jcllib?.length) {
    lines.push(`PROC libraries (JCLLIB): ${job.jcllib.map((l) => `\`${l}\``).join(", ")}.`);
    lines.push("");
  }

  if (diagnostics.length > 0) {
    lines.push("## Diagnostics");
    lines.push("");
    for (const d of diagnostics) {
      const where = d.sourceFile && d.sourceFile !== job.sourceFile ? ` (${d.sourceFile}${d.line ? `:${d.line}` : ""})` : d.line ? ` (line ${d.line})` : "";
      lines.push(`- ${d.severity}: ${d.message.replace(/\n/g, " ")}${where}`);
    }
    lines.push("");
  }

  return { path, content: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// PROC page
// ---------------------------------------------------------------------------

export function generateProcPage(
  proc: JclProc,
  steps: JclStep[],
  programs: Map<string, CobolProgramInfo>,
  usedBy: Array<{ job: string; step: string; sources?: string[] }>,
  filesRead: string[] = [],
): Page {
  const member = memberName(proc.sourceFile);
  const path = catalogedProcPage(proc.sourceFile);
  const sources = new Set<string>([proc.sourceFile]);
  addStepSources(sources, steps, filesRead);
  // "Used by" comes from the callers' files: a change there is a change to this page.
  for (const use of usedBy) for (const file of use.sources ?? []) sources.add(file);
  const lines = frontmatter(`PROC ${member}`, "code", ["jcl", "proc"], [...sources]);

  lines.push(`# PROC ${member}`);
  lines.push("");
  const named = proc.name !== member ? `; its PROC statement names it ${proc.name}` : "";
  lines.push(`Cataloged procedure in \`${proc.sourceFile}\` (line ${proc.line}), ${steps.length} step${steps.length === 1 ? "" : "s"}${named}. Part of the ${link(path, BATCH_FLOW_PAGE, "batch flow")}.`);
  lines.push("");

  const defaults = Object.entries(proc.defaults);
  lines.push("## Symbolic parameters");
  lines.push("");
  if (defaults.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Parameter | Default |");
    lines.push("|-----------|---------|");
    for (const [key, value] of defaults) lines.push(`| &${key} | ${value === "" ? "(none)" : `\`${cell(value)}\``} |`);
  }
  lines.push("");

  lines.push("## Steps");
  lines.push("");
  lines.push("Datasets below use the default values; a calling job can change them.");
  lines.push("");
  if (steps.length === 0) {
    lines.push("No steps.");
    lines.push("");
  }
  for (const step of steps) {
    const runs = stepPrograms(step);
    const program = runs.length ? runs.map((r) => programCell(path, r.program, programs)).join(", ") : step.unresolvedProc ? `PROC ${step.unresolvedProc} (not parsed)` : "no program";
    lines.push(`### ${step.path.join(".")}: ${program}`);
    lines.push("");
    if (step.dds.length === 0) {
      lines.push("No DD statements.");
      lines.push("");
      continue;
    }
    lines.push("| DD | What | DISP | Use |");
    lines.push("|----|------|------|-----|");
    for (const dd of step.dds) {
      lines.push(`| ${cell(dd.name)} | ${cell(ddWhat(dd))} | ${cell(dispText(dd))} | ${dd.use ?? "—"} |`);
      for (const c of dd.concatenated ?? []) lines.push(`| ↳ | ${cell(ddWhat(c))} | ${cell(dispText(c))} | ${c.use ?? "—"} |`);
    }
    lines.push("");
  }

  lines.push("## Used by");
  lines.push("");
  if (usedBy.length === 0) {
    lines.push("No parsed job calls this PROC.");
  } else {
    for (const use of usedBy) lines.push(`- ${link(path, jobPagePath(use.job), use.job)}, step ${use.step}`);
  }
  lines.push("");

  return { path, content: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Batch flow
// ---------------------------------------------------------------------------

interface Handoff {
  dataset: string;
  writers: string[];
  readers: string[];
  /** Steps whose use cannot be told from DISP (OLD with no parsed program, DISP left out) */
  others: string[];
}

export function generateBatchFlowPage(
  jobs: JclJob[],
  procs: JclProc[],
  programs: Map<string, CobolProgramInfo>,
  diagnosticCount: number,
): Page {
  const path = BATCH_FLOW_PAGE;
  const sources = new Set<string>();
  for (const job of jobs) stepSources(job).forEach((s) => sources.add(s));
  for (const proc of procs) sources.add(proc.sourceFile);
  // The frontmatter goes on last: the COBOL programs whose OPEN modes set a direction are
  // sources too, and they are known once the datasets are read.
  const lines: string[] = [];

  lines.push("# Batch Flow");
  lines.push("");
  lines.push(`${jobs.length} job${jobs.length === 1 ? "" : "s"} and ${procs.length} cataloged PROC${procs.length === 1 ? "" : "s"} parsed. ${diagnosticCount} diagnostic${diagnosticCount === 1 ? "" : "s"} in \`raw/parsed/jcl/knowledge-graph.json\`.`);
  lines.push("");

  lines.push("## Jobs");
  lines.push("");
  if (jobs.length === 0) {
    lines.push("No jobs parsed yet.");
  } else {
    lines.push("| Job | Source | Steps | Programs | PROCs |");
    lines.push("|-----|--------|-------|----------|-------|");
    for (const job of jobs) {
      const programNames = [...new Set(job.steps.flatMap((s) => stepPrograms(s).map((r) => r.program)))];
      const programsCell = programNames.map((p) => programCell(path, p, programs)).join(", ") || "—";
      const procsCell = job.procsUsed.map((p) => (p.kind === "cataloged" ? link(path, usedProcPage(p), p.name) : p.kind === "unresolved" ? `${p.name} (not parsed)` : p.name)).join(", ") || "—";
      lines.push(`| ${link(path, jobPagePath(job.name), job.name)} | \`${cell(job.sourceFile)}\` | ${job.steps.length} | ${cell(programsCell)} | ${cell(procsCell)} |`);
    }
  }
  lines.push("");

  // Datasets shared between jobs
  const byDataset = new Map<string, Handoff>();
  for (const job of jobs) {
    for (const step of job.steps) {
      for (const dd of step.dds) {
        if (NON_DATA_DDS.has(dd.name)) continue;
        for (const entry of ddEntries(dd)) {
          if (!entry.dataset || entry.dataset.temporary) continue;
          const name = entry.dataset.member ? `${entry.dataset.dsn}(${entry.dataset.member})` : entry.dataset.dsn;
          const h = byDataset.get(name) ?? { dataset: name, writers: [], readers: [], others: [] };
          const direction = ddDirection(entry, step, programs);
          for (const p of programsOpening(entry, step, programs)) if (p.sourceFile) sources.add(p.sourceFile);
          const at = `${job.name}.${step.path.join(".")}`;
          if (direction.writes && !h.writers.includes(at)) h.writers.push(at);
          if (direction.reads && !h.readers.includes(at)) h.readers.push(at);
          if (!direction.writes && !direction.reads && !h.others.includes(at)) h.others.push(at);
          byDataset.set(name, h);
        }
      }
    }
  }
  const jobOf = (at: string): string => at.slice(0, at.indexOf("."));
  const handoffs = [...byDataset.values()]
    .filter((h) => h.writers.length > 0 && h.readers.some((r) => h.writers.some((w) => jobOf(w) !== jobOf(r))))
    .sort((a, b) => a.dataset.localeCompare(b.dataset));

  lines.push("## Datasets passed between jobs");
  lines.push("");
  lines.push("A dataset one job writes and another job reads, as the program opens the file; where no parsed COBOL program says, as DISP allocates it (NEW or MOD writes, SHR reads) or, for a UNIX file, as PATHOPTS opens it. The order the jobs run in is set by the scheduler, not by the JCL.");
  lines.push("");
  if (handoffs.length === 0) {
    lines.push("None found.");
    lines.push("");
  } else {
    const edges = new Map<string, Set<string>>();
    for (const h of handoffs) {
      for (const w of h.writers) {
        for (const r of h.readers) {
          if (jobOf(w) === jobOf(r)) continue;
          const key = `${jobOf(w)}\u0000${jobOf(r)}`;
          const set = edges.get(key) ?? new Set<string>();
          set.add(h.dataset);
          edges.set(key, set);
        }
      }
    }
    if (edges.size <= MAX_DIAGRAM_EDGES) {
      const ids = new Map<string, string>();
      const nodeId = (job: string): string => {
        if (!ids.has(job)) ids.set(job, `J${ids.size + 1}`);
        return ids.get(job)!;
      };
      lines.push("```mermaid");
      lines.push("flowchart LR");
      const sortedEdges = [...edges.entries()].sort(([a], [b]) => a.localeCompare(b));
      for (const [key] of sortedEdges) {
        const [from, to] = key.split("\u0000") as [string, string];
        nodeId(from);
        nodeId(to);
      }
      for (const [job, id] of ids) lines.push(`  ${id}["${job}"]`);
      for (const [key, datasets] of sortedEdges) {
        const [from, to] = key.split("\u0000") as [string, string];
        const label = [...datasets].sort();
        const text = label.length > 2 ? `${label.slice(0, 2).join(", ")} +${label.length - 2}` : label.join(", ");
        lines.push(`  ${ids.get(from)} -->|"${text.replace(/"/g, "'")}"| ${ids.get(to)}`);
      }
      lines.push("```");
      lines.push("");
    } else {
      lines.push(`${edges.size} job-to-job hand-offs: too many to draw; the table lists them.`);
      lines.push("");
    }
    lines.push("| Dataset | Written by | Read by |");
    lines.push("|---------|------------|---------|");
    for (const h of handoffs) {
      lines.push(`| \`${cell(h.dataset)}\` | ${cell(h.writers.join(", "))} | ${cell(h.readers.join(", "))} |`);
    }
    lines.push("");
  }

  lines.push("## Datasets");
  lines.push("");
  const all = [...byDataset.values()].sort((a, b) => a.dataset.localeCompare(b.dataset));
  if (all.length === 0) {
    lines.push("No datasets.");
  } else {
    lines.push("| Dataset | Written by | Read by | Other use |");
    lines.push("|---------|------------|---------|-----------|");
    for (const h of all) {
      const others = h.others.filter((at) => !h.writers.includes(at) && !h.readers.includes(at));
      lines.push(`| \`${cell(h.dataset)}\` | ${cell(h.writers.join(", ") || "—")} | ${cell(h.readers.join(", ") || "—")} | ${cell(others.join(", ") || "—")} |`);
    }
  }
  lines.push("");

  const head = frontmatter("Batch Flow", "synthesis", ["jcl", "batch-flow", "knowledge-graph"], [...sources]);
  return { path, content: [...head, ...lines].join("\n") };
}
