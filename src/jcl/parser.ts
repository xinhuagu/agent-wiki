/**
 * JCL parser: source text → statements.
 *
 * Reads the fixed format: `//` in columns 1-2, an optional name from column 3,
 * the operation, the operand field (it ends at the first blank outside quotes),
 * and comments after it. Columns 72 to 80 are not part of a statement.
 * A statement continues on the next line when its operand field ends with a
 * comma, or when a quoted string runs to column 71. In-stream data after
 * `DD *` or `DD DATA` is collected with the DD, never read as statements; its
 * records are read to column 80, less a sequence number in columns 73 to 80.
 */

import type { JclAst, JclDiagnostic, JclInstream, JclStatement } from "./types.js";

/** How many lines of in-stream data a statement keeps (the count is always kept). */
export const INSTREAM_KEEP_LINES = 40;

/** The last column of a statement's text; column 72 marks comment continuation. */
const TEXT_END = 71;

const NAME_RE = /^[A-Z@#$][A-Z0-9@#$]{0,7}(?:\.[A-Z@#$][A-Z0-9@#$]{0,7})*$/i;

/** Operations that take no operand field, so what follows them is comment. */
const NO_OPERANDS = new Set(["PEND", "ELSE", "ENDIF", "ENDCNTL"]);

export function parseJcl(source: string, sourceFile: string): JclAst {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  // A trailing newline leaves one empty element that is not a line of the file.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const statements: JclStatement[] = [];
  const diagnostics: JclDiagnostic[] = [];
  let sawLongLine = false;
  let i = 0;

  const noteLong = (n: number, raw: string, read: string): void => {
    if (raw.length > 80 && !sawLongLine) {
      sawLongLine = true;
      diagnostics.push({
        severity: "warning",
        message: `Line ${n + 1} is longer than 80 columns. JCL reads only ${read} of a line; the rest was ignored.`,
        line: n + 1,
      });
    }
  };
  /** The text of a statement line: columns 1 to 71. */
  const text = (n: number): string => {
    const raw = lines[n] ?? "";
    noteLong(n, raw, "columns 1 to 71");
    return raw.slice(0, TEXT_END).replace(/\t/g, " ");
  };
  /** A record of in-stream data: the 80-column card, without a sequence number in 73 to 80. */
  const record = (n: number): string => {
    const raw = lines[n] ?? "";
    noteLong(n, raw, "columns 1 to 80 of in-stream data");
    const card = raw.slice(0, 80).replace(/\t/g, " ");
    return /^\d{8}$/.test(card.slice(72)) ? card.slice(0, 72) : card;
  };

  while (i < lines.length) {
    const line = text(i);
    const lineNo = i + 1;

    // Comment statement
    if (line.startsWith("//*")) {
      i++;
      continue;
    }

    // Delimiter, or a JES2/JES3 control statement (/*JOBPARM, /*ROUTE, ...)
    if (line.startsWith("/*")) {
      i++;
      continue;
    }

    if (!line.startsWith("//")) {
      if (line.trim() === "") {
        i++;
        continue;
      }
      // Data with no DD statement in front of it: the system reads it as //SYSIN DD *.
      const previousStep = [...statements].reverse().find((s) => s.op === "EXEC");
      const data = collectInstream(lines, i, { dlm: "/*", stopAtSlashes: true }, record);
      if (previousStep) {
        statements.push({
          line: lineNo,
          endLine: data.next,
          name: "SYSIN",
          op: "DD",
          operands: "*",
          instream: data.instream,
        });
        diagnostics.push({
          severity: "info",
          message: `Lines ${lineNo}-${data.next} are data with no DD statement in front of them; read as //SYSIN DD *, as the system does.`,
          line: lineNo,
        });
      } else {
        diagnostics.push({
          severity: "warning",
          message: `Lines ${lineNo}-${data.next} are not JCL statements (they do not start with //) and come before any step; they were skipped.`,
          line: lineNo,
        });
      }
      i = data.next;
      continue;
    }

    const body = line.slice(2);
    if (body.trim() === "") {
      statements.push({ line: lineNo, endLine: lineNo, op: "NULL", operands: "" });
      i++;
      continue;
    }

    // Name field: starts in column 3
    let name: string | undefined;
    let rest = body;
    if (body[0] !== " ") {
      const m = body.match(/^(\S+)/)!;
      name = m[1]!;
      rest = body.slice(name.length);
      if (!NAME_RE.test(name)) {
        diagnostics.push({
          severity: "warning",
          message: `Line ${lineNo}: "${name}" is not a valid JCL name (1-8 letters, digits, @ # $, starting with a letter or @ # $).`,
          line: lineNo,
        });
      }
    }
    rest = rest.replace(/^ +/, "");
    const opMatch = rest.match(/^(\S+)/);
    if (!opMatch) {
      diagnostics.push({
        severity: "warning",
        message: `Line ${lineNo}: the statement has a name (${name}) but no operation; it was skipped.`,
        line: lineNo,
      });
      i++;
      continue;
    }
    const op = opMatch[1]!.toUpperCase();
    let after = rest.slice(opMatch[1]!.length).replace(/^ +/, "");

    let operands = "";
    let endIndex = i;

    if (op === "IF") {
      // IF (condition) THEN — the condition holds blanks; it may continue on the next lines.
      let condition = after;
      while (!/\bTHEN\b/i.test(condition) && endIndex + 1 < lines.length && isContinuationLine(text(endIndex + 1))) {
        endIndex++;
        condition += " " + text(endIndex).slice(2).trim();
      }
      const thenAt = condition.search(/\bTHEN\b/i);
      if (thenAt < 0) {
        diagnostics.push({
          severity: "warning",
          message: `Line ${lineNo}: IF has no THEN; the condition was read to the end of the statement.`,
          line: lineNo,
        });
      }
      operands = (thenAt >= 0 ? condition.slice(0, thenAt) : condition).trim().replace(/\s+/g, " ");
    } else if (!NO_OPERANDS.has(op)) {
      let scan = scanOperandField(after);
      operands = scan.field;
      while ((scan.continues || scan.openQuote) && endIndex + 1 < lines.length) {
        const next = text(endIndex + 1);
        if (next.startsWith("//*")) {
          // A comment line inside a continued statement is allowed; skip it.
          endIndex++;
          continue;
        }
        if (!next.startsWith("// ")) {
          diagnostics.push({
            severity: "warning",
            message: `Line ${lineNo}: the statement ends with a comma, but line ${endIndex + 2} does not continue it.`,
            line: lineNo,
          });
          break;
        }
        endIndex++;
        if (scan.openQuote) {
          // A quoted value runs on from column 16 of the next line.
          const piece = next.slice(15);
          const more = scanOperandField(piece, true);
          operands += more.field;
          scan = more;
        } else {
          const piece = next.slice(2).replace(/^ +/, "");
          if (piece === "") {
            diagnostics.push({
              severity: "warning",
              message: `Line ${endIndex + 1}: a continuation line with nothing on it.`,
              line: endIndex + 1,
            });
            break;
          }
          const more = scanOperandField(piece);
          operands += more.field;
          scan = more;
        }
      }
    }

    const statement: JclStatement = { line: lineNo, endLine: endIndex + 1, op, operands };
    if (name !== undefined) statement.name = name.toUpperCase();
    statements.push(statement);
    i = endIndex + 1;

    // In-stream data
    if (op === "DD") {
      const kind = instreamKind(operands);
      if (kind) {
        const dlm = delimiterOf(operands) ?? "/*";
        // DD * ends at the next statement whatever its delimiter (JES2); only DD DATA reads `//` records as data.
        const data = collectInstream(lines, i, { dlm, stopAtSlashes: kind === "*" }, record);
        statement.instream = data.instream;
        i = data.next;
      }
    }
  }

  return { type: "JclFile", sourceFile, statements, diagnostics };
}

/** A `//` line with a blank column 3: the continuation of the statement above. */
function isContinuationLine(line: string): boolean {
  return line.startsWith("// ") && line.slice(2).trim() !== "" && !line.startsWith("//*");
}

/**
 * Scan an operand field: it ends at the first blank outside quotes.
 * `continues` — the field ends with a comma, so the statement goes on.
 * `openQuote` — a quoted string is still open at the end of the line.
 */
export function scanOperandField(s: string, startInQuote = false): { field: string; continues: boolean; openQuote: boolean } {
  let inQuote = startInQuote;
  let k = 0;
  for (; k < s.length; k++) {
    const c = s[k];
    if (c === "'") {
      inQuote = !inQuote;
    } else if (c === " " && !inQuote) {
      break;
    }
  }
  const field = s.slice(0, k);
  return {
    field,
    continues: !inQuote && field.endsWith(","),
    // The loop stops at a blank only outside quotes, so an open quote means the line ran out.
    openQuote: inQuote,
  };
}

function instreamKind(operands: string): "*" | "DATA" | null {
  const first = splitOperands(operands)[0]?.trim().toUpperCase();
  if (first === "*") return "*";
  if (first === "DATA") return "DATA";
  return null;
}

function delimiterOf(operands: string): string | undefined {
  for (const part of splitOperands(operands)) {
    const m = part.match(/^DLM=(.+)$/i);
    if (m) return unquote(m[1]!.trim());
  }
  return undefined;
}

/**
 * The program a TSO command starts: the `PROGRAM` (or `PROG`) operand of a `RUN` command,
 * wherever it is among the operands. Text in quotes is data, such as the `PARMS` the
 * program gets, so a `RUN PROGRAM(...)` there starts nothing.
 */
export function runProgram(command: string): string | undefined {
  const bare = command.replace(/'(?:[^']|'')*(?:'|$)/g, "''");
  if (!/^\s*RUN\b/i.test(bare)) return undefined;
  const m = /(?:^|[\s,)])PROG(?:RAM)?\s*\(\s*([A-Z@#$][A-Z0-9@#$]{0,7})\s*\)/i.exec(bare.replace(/^\s*RUN\b/i, " "));
  return m ? m[1]!.toUpperCase() : undefined;
}

/** `/* ... *\/` comments out of one record, but not in quotes; `quoted` says whether the record starts in quotes. */
function withoutComments(text: string, quoted: boolean): { text: string; quoted: boolean } {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (!quoted && c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      out += " ";
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (c === "'") quoted = !quoted;
    out += c;
  }
  return { text: out, quoted };
}

/** A record of in-stream data that continues its TSO command on the next record. */
function continues(text: string): boolean {
  return !isTsoComment(text) && /[-+]$/.test(text);
}

/** A comment record of TSO or DSN input: `*` first. */
function isTsoComment(text: string): boolean {
  return /^\s*\*/.test(text);
}

/**
 * The TSO commands in records of in-stream data (SYSTSIN), as the TSO command processor
 * reads them: a record ending in `-` continues on the next one, a record ending in `+` too
 * but from the next one's first non-blank; a record that starts with `*` is a comment, and
 * so is `/* ...` to its `*\/` or to the end of the record. Each command has the index of
 * its first record. Records are joined only when they are next to each other.
 */
export function tsoCommands(records: Array<{ at: number; text: string }>): Array<{ at: number; text: string }> {
  const out: Array<{ at: number; text: string }> = [];
  let open: { at: number; text: string; last: number; quoted: boolean } | null = null;
  for (const { at, text } of records) {
    if (isTsoComment(text)) continue;
    const joins = open !== null && open.last === at - 1;
    const read = withoutComments(text, joins ? open!.quoted : false);
    const clean = read.text.replace(/\s+$/, "");
    if (open && joins) {
      const plus = open.text.endsWith("+");
      open.text = open.text.slice(0, -1) + (plus ? clean.replace(/^\s+/, "") : clean);
      open.last = at;
      open.quoted = read.quoted;
    } else {
      if (open) out.push({ at: open.at, text: open.text });
      open = { at, text: clean, last: at, quoted: read.quoted };
    }
    if (!/[-+]$/.test(open.text)) {
      out.push({ at: open.at, text: open.text });
      open = null;
    }
  }
  if (open) out.push({ at: open.at, text: open.text });
  return out;
}

function collectInstream(
  lines: string[],
  start: number,
  opts: { dlm: string; stopAtSlashes: boolean },
  record: (n: number) => string,
): { instream: JclInstream; next: number } {
  const kept: string[] = [];
  const programLines: Array<{ at: number; text: string }> = [];
  // The records of the TSO command being read: past the excerpt, a command that starts a
  // program keeps its records, continuation ones too.
  let command: Array<{ at: number; text: string }> = [];
  const endCommand = (): void => {
    const past = command.filter((r) => r.at >= INSTREAM_KEEP_LINES);
    if (past.length > 0 && tsoCommands(command).some((c) => runProgram(c.text) !== undefined)) programLines.push(...past);
    command = [];
  };
  let total = 0;
  let j = start;
  for (; j < lines.length; j++) {
    const raw = lines[j] ?? "";
    if (raw.startsWith(opts.dlm)) {
      j++; // the delimiter ends the data and is not part of it
      break;
    }
    if (opts.stopAtSlashes && raw.startsWith("//")) break;
    total++;
    const text = record(j).replace(/ +$/, "");
    if (kept.length < INSTREAM_KEEP_LINES) kept.push(text);
    command.push({ at: total - 1, text });
    if (!continues(text)) endCommand();
  }
  endCommand();
  return { instream: { lines: kept, total, ...(programLines.length > 0 ? { programLines } : {}) }, next: j };
}

// ---------------------------------------------------------------------------
// Operands
// ---------------------------------------------------------------------------

/** Split on commas that are not inside quotes or parentheses. */
export function splitOperands(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let current = "";
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (c === "'") {
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (c === "(") depth++;
      else if (c === ")") depth = Math.max(0, depth - 1);
      else if (c === "," && depth === 0) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += c;
  }
  if (current !== "" || parts.length > 0) parts.push(current);
  return parts;
}

export interface ParsedOperands {
  /** Positional operands, in order (an omitted one is "") */
  positional: string[];
  /** Keyword operands; the key is upper case and may carry `.procstep` */
  keywords: Record<string, string>;
  /** Keyword order as written */
  order: string[];
}

const KEY_RE = /^([A-Z@#$][A-Z0-9@#$]*(?:\.[A-Z@#$][A-Z0-9@#$]*)?)=(.*)$/is;

export function parseOperands(text: string): ParsedOperands {
  const result: ParsedOperands = { positional: [], keywords: {}, order: [] };
  if (text.trim() === "") return result;
  let sawKeyword = false;
  for (const part of splitOperands(text)) {
    const m = part.match(KEY_RE);
    if (m) {
      sawKeyword = true;
      const key = m[1]!.toUpperCase();
      if (!(key in result.keywords)) result.order.push(key);
      result.keywords[key] = m[2]!;
    } else if (!sawKeyword) {
      result.positional.push(part);
    } else if (part.trim() !== "") {
      // A positional value after keywords: keep it so nothing is lost.
      result.positional.push(part);
    }
  }
  return result;
}

/** `(A,B,(C,D))` → ["A", "B", "(C,D)"]; a value without parentheses → [value]. */
export function subparameters(value: string): string[] {
  const v = value.trim();
  if (v.startsWith("(") && v.endsWith(")") && matchingParen(v, 0) === v.length - 1) {
    return splitOperands(v.slice(1, -1));
  }
  return [v];
}

function matchingParen(s: string, open: number): number {
  let depth = 0;
  let inQuote = false;
  for (let k = open; k < s.length; k++) {
    const c = s[k];
    if (c === "'") inQuote = !inQuote;
    else if (!inQuote && c === "(") depth++;
    else if (!inQuote && c === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

/** 'O''BRIEN' → O'BRIEN; values without quotes are returned as they are. */
export function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'");
  }
  return v;
}
