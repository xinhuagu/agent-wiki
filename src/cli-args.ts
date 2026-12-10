/**
 * The arguments of `agent-wiki call`, and what a command exits with
 * (docs/skill-first-plan.md, P1-c).
 *
 * A tool's arguments are one JSON object. On the command line that is a string the shell
 * has to pass through unharmed, which it does not do for a page of text: quotes and
 * backslashes need escaping in bash, and cmd and PowerShell each mangle them their own
 * way. So the object can also come from a file, or from stdin:
 *
 *   agent-wiki call wiki_search '{"query":"snapshots"}'
 *   agent-wiki call wiki_write --args-file page.json
 *   agent-wiki call wiki_write - < page.json
 *
 * The contract every command keeps:
 *   - the result goes to stdout, and nothing else does;
 *   - everything said about the run goes to stderr, an error as one line, `Error: ...`;
 *   - exit 0: done. Exit 1: the knowledge base or the tool refused or failed.
 *     Exit 2: the command itself was wrong (arguments, JSON, no knowledge base, unknown
 *     tool), and nothing was done.
 */

import { readFileSync } from "node:fs";

export const EXIT_OK = 0;
/** The tool, or the knowledge base, refused or failed. */
export const EXIT_FAILED = 1;
/** The command line was wrong; nothing was done. */
export const EXIT_USAGE = 2;

/** The command as given cannot be run. The CLI prints the message and exits 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

const HOW =
  "Give the arguments as one JSON object: on the command line, in a file with --args-file <path>, or on stdin with -.";

export interface ToolArgsInput {
  /** The positional argument: a JSON string, or "-" for stdin. */
  inline?: string;
  /** `--args-file <path>`: a file that holds the JSON, or "-" for stdin. */
  argsFile?: string;
  /** Reads all of stdin. Replaced in tests. */
  readStdin?: () => Promise<Buffer>;
  /** Whether stdin is a terminal: then there is nothing to read from it. */
  stdinIsTTY?: boolean;
}

/** Text from bytes as editors and shells write them: UTF-8, with or without a byte order
 *  mark, or UTF-16 with one (what PowerShell's `>` writes). */
export function decodeText(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2));
    if (body.length % 2 === 0) body.swap16();
    return body.toString("utf16le");
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString("utf-8");
  return bytes.toString("utf-8");
}

/** All of stdin. Read as a stream: a synchronous read of a pipe fails (EAGAIN) when the
 *  writer has not written yet, which is the usual case for a large page. */
async function readAllStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer);
  return Buffer.concat(chunks);
}

/** One line on why JSON.parse refused, without the excerpt of the input newer Node versions append. */
function parseFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split("\n")[0]!.replace(/,? ?"[^"]*"\.\.\. is not valid JSON$/, "").replace(/ is not valid JSON$/, "");
}

/**
 * The arguments of a tool call as an object. With no source at all: no arguments, `{}`.
 * Throws UsageError for two sources at once, a file that cannot be read, an empty or
 * missing stdin, text that is not JSON, and JSON that is not an object.
 */
export async function readToolArgs(input: ToolArgsInput): Promise<Record<string, unknown>> {
  const { inline, argsFile } = input;
  if (inline !== undefined && argsFile !== undefined) {
    throw new UsageError(`Arguments were given twice: on the command line and with --args-file. ${HOW}`);
  }
  if (inline === undefined && argsFile === undefined) return {};

  let text: string;
  let from: string;
  if (inline === "-" || argsFile === "-") {
    from = "stdin";
    if (input.stdinIsTTY ?? process.stdin.isTTY === true) {
      throw new UsageError("Nothing to read on stdin: it is a terminal. Pipe the JSON in, or use --args-file <path>.");
    }
    try {
      text = decodeText(await (input.readStdin ?? readAllStdin)());
    } catch (err) {
      throw new UsageError(`Cannot read stdin: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (argsFile !== undefined) {
    from = argsFile;
    try {
      text = decodeText(readFileSync(argsFile));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new UsageError(
        code === "ENOENT" ? `Cannot read --args-file ${argsFile}: no such file.`
          : `Cannot read --args-file ${argsFile}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    from = "the command line";
    text = inline!;
  }

  if (text.trim() === "") throw new UsageError(`No arguments on ${from}: it is empty. ${HOW}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new UsageError(`The arguments on ${from} are not valid JSON: ${parseFailure(err)}. ${HOW}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const what = parsed === null ? "null" : Array.isArray(parsed) ? "an array" : `a ${typeof parsed}`;
    throw new UsageError(`The arguments on ${from} are ${what}, not an object. ${HOW}`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Refuse a call that lacks an argument the tool's schema requires, before anything runs:
 * an MCP client checks this against the schema, and the CLI has to do it itself.
 */
export function checkRequired(tool: string, required: readonly string[] | undefined, args: Record<string, unknown>): void {
  const missing = (required ?? []).filter((name) => args[name] === undefined || args[name] === null);
  if (missing.length === 0) return;
  const quoted = (names: readonly string[]) => names.map((n) => `"${n}"`).join(", ");
  throw new UsageError(
    `${tool} needs ${quoted(missing)}, which the arguments do not have. Its required arguments: ${quoted(required!)}.`,
  );
}

/** The exit code for an error a command ended with. */
export function exitCodeFor(err: unknown): number {
  if (err instanceof UsageError) return EXIT_USAGE;
  if (err instanceof Error && (err.name === "NoKnowledgeBaseError" || /^Unknown tool: /.test(err.message))) return EXIT_USAGE;
  return EXIT_FAILED;
}

/** An error as the one line a command prints for it. */
export function errorLine(err: unknown): string {
  let message = err instanceof Error ? err.message : String(err);
  if (/^Unknown tool: \S+$/.test(message)) message += ". agent-wiki tools lists the tools.";
  return `Error: ${message.replace(/\s*\n\s*/g, " ").trim()}`;
}
