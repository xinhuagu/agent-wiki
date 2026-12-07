/**
 * JCL types: statements as the parser reads them, and the model built from them.
 *
 * The parser (parser.ts) turns a JCL file into statements. The interpreter
 * (model.ts) runs those statements in order, the way the converter does: it
 * substitutes symbols, expands procedures and includes, applies DD overrides,
 * and yields jobs, their steps and each step's DD statements.
 */

export interface JclDiagnostic {
  severity: "error" | "warning" | "info";
  message: string;
  /** 1-based line in sourceFile */
  line?: number;
  /** File the diagnostic is about, when it is not the file being read (a PROC or INCLUDE member) */
  sourceFile?: string;
  /** The job being interpreted when the diagnostic was found, even when it is in a PROC or INCLUDE member */
  job?: string;
}

/** One JCL statement, continuations joined. */
export interface JclStatement {
  /** 1-based line of the statement's first line */
  line: number;
  /** 1-based line of the statement's last line (continuations included) */
  endLine: number;
  /** Name field: job, step, DD (`PROCSTEP.DDNAME` for an override), PROC or SET has none */
  name?: string;
  /**
   * Operation, upper case: JOB, EXEC, DD, PROC, PEND, SET, INCLUDE, JCLLIB,
   * IF, ELSE, ENDIF, OUTPUT, ... ; NULL for the `//` null statement.
   */
  op: string;
  /** Operand field with continuations joined, comments dropped. For IF, the condition. */
  operands: string;
  /** In-stream data that follows a `DD *` or `DD DATA` statement */
  instream?: JclInstream;
}

export interface JclInstream {
  /** The first lines of the data, as written (at most INSTREAM_KEEP_LINES) */
  lines: string[];
  /** How many lines the data has */
  total: number;
  /**
   * Lines past the ones kept that are part of a TSO command that starts a program
   * (`RUN PROGRAM`, with its continuation records), with their index in the data: the
   * excerpt leaves them out, the steps they start must not.
   */
  programLines?: Array<{ at: number; text: string }>;
}

export interface JclAst {
  type: "JclFile";
  sourceFile: string;
  statements: JclStatement[];
  diagnostics: JclDiagnostic[];
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/** How a step uses a dataset, from DISP (or its absence), or for a UNIX file from PATHOPTS:
 *  `exclusive` is DISP=OLD, which does not say which way; `writes` (OWRONLY) and `updates`
 *  (ORDWR) say it. */
export type DatasetUse = "reads" | "creates" | "extends" | "exclusive" | "writes" | "updates" | "unknown";

export interface JclDisp {
  /** NEW, OLD, SHR or MOD; NEW when DISP is left out */
  status: string;
  /** What happens on normal end: DELETE, KEEP, PASS, CATLG, UNCATLG */
  normal?: string;
  /** What happens on abnormal end */
  abnormal?: string;
  /** True when DISP was not written and the status is the default */
  defaulted?: boolean;
}

export interface JclDataset {
  /** Dataset name as written, symbols substituted: `PROD.PAY.MASTER`, `&&TEMP`, `/u/app/file` */
  dsn: string;
  /** Member of a partitioned dataset: `LIB.SRC(MEMBER)` → MEMBER */
  member?: string;
  /** Relative generation of a GDG: `PROD.SALES(+1)` → "+1" */
  generation?: string;
  /** `&&NAME` or an undefined `&NAME`: lives only while the job runs */
  temporary?: boolean;
  /** Given with PATH= (a z/OS UNIX file) instead of DSN= */
  path?: boolean;
}

export interface JclDD {
  /** DD name; for a concatenation, the name of the first DD */
  name: string;
  line: number;
  sourceFile: string;
  dataset?: JclDataset;
  disp?: JclDisp;
  /** How the step uses the dataset, from DISP */
  use?: DatasetUse;
  /** DSN=*.STEP.DD — taken from an earlier DD in the job */
  referback?: string;
  /** DUMMY or DSN=NULLFILE */
  dummy?: boolean;
  /** SYSOUT class */
  sysout?: string;
  /** DD * or DD DATA */
  instream?: JclInstream;
  /** Other parameters, as written: UNIT, SPACE, DCB, RECFM, LRECL, VOL, ... */
  params: Record<string, string>;
  /** Further datasets concatenated to this DD (DD statements with no name) */
  concatenated?: JclDD[];
  /** For a DD in an expanded PROC step: set when the calling job overrode or added it */
  overridden?: "override" | "added";
}

export interface JclStep {
  /** Step name; `#n` (its position) when the step has none */
  name: string;
  /** Names from the job step down to this step: [job step, proc step, nested proc step] */
  path: string[];
  line: number;
  sourceFile: string;
  /** PGM= after symbols are substituted */
  program?: string;
  /** PGM=*.STEP.DD: the program is a member of a dataset an earlier step made */
  programReferback?: string;
  /**
   * Programs the step starts through what PGM= runs: `RUN PROGRAM(X)` in the
   * SYSTSIN data of a TSO batch step (IKJEFT01), or the program in the PARM of
   * an IMS region (DFSRRC00).
   */
  runs?: Array<{ program: string; via: string; line: number }>;
  /** For a step that came from a PROC: the PROC names, outermost first */
  procs?: string[];
  /** EXEC PROC= that could not be expanded (the PROC was not parsed) */
  unresolvedProc?: string;
  /** PARM=, COND=, REGION=, TIME=, ... as written after substitution */
  params: Record<string, string>;
  /** The IF/THEN/ELSE conditions the step runs under, outermost first */
  conditions?: string[];
  dds: JclDD[];
  /** Symbols used in the step that have no value */
  unresolvedSymbols?: string[];
}

export interface JclJob {
  name: string;
  line: number;
  sourceFile: string;
  /** Positional accounting information and programmer name, as written */
  accounting?: string;
  programmer?: string;
  /** CLASS, MSGCLASS, NOTIFY, COND, ... */
  params: Record<string, string>;
  steps: JclStep[];
  /** JCLLIB ORDER= libraries */
  jcllib?: string[];
  /** INCLUDE members, whether they were found among the parsed files, and the file found */
  includes: Array<{ member: string; line: number; resolved: boolean; sourceFile?: string }>;
  /**
   * PROCs the job calls: in-stream (defined in the file) or cataloged (another parsed file).
   * `procName`: for a cataloged PROC called by its member name when its PROC statement
   * names it otherwise (member OUTER holding `//INNER PROC`), the statement's name, which
   * its page is named after.
   */
  procsUsed: Array<{ name: string; kind: "in-stream" | "cataloged" | "unresolved"; sourceFile?: string; procName?: string }>;
}

export interface JclProc {
  name: string;
  line: number;
  sourceFile: string;
  /** Default values of the PROC's symbolic parameters */
  defaults: Record<string, string>;
  /** Defined between PROC and PEND inside a job, rather than in a file of its own */
  instream: boolean;
  /** The statements between PROC and PEND (or the end of the file) */
  statements: JclStatement[];
}

/** What extractLanguageModel saves for one JCL file: raw/parsed/jcl/<file>.model.json */
export interface JclFileModel {
  sourceFile: string;
  /** A job, a cataloged PROC, or statements meant for INCLUDE */
  kind: "job" | "proc" | "include";
  /** The file's statements, kept so the graph can expand PROCs and INCLUDEs across files */
  statements: JclStatement[];
  /** Jobs interpreted with this file alone (PROCs and INCLUDEs from other files are not expanded) */
  jobs: JclJob[];
  /** PROCs the file defines: in-stream ones, or the file itself when it is a cataloged PROC */
  procs: Array<Omit<JclProc, "statements"> & { steps: number }>;
  /** Everything found reading the file on its own */
  diagnostics: JclDiagnostic[];
  /** The part of `diagnostics` the parser found (columns, continuations); the rest depends on other files */
  parserDiagnostics: JclDiagnostic[];
}
