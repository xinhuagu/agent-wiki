/**
 * JCL interpreter: statements → jobs, steps and DD statements.
 *
 * Runs a job's statements in order, as the converter does:
 *
 * - SET symbols, PROC defaults and EXEC assignments are substituted into
 *   operands (`&HLQ..DATA` → `PROD.DATA`); `&&NAME` stays a temporary dataset.
 * - EXEC PROC= is expanded from an in-stream PROC or a cataloged PROC (a
 *   parsed file of its own), nested up to 15 levels. The values: SET, then the
 *   PROC's defaults, then the EXEC statement's assignments, the later winning; a
 *   SET inside the PROC does not change what the PROC defaults or the EXEC assigns,
 *   and what else it sets holds after the PROC returns, for the rest of the job.
 * - DD statements after a PROC call override or add DD statements in the PROC's
 *   steps (`PSTEP.DDNAME`); an unqualified one goes to the step the last
 *   qualified one named, or to the first step.
 * - EXEC parameters with a step qualifier (`PARM.PSTEP=`) go to that step;
 *   PARM without one to the first step; other parameters without one to all.
 * - INCLUDE MEMBER= is replaced by the member's statements when the member is
 *   one of the parsed files.
 * - Backward references (`DSN=*.STEP.DD`) take the dataset of the DD they name.
 *
 * What cannot be done (a PROC or member that was not parsed, a symbol with no
 * value) is recorded on the step and as a diagnostic.
 */

import { basename } from "node:path";
import { withoutVersion } from "../raw-version.js";
import { parseOperands, runProgram, subparameters, tsoCommands, unquote, type ParsedOperands } from "./parser.js";
import type {
  DatasetUse,
  JclAst,
  JclDataset,
  JclDD,
  JclDiagnostic,
  JclDisp,
  JclFileModel,
  JclInstream,
  JclJob,
  JclProc,
  JclStatement,
  JclStep,
} from "./types.js";

/** EXEC keywords that are parameters of the step, not symbol assignments for a PROC. */
const EXEC_KEYWORDS = new Set([
  "PGM", "PROC", "PARM", "PARMDD", "COND", "REGION", "REGIONX", "TIME", "ACCT",
  "ADDRSPC", "DPRTY", "DYNAMNBR", "PERFORM", "RD", "MEMLIMIT", "CCSID",
  "TVSMSG", "TVSAMCOM", "RLSTMOUT",
]);

/** DD keywords the model has fields for; the rest go to `params`. */
const DD_MODELLED = new Set(["DSN", "DSNAME", "DISP", "SYSOUT", "PATH", "PATHDISP", "DLM"]);

/** Statements that carry nothing the model uses. */
const IGNORED_OPS = new Set([
  "OUTPUT", "CNTL", "ENDCNTL", "COMMAND", "EXPORT", "XMIT", "SCHEDULE",
  "JOBGROUP", "ENDGROUP", "GJOB", "JOBSET", "SJOB", "ENDSET", "AFTER", "BEFORE", "CONCURRENT",
]);

export const MAX_PROC_DEPTH = 15;
const MAX_INCLUDE_DEPTH = 15;

type Symbols = Record<string, string>;

export interface JclLibrary {
  /** Cataloged PROCs by name (the file's name, and the PROC statement's name when it differs) */
  procs: Map<string, JclProc>;
  /** INCLUDE members by name: the statements of a parsed file that is not a job */
  includes: Map<string, { sourceFile: string; statements: JclStatement[] }>;
}

export function emptyLibrary(): JclLibrary {
  return { procs: new Map(), includes: new Map() };
}

/** The file's name without folders, extension or version suffix, upper case: the member
 *  name. PAYPROC_v2.jcl is a new version of member PAYPROC. */
export function memberName(sourceFile: string): string {
  return basename(withoutVersion(sourceFile)).replace(/\.[^.]+$/, "").toUpperCase();
}

// ---------------------------------------------------------------------------
// Symbols
// ---------------------------------------------------------------------------

/**
 * Replace `&NAME` and `&NAME.` with the symbol's value. The period after a
 * symbol only ends its name, so `&HLQ..DATA` gives `PROD.DATA`. `&&NAME` is a
 * temporary dataset name, not a symbol. Symbols with no value stay as written
 * and are added to `unresolved`.
 */
export function substituteSymbols(text: string, symbols: Symbols, unresolved?: Set<string>): string {
  if (!text.includes("&")) return text;
  return text.replace(/&&[A-Z@#$][A-Z0-9@#$]*|&([A-Z@#$][A-Z0-9@#$]{0,7})(\.?)/gi, (match, name: string | undefined) => {
    if (name === undefined) return match; // &&TEMP
    const key = name.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(symbols, key)) return symbols[key]!;
    unresolved?.add(key);
    return match;
  });
}

function symbolAssignments(ops: ParsedOperands, symbols: Symbols, unresolved?: Set<string>): Symbols {
  const out: Symbols = {};
  for (const key of ops.order) {
    out[key] = unquote(substituteSymbols(ops.keywords[key]!, symbols, unresolved));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Drafts: DD and step statements while a job is being interpreted
// ---------------------------------------------------------------------------

interface DDDraft {
  name: string;
  line: number;
  sourceFile: string;
  ops: ParsedOperands;
  instream?: JclInstream;
  concatenated: DDDraft[];
  overridden?: "override" | "added";
}

interface StepDraft {
  path: string[];
  line: number;
  sourceFile: string;
  program?: string;
  programReferback?: string;
  procs: string[];
  unresolvedProc?: string;
  params: Record<string, string>;
  conditions: string[];
  dds: DDDraft[];
  unresolved: Set<string>;
}

interface ProcCall {
  procName: string;
  /** Steps whose path has this length belong to the called PROC itself (not to PROCs it calls) */
  pathLength: number;
  /** The called PROC's steps (nested ones included) */
  steps: StepDraft[];
  /** The step the last DD naming a step named */
  lastQualifier?: string;
  /** The DD the last override or addition changed; unnamed DDs after it are its concatenation */
  lastDD?: DDDraft;
  concatIndex: number;
}

interface Ctx {
  /** The file whose statements are being run (changes inside an INCLUDE or a PROC) */
  file: string;
  symbols: Symbols;
  /** Files read besides the one being run: INCLUDE members and the cataloged PROCs called,
   *  here and in the PROCs called (one set for the whole run) */
  filesRead: Set<string>;
  /** Symbols of the PROC being run that the calling EXEC assigns or the PROC statement
   *  defaults: a SET in the PROC does not change them (EXEC, then PROC, then SET) */
  fixedSymbols: ReadonlySet<string>;
  /** SET values that took effect here or in the PROCs called from here. A SET holds for the
   *  rest of the job, so the caller takes them when the PROC returns (unless it fixes them). */
  sets: Symbols;
  conditions: string[];
  instreamProcs: Map<string, JclProc>;
  steps: StepDraft[];
  current: StepDraft | null;
  procCall: ProcCall | null;
  pathPrefix: string[];
  procChain: string[];
  includeDepth: number;
  stepCount: number;
  job: JclJob | null;
  library: JclLibrary;
  diagnostics: JclDiagnostic[];
}

function diag(ctx: Ctx, severity: JclDiagnostic["severity"], message: string, line?: number): void {
  const d: JclDiagnostic = { severity, message };
  if (line !== undefined) d.line = line;
  if (ctx.job && ctx.file !== ctx.job.sourceFile) d.sourceFile = ctx.file;
  else if (!ctx.job) d.sourceFile = ctx.file;
  if (ctx.job?.name) d.job = ctx.job.name;
  ctx.diagnostics.push(d);
}

function normalizeDDOps(ops: ParsedOperands): ParsedOperands {
  if ("DSNAME" in ops.keywords) {
    if (!("DSN" in ops.keywords)) {
      ops.keywords.DSN = ops.keywords.DSNAME!;
      ops.order = ops.order.map((k) => (k === "DSNAME" ? "DSN" : k));
    } else {
      ops.order = ops.order.filter((k) => k !== "DSNAME");
    }
    delete ops.keywords.DSNAME;
  }
  return ops;
}

// ---------------------------------------------------------------------------
// Running statements
// ---------------------------------------------------------------------------

function runStatements(list: JclStatement[], ctx: Ctx): void {
  for (let k = 0; k < list.length; k++) {
    const st = list[k]!;
    switch (st.op) {
      case "NULL":
      case "JOB":
        return;

      case "PROC": {
        // In-stream PROC: its statements run only when a step calls it.
        let end = k + 1;
        while (end < list.length && list[end]!.op !== "PEND") end++;
        if (end >= list.length) {
          diag(ctx, "warning", `The PROC at line ${st.line} has no PEND; everything after it was read as part of the PROC.`, st.line);
        }
        if (!st.name) {
          diag(ctx, "warning", `The in-stream PROC at line ${st.line} has no name, so no step can call it.`, st.line);
        } else {
          ctx.instreamProcs.set(st.name, {
            name: st.name,
            line: st.line,
            sourceFile: ctx.file,
            defaults: symbolAssignments(parseOperands(st.operands), {}),
            instream: true,
            statements: list.slice(k + 1, end),
          });
        }
        k = end;
        break;
      }

      case "PEND":
        break;

      case "SET": {
        const ops = parseOperands(st.operands);
        // In a PROC, the value the calling EXEC gives, or else the PROC statement's default,
        // wins over the PROC's SET.
        for (const [key, value] of Object.entries(symbolAssignments(ops, ctx.symbols))) {
          if (ctx.fixedSymbols.has(key)) continue;
          ctx.symbols[key] = value;
          ctx.sets[key] = value;
        }
        break;
      }

      case "JCLLIB": {
        const order = parseOperands(st.operands).keywords.ORDER;
        if (order !== undefined && ctx.job) {
          ctx.job.jcllib = subparameters(substituteSymbols(order, ctx.symbols)).map(unquote).filter(Boolean);
        }
        break;
      }

      case "INCLUDE": {
        const member = unquote(substituteSymbols(parseOperands(st.operands).keywords.MEMBER ?? "", ctx.symbols)).toUpperCase();
        if (!member) {
          diag(ctx, "warning", `INCLUDE at line ${st.line} names no MEMBER.`, st.line);
          break;
        }
        const found = ctx.library.includes.get(member);
        ctx.job?.includes.push({ member, line: st.line, resolved: Boolean(found), ...(found ? { sourceFile: found.sourceFile } : {}) });
        if (found) ctx.filesRead.add(found.sourceFile);
        if (!found) {
          diag(ctx, "info", `INCLUDE MEMBER=${member} (line ${st.line}): no parsed file is named ${member}, so its statements are missing here. Parse the member to fill them in.`, st.line);
        } else if (ctx.includeDepth >= MAX_INCLUDE_DEPTH) {
          diag(ctx, "error", `INCLUDE MEMBER=${member} (line ${st.line}) is nested more than ${MAX_INCLUDE_DEPTH} deep; it was not expanded.`, st.line);
        } else {
          const outerFile = ctx.file;
          ctx.file = found.sourceFile;
          ctx.includeDepth++;
          runStatements(found.statements, ctx);
          ctx.includeDepth--;
          ctx.file = outerFile;
        }
        break;
      }

      case "IF":
        ctx.conditions.push(`IF ${substituteSymbols(st.operands, ctx.symbols)}`);
        break;

      case "ELSE": {
        const top = ctx.conditions.pop();
        if (top === undefined) {
          diag(ctx, "warning", `ELSE at line ${st.line} has no IF before it.`, st.line);
        } else {
          ctx.conditions.push(top.startsWith("IF ") ? `ELSE of ${top}` : top);
        }
        break;
      }

      case "ENDIF":
        if (ctx.conditions.pop() === undefined) {
          diag(ctx, "warning", `ENDIF at line ${st.line} has no IF before it.`, st.line);
        }
        break;

      case "EXEC":
        runExec(st, ctx);
        break;

      case "DD":
        runDD(st, ctx);
        break;

      default:
        if (!IGNORED_OPS.has(st.op)) {
          diag(ctx, "info", `Line ${st.line}: "${st.op}" is not a statement this parser reads; it was skipped.`, st.line);
        }
    }
  }
}

function runExec(st: JclStatement, ctx: Ctx): void {
  ctx.current = null;
  ctx.procCall = null;
  ctx.stepCount++;
  const name = st.name ?? `#${ctx.stepCount}`;
  const unresolved = new Set<string>();
  const ops = parseOperands(substituteSymbols(st.operands, ctx.symbols, unresolved));
  const pgm = ops.keywords.PGM;
  const firstPositional = ops.positional[0]?.trim();
  const procName = (ops.keywords.PROC ?? (firstPositional ? firstPositional : undefined))?.toUpperCase();

  const newStep = (): StepDraft => ({
    path: [...ctx.pathPrefix, name],
    line: st.line,
    sourceFile: ctx.file,
    procs: [...ctx.procChain],
    params: {},
    conditions: [...ctx.conditions],
    dds: [],
    unresolved,
  });

  if (pgm !== undefined) {
    const step = newStep();
    const value = unquote(pgm).trim();
    if (value.startsWith("*.")) step.programReferback = value.toUpperCase();
    else if (value) step.program = value.toUpperCase();
    for (const key of ops.order) if (key !== "PGM") step.params[key] = ops.keywords[key]!;
    ctx.steps.push(step);
    ctx.current = step;
    return;
  }

  if (!procName) {
    diag(ctx, "warning", `EXEC at line ${st.line} names neither a program (PGM=) nor a PROC.`, st.line);
    const step = newStep();
    ctx.steps.push(step);
    ctx.current = step;
    return;
  }

  const inStream = ctx.instreamProcs.get(procName);
  const cataloged = inStream ? undefined : ctx.library.procs.get(procName);
  const proc = inStream ?? cataloged;
  if (cataloged) ctx.filesRead.add(cataloged.sourceFile);
  if (ctx.job && !ctx.job.procsUsed.some((p) => p.name === procName)) {
    ctx.job.procsUsed.push(
      proc
        ? { name: procName, kind: inStream ? "in-stream" : "cataloged", sourceFile: proc.sourceFile, ...(proc.name !== procName ? { procName: proc.name } : {}) }
        : { name: procName, kind: "unresolved" },
    );
  }

  const stepParams: Record<string, string> = {};
  const assignments: Symbols = {};
  for (const key of ops.order) {
    if (key === "PROC") continue;
    const base = key.split(".")[0]!;
    if (EXEC_KEYWORDS.has(base)) stepParams[key] = ops.keywords[key]!;
    else assignments[key] = unquote(ops.keywords[key]!);
  }

  const unexpandable = (reason: string, severity: JclDiagnostic["severity"]): void => {
    diag(ctx, severity, reason, st.line);
    const step = newStep();
    step.unresolvedProc = procName;
    step.params = stepParams;
    ctx.steps.push(step);
    ctx.current = step;
  };

  if (!proc) {
    unexpandable(
      `Step ${name} (line ${st.line}) calls PROC ${procName}, which is neither in-stream nor a parsed file. Parse the PROC to see the programs and datasets of its steps.`,
      "info",
    );
    return;
  }
  if (ctx.procChain.includes(procName)) {
    unexpandable(`PROC ${procName} calls itself (through ${[...ctx.procChain, procName].join(" → ")}); it was not expanded again.`, "error");
    return;
  }
  if (ctx.procChain.length >= MAX_PROC_DEPTH) {
    unexpandable(`PROC ${procName} is nested more than ${MAX_PROC_DEPTH} deep; it was not expanded.`, "error");
    return;
  }

  const symbols: Symbols = { ...ctx.symbols };
  for (const [key, value] of Object.entries(proc.defaults)) symbols[key] = substituteSymbols(value, ctx.symbols);
  Object.assign(symbols, assignments);

  const sub: Ctx = {
    ...ctx,
    file: proc.sourceFile,
    symbols,
    fixedSymbols: new Set([...Object.keys(proc.defaults), ...Object.keys(assignments)]),
    sets: {},
    conditions: [...ctx.conditions],
    steps: [],
    current: null,
    procCall: null,
    pathPrefix: [...ctx.pathPrefix, name],
    procChain: [...ctx.procChain, procName],
    includeDepth: 0,
    stepCount: 0,
  };
  runStatements(proc.statements, sub);
  // The PROC's defaults and the EXEC's values end with it; its SETs hold for the rest of the job.
  for (const [key, value] of Object.entries(sub.sets)) {
    ctx.sets[key] = value;
    if (!ctx.fixedSymbols.has(key)) ctx.symbols[key] = value;
  }

  const pathLength = ctx.pathPrefix.length + 2;
  const own = sub.steps.filter((s) => s.path.length === pathLength);
  if (sub.steps.length === 0) {
    diag(ctx, "warning", `PROC ${procName}, called by step ${name} (line ${st.line}), has no steps.`, st.line);
  }

  // EXEC parameters: PARM.PSTEP= goes to that step, PARM= to the first, the rest to every step.
  for (const [key, value] of Object.entries(stepParams)) {
    const [param, qualifier] = key.split(".") as [string, string | undefined];
    if (qualifier) {
      const target = own.find((s) => s.path[pathLength - 1] === qualifier);
      if (target) target.params[param] = value;
      else diag(ctx, "warning", `${key} on step ${name} (line ${st.line}) names step ${qualifier}, which PROC ${procName} does not have.`, st.line);
    } else if (param === "PARM" || param === "PARMDD") {
      if (own[0]) own[0].params[param] = value;
      for (const s of own.slice(1)) delete s.params[param];
    } else {
      for (const s of own) s.params[param] = value;
    }
  }
  for (const s of sub.steps) for (const u of unresolved) s.unresolved.add(u);

  ctx.steps.push(...sub.steps);
  ctx.procCall = { procName, pathLength, steps: sub.steps, concatIndex: 0 };
}

function runDD(st: JclStatement, ctx: Ctx): void {
  const unresolved = new Set<string>();
  const ops = normalizeDDOps(parseOperands(substituteSymbols(st.operands, ctx.symbols, unresolved)));
  const draft: DDDraft = {
    name: st.name ?? "",
    line: st.line,
    sourceFile: ctx.file,
    ops,
    concatenated: [],
  };
  if (st.instream) draft.instream = st.instream;

  if (ctx.procCall) {
    applyOverride(ctx.procCall, draft, ctx);
    for (const u of unresolved) ctx.procCall.steps.forEach((s) => s.unresolved.add(u));
    return;
  }
  if (ctx.current) {
    for (const u of unresolved) ctx.current.unresolved.add(u);
    if (draft.name === "") {
      const last = ctx.current.dds[ctx.current.dds.length - 1];
      if (last) last.concatenated.push(draft);
      else diag(ctx, "warning", `The DD at line ${st.line} has no name and follows no DD, so it concatenates to nothing.`, st.line);
    } else {
      ctx.current.dds.push(draft);
    }
    return;
  }
  if (ctx.job && (draft.name === "JOBLIB" || draft.name === "JOBCAT")) {
    const dsn = ops.keywords.DSN;
    if (dsn) ctx.job.params[draft.name] = unquote(dsn);
    return;
  }
  diag(ctx, "warning", `DD ${draft.name || "(no name)"} at line ${st.line} comes before any step; it was skipped.`, st.line);
}

function applyOverride(call: ProcCall, draft: DDDraft, ctx: Ctx): void {
  if (draft.name === "") {
    const target = call.lastDD;
    if (!target) {
      diag(ctx, "warning", `The DD at line ${draft.line} has no name and follows no DD of PROC ${call.procName}; it was skipped.`, draft.line);
      return;
    }
    call.concatIndex++;
    const existing = target.concatenated[call.concatIndex - 1];
    if (existing) {
      mergeDD(existing, draft);
      existing.overridden = "override";
    } else {
      target.concatenated.push({ ...draft, overridden: "added" });
    }
    return;
  }

  const dot = draft.name.indexOf(".");
  const explicit = dot >= 0 ? draft.name.slice(0, dot) : undefined;
  const ddName = dot >= 0 ? draft.name.slice(dot + 1) : draft.name;
  const own = call.steps.filter((s) => s.path.length === call.pathLength);
  const qualifier = explicit ?? call.lastQualifier ?? own[0]?.path[call.pathLength - 1];
  if (explicit) call.lastQualifier = explicit;
  call.concatIndex = 0;

  const step = own.find((s) => s.path[call.pathLength - 1] === qualifier);
  if (!step) {
    call.lastDD = undefined;
    diag(
      ctx,
      "warning",
      `DD ${draft.name} at line ${draft.line} names step ${qualifier ?? "(none)"}, which PROC ${call.procName} does not have; it was skipped.`,
      draft.line,
    );
    return;
  }
  const existing = step.dds.find((d) => d.name === ddName);
  if (existing) {
    mergeDD(existing, draft);
    existing.overridden = "override";
    call.lastDD = existing;
  } else {
    const added: DDDraft = { ...draft, name: ddName, overridden: "added" };
    step.dds.push(added);
    call.lastDD = added;
  }
}

/** Apply an overriding DD statement: its parameters replace the PROC's, an empty value removes one. */
function mergeDD(base: DDDraft, over: DDDraft): void {
  const keywords: Record<string, string> = { ...base.ops.keywords };
  const order = [...base.ops.order];
  // A parameter in the override drops the PROC's parameters it cannot be used with.
  const given = (key: string): boolean => (over.ops.keywords[key] ?? "").trim() !== "";
  const exclusive: Array<[string, string[]]> = [
    ["SYSOUT", ["DSN", "DISP", "PATH", "PATHOPTS", "PATHDISP"]],
    ["DSN", ["SYSOUT", "PATH", "PATHOPTS", "PATHDISP"]],
    ["PATH", ["DSN", "DISP", "SYSOUT"]],
  ];
  for (const [key, drops] of exclusive) {
    if (!given(key)) continue;
    for (const drop of drops) {
      delete keywords[drop];
      const at = order.indexOf(drop);
      if (at >= 0) order.splice(at, 1);
    }
  }
  for (const key of over.ops.order) {
    const value = over.ops.keywords[key]!;
    if (value.trim() === "") {
      delete keywords[key];
      const at = order.indexOf(key);
      if (at >= 0) order.splice(at, 1);
    } else {
      if (!(key in keywords)) order.push(key);
      keywords[key] = value;
    }
  }
  let positional = over.ops.positional.length > 0 ? over.ops.positional : base.ops.positional;
  const overPositional = over.ops.positional.map((p) => p.trim().toUpperCase());
  // A dataset, a path or SYSOUT in the override takes the place of the PROC's in-stream data.
  const replacesData = given("DSN") || given("PATH") || given("SYSOUT");
  if (replacesData && !overPositional.includes("*") && !overPositional.includes("DATA")) {
    positional = positional.filter((p) => !["*", "DATA"].includes(p.trim().toUpperCase()));
    delete base.instream;
  }
  if (overPositional.includes("*") || overPositional.includes("DATA")) {
    // In-stream data replaces the dataset, the UNIX file or the SYSOUT.
    for (const key of ["DSN", "DISP", "PATH", "PATHOPTS", "PATHDISP", "PATHMODE", "SYSOUT"]) {
      delete keywords[key];
      const at = order.indexOf(key);
      if (at >= 0) order.splice(at, 1);
    }
  } else if (!overPositional.includes("DUMMY")) {
    // A dataset, a path or SYSOUT in the override undoes the PROC's DUMMY; NULLFILE and
    // /dev/null are themselves dummy.
    const dsn = unquote((over.ops.keywords.DSN ?? "").trim()).toUpperCase();
    const path = unquote((over.ops.keywords.PATH ?? "").trim());
    if ((dsn !== "" && dsn !== "NULLFILE") || (path !== "" && path !== "/dev/null") || given("SYSOUT")) {
      positional = positional.filter((p) => p.trim().toUpperCase() !== "DUMMY");
    }
  }
  base.ops = { positional, keywords, order };
  if (over.instream) base.instream = over.instream;
  else if (overPositional.length > 0 && !overPositional.includes("*") && !overPositional.includes("DATA")) delete base.instream;
  base.line = over.line;
  base.sourceFile = over.sourceFile;
}

// ---------------------------------------------------------------------------
// Drafts → model
// ---------------------------------------------------------------------------

export function parseDataset(value: string, isPath = false): JclDataset {
  let v = unquote(value.trim());
  if (isPath) return { dsn: v, path: true };
  v = v.toUpperCase();
  const dataset: JclDataset = { dsn: v };
  const m = v.match(/^(.*?)\(([^()]*)\)$/);
  if (m) {
    dataset.dsn = m[1]!;
    const inner = m[2]!.trim();
    if (/^[+-]?\d+$/.test(inner)) dataset.generation = /^\d+$/.test(inner) && inner !== "0" ? `+${inner}` : inner;
    else if (inner) dataset.member = inner;
  }
  if (dataset.dsn.startsWith("&")) dataset.temporary = true;
  return dataset;
}

export function parseDisp(value: string | undefined): JclDisp {
  if (value === undefined || value.trim() === "") return { status: "NEW", defaulted: true };
  const parts = subparameters(value).map((p) => p.trim().toUpperCase());
  const disp: JclDisp = { status: parts[0] || "NEW" };
  if (!parts[0]) disp.defaulted = true;
  if (parts[1]) disp.normal = parts[1];
  if (parts[2]) disp.abnormal = parts[2];
  return disp;
}

export function dispUse(disp: JclDisp): DatasetUse {
  switch (disp.status) {
    case "SHR":
      return "reads";
    case "OLD":
      return "exclusive";
    case "MOD":
      return "extends";
    case "NEW":
      return "creates";
    default:
      return "unknown";
  }
}

/** How PATHOPTS opens a UNIX file. The access mode says which way data goes; OCREAT and
 *  OAPPEND only say more about a file opened for writing, or stand in when no mode is given. */
function pathUse(pathopts: string | undefined): DatasetUse {
  const opts = subparameters(pathopts ?? "").map((o) => o.trim().toUpperCase());
  if (opts.includes("ORDWR")) return "updates";
  if (opts.includes("ORDONLY")) return "reads";
  if (opts.includes("OAPPEND")) return "extends";
  if (opts.includes("OCREAT")) return "creates";
  if (opts.includes("OWRONLY")) return "writes";
  return "unknown";
}

/** Whether a DD names the null device, which makes it dummy as DUMMY does: DSN=NULLFILE or
 *  PATH='/dev/null', quoted or not. */
function namesNullDevice(keywords: Record<string, string>): boolean {
  const dsn = unquote((keywords.DSN ?? "").trim()).trim().toUpperCase();
  const path = unquote((keywords.PATH ?? "").trim()).trim();
  return dsn === "NULLFILE" || path === "/dev/null";
}

function ddFromDraft(draft: DDDraft): JclDD {
  const kw = draft.ops.keywords;
  const positional = draft.ops.positional.map((p) => p.trim().toUpperCase());
  const dd: JclDD = { name: draft.name, line: draft.line, sourceFile: draft.sourceFile, params: {} };
  if (draft.overridden) dd.overridden = draft.overridden;
  if (positional.includes("DUMMY") || namesNullDevice(kw)) dd.dummy = true;
  if (positional[0] === "*" || positional[0] === "DATA") dd.instream = draft.instream ?? { lines: [], total: 0 };
  if (kw.SYSOUT !== undefined) dd.sysout = unquote(subparameters(kw.SYSOUT)[0] ?? "") || "*";

  if (!dd.dummy) {
    if (kw.DSN !== undefined && kw.DSN.trim() !== "") {
      const dsn = unquote(kw.DSN).trim();
      if (dsn.startsWith("*.")) dd.referback = dsn.toUpperCase();
      else dd.dataset = parseDataset(dsn);
    } else if (kw.PATH !== undefined && kw.PATH.trim() !== "") {
      dd.dataset = parseDataset(kw.PATH, true);
    }
  }
  if (dd.dataset || dd.referback) {
    if (dd.dataset?.path) {
      dd.use = pathUse(kw.PATHOPTS);
    } else {
      dd.disp = parseDisp(kw.DISP);
      dd.use = dispUse(dd.disp);
    }
  }
  for (const key of draft.ops.order) {
    if (!DD_MODELLED.has(key) && !(dd.dataset?.path && key === "PATHOPTS")) dd.params[key] = kw[key]!;
  }
  if (draft.concatenated.length > 0) dd.concatenated = draft.concatenated.map((c) => ({ ...ddFromDraft(c), name: draft.name }));
  return dd;
}

const TSO_BATCH = new Set(["IKJEFT01", "IKJEFT1A", "IKJEFT1B"]);

/** Programs a TSO batch or IMS step starts, read from its control statements. */
function startedPrograms(step: JclStep): JclStep["runs"] {
  const runs: NonNullable<JclStep["runs"]> = [];
  if (step.program && TSO_BATCH.has(step.program)) {
    const systsin = step.dds.find((d) => d.name === "SYSTSIN");
    const data = systsin?.instream;
    const all = [...(data?.lines ?? []).map((text, at) => ({ at, text })), ...(data?.programLines ?? [])].sort((a, b) => a.at - b.at);
    for (const { at, text } of tsoCommands(all)) {
      const program = runProgram(text);
      if (program) runs.push({ program, via: `RUN PROGRAM(${program}) in SYSTSIN`, line: systsin!.line + at + 1 });
    }
  }
  if (step.program === "DFSRRC00" && step.params.PARM) {
    const parts = subparameters(step.params.PARM).flatMap((p) => unquote(p).split(","));
    const region = parts[0]?.trim().toUpperCase();
    const program = parts[1]?.trim().toUpperCase();
    if (program && /^[A-Z@#$][A-Z0-9@#$]{0,7}$/.test(program)) {
      runs.push({ program, via: `PARM of DFSRRC00 (${region || "IMS"} region)`, line: step.line });
    }
  }
  return runs.length > 0 ? runs : undefined;
}

function stepFromDraft(draft: StepDraft): JclStep {
  const step: JclStep = {
    name: draft.path[draft.path.length - 1]!,
    path: draft.path,
    line: draft.line,
    sourceFile: draft.sourceFile,
    params: draft.params,
    dds: draft.dds.map(ddFromDraft),
  };
  if (draft.program) step.program = draft.program;
  if (draft.programReferback) step.programReferback = draft.programReferback;
  if (draft.procs.length > 0) step.procs = draft.procs;
  if (draft.unresolvedProc) step.unresolvedProc = draft.unresolvedProc;
  if (draft.conditions.length > 0) step.conditions = draft.conditions;
  if (draft.unresolved.size > 0) step.unresolvedSymbols = [...draft.unresolved].sort();
  const runs = startedPrograms(step);
  if (runs) step.runs = runs;
  return step;
}

/** Give each `DSN=*.STEP.DD` the dataset of the DD it names. */
function resolveReferbacks(steps: JclStep[], diagnostics: JclDiagnostic[], jobFile: string): void {
  const resolveIn = (dd: JclDD, index: number): void => {
    if (!dd.referback) return;
    const parts = dd.referback.slice(2).split(".");
    const ddName = parts.pop()!;
    const step = steps[index]!;
    let source: JclDD | undefined;
    if (parts.length === 0) {
      source = step.dds.find((d) => d.name === ddName && d !== dd);
    } else {
      const prefix = step.path.slice(0, -1);
      const candidates = [[...prefix, ...parts], parts];
      for (const wanted of candidates) {
        for (let k = index - 1; k >= 0 && !source; k--) {
          const earlier = steps[k]!;
          if (earlier.path.length === wanted.length && earlier.path.every((p, n) => p === wanted[n])) {
            source = earlier.dds.find((d) => d.name === ddName);
          }
        }
        if (source) break;
      }
    }
    if (source?.dataset) {
      dd.dataset = { ...source.dataset };
    } else {
      const d: JclDiagnostic = {
        severity: "warning",
        message: `DD ${dd.name} in step ${step.path.join(".")} refers back to ${dd.referback}, which names no earlier DD with a dataset.`,
        line: dd.line,
      };
      if (dd.sourceFile !== jobFile) d.sourceFile = dd.sourceFile;
      diagnostics.push(d);
    }
  };
  steps.forEach((step, index) => {
    for (const dd of step.dds) {
      resolveIn(dd, index);
      for (const c of dd.concatenated ?? []) resolveIn(c, index);
    }
  });
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Whether a file is a job, a cataloged PROC or an INCLUDE member. A cataloged PROC need
 *  not begin with a PROC statement, so a .proc or .prc file with steps and no JOB statement
 *  is one; in a .jcl file the same lines are an INCLUDE member. */
function fileKind(statements: JclStatement[], sourceFile: string): JclFileModel["kind"] {
  const first = statements.find((s) => s.op !== "NULL");
  if (first?.op === "JOB") return "job";
  if (first?.op === "PROC") return "proc";
  if (PROC_FILE.test(sourceFile) && statements.some((s) => s.op === "EXEC")) return "proc";
  return "include";
}
const PROC_FILE = /\.(?:proc|prc)$/i;

/** A cataloged PROC: the file's first PROC statement and what follows it up to PEND; with
 *  no PROC statement, the whole file under its member name. */
export function catalogedProc(sourceFile: string, statements: JclStatement[]): JclProc | null {
  const start = statements.findIndex((s) => s.op === "PROC");
  if (start < 0) {
    if (!PROC_FILE.test(sourceFile)) return null;
    const pend = statements.findIndex((s) => s.op === "PEND");
    return {
      name: memberName(sourceFile),
      line: statements[0]?.line ?? 1,
      sourceFile,
      defaults: {},
      instream: false,
      statements: pend < 0 ? statements : statements.slice(0, pend),
    };
  }
  const st = statements[start]!;
  let end = start + 1;
  while (end < statements.length && statements[end]!.op !== "PEND") end++;
  return {
    name: st.name ?? memberName(sourceFile),
    line: st.line,
    sourceFile,
    defaults: symbolAssignments(parseOperands(st.operands), {}),
    instream: false,
    statements: statements.slice(start + 1, end),
  };
}

/** Collect the PROCs and INCLUDE members of a set of parsed files. */
export function buildLibrary(files: Array<{ sourceFile: string; statements: JclStatement[] }>): {
  library: JclLibrary;
  diagnostics: JclDiagnostic[];
} {
  const library = emptyLibrary();
  const diagnostics: JclDiagnostic[] = [];
  const sorted = [...files].sort((a, b) => a.sourceFile.localeCompare(b.sourceFile));
  for (const file of sorted) {
    const kind = fileKind(file.statements, file.sourceFile);
    if (kind === "job") continue;
    const member = memberName(file.sourceFile);
    if (library.includes.has(member)) {
      diagnostics.push({
        severity: "warning",
        message: `Two parsed files are named ${member} (${library.includes.get(member)!.sourceFile} and ${file.sourceFile}); ${library.includes.get(member)!.sourceFile} is used.`,
        sourceFile: file.sourceFile,
      });
      continue;
    }
    library.includes.set(member, { sourceFile: file.sourceFile, statements: file.statements });
    if (kind === "proc") {
      const proc = catalogedProc(file.sourceFile, file.statements);
      if (proc) {
        library.procs.set(member, proc);
        if (proc.name !== member && !library.procs.has(proc.name)) library.procs.set(proc.name, proc);
      }
    }
  }
  return { library, diagnostics };
}

function newCtx(file: string, library: JclLibrary, job: JclJob | null, diagnostics: JclDiagnostic[]): Ctx {
  return {
    file,
    symbols: {},
    filesRead: new Set(),
    fixedSymbols: new Set(),
    sets: {},
    conditions: [],
    instreamProcs: new Map(),
    steps: [],
    current: null,
    procCall: null,
    pathPrefix: [],
    procChain: [],
    includeDepth: 0,
    stepCount: 0,
    job,
    library,
    diagnostics,
  };
}

/** Interpret the jobs in a file. */
export function interpretJobs(
  sourceFile: string,
  statements: JclStatement[],
  library: JclLibrary,
  diagnostics: JclDiagnostic[],
): { jobs: JclJob[]; instreamProcs: JclProc[] } {
  const jobs: JclJob[] = [];
  const instreamProcs: JclProc[] = [];
  for (let k = 0; k < statements.length; k++) {
    const st = statements[k]!;
    if (st.op !== "JOB") continue;
    let end = k + 1;
    while (end < statements.length && statements[end]!.op !== "JOB" && statements[end]!.op !== "NULL") end++;

    const ops = parseOperands(st.operands);
    const job: JclJob = {
      name: st.name ?? `(job at line ${st.line})`,
      line: st.line,
      sourceFile,
      params: {},
      steps: [],
      includes: [],
      procsUsed: [],
    };
    const accounting = ops.positional[0]?.trim();
    if (accounting) job.accounting = accounting;
    const programmer = ops.positional[1]?.trim();
    if (programmer) job.programmer = unquote(programmer);
    for (const key of ops.order) job.params[key] = ops.keywords[key]!;
    if (!st.name) {
      diagnostics.push({ severity: "warning", message: `The JOB statement at line ${st.line} has no name.`, line: st.line });
    }

    const ctx = newCtx(sourceFile, library, job, diagnostics);
    runStatements(statements.slice(k + 1, end), ctx);
    if (ctx.conditions.length > 0) {
      diagnostics.push({ severity: "warning", message: `Job ${job.name} ends with ${ctx.conditions.length} IF statement(s) that have no ENDIF.`, line: st.line });
    }
    job.steps = ctx.steps.map(stepFromDraft);
    resolveReferbacks(job.steps, diagnostics, sourceFile);
    for (const proc of ctx.instreamProcs.values()) instreamProcs.push(proc);
    jobs.push(job);
    k = end - 1;
  }
  return { jobs, instreamProcs };
}

/** The steps of a PROC on its own, with its default values (for the PROC's page). */
export function interpretProc(proc: JclProc, library: JclLibrary): { steps: JclStep[]; diagnostics: JclDiagnostic[]; filesRead: string[] } {
  const diagnostics: JclDiagnostic[] = [];
  const ctx = newCtx(proc.sourceFile, library, null, diagnostics);
  ctx.symbols = { ...proc.defaults };
  ctx.fixedSymbols = new Set(Object.keys(proc.defaults));
  // The member is what EXEC finds a cataloged PROC by: another member may share its PROC
  // statement's name without being it.
  ctx.procChain = [memberName(proc.sourceFile)];
  runStatements(proc.statements, ctx);
  const steps = ctx.steps.map(stepFromDraft);
  resolveReferbacks(steps, diagnostics, proc.sourceFile);
  return { steps, diagnostics, filesRead: [...ctx.filesRead] };
}

/** The model of one file read on its own: PROCs and INCLUDEs in other files are not expanded. */
export function buildFileModel(ast: JclAst, library: JclLibrary = emptyLibrary()): JclFileModel {
  const diagnostics: JclDiagnostic[] = [...ast.diagnostics];
  const kind = fileKind(ast.statements, ast.sourceFile);
  const procs: JclFileModel["procs"] = [];
  let jobs: JclJob[] = [];

  if (kind === "job") {
    const result = interpretJobs(ast.sourceFile, ast.statements, library, diagnostics);
    jobs = result.jobs;
    for (const p of result.instreamProcs) {
      const { statements, ...rest } = p;
      procs.push({ ...rest, steps: statements.filter((s) => s.op === "EXEC").length });
    }
  } else if (kind === "proc") {
    const proc = catalogedProc(ast.sourceFile, ast.statements);
    if (proc) {
      const { statements, ...rest } = proc;
      procs.push({ ...rest, steps: statements.filter((s) => s.op === "EXEC").length });
    }
  }

  return {
    sourceFile: ast.sourceFile,
    kind,
    statements: ast.statements,
    jobs,
    procs,
    diagnostics,
    parserDiagnostics: [...ast.diagnostics],
  };
}
