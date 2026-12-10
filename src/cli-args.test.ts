/**
 * The arguments of `agent-wiki call` and the exit code of an error
 * (docs/skill-first-plan.md, P1-c).
 */

import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkRequired, decodeText, errorLine, exitCodeFor, readToolArgs, UsageError } from "./cli-args.js";
import { NoKnowledgeBaseError } from "./kb-resolve.js";

const tmp = mkdtempSync(join(tmpdir(), "cli-args-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const stdin = (text: string | Buffer) => ({ readStdin: async () => (typeof text === "string" ? Buffer.from(text) : text), stdinIsTTY: false });
function file(name: string, bytes: string | Buffer): string {
  const path = join(tmp, name);
  writeFileSync(path, bytes);
  return path;
}

describe("readToolArgs", () => {
  it("with nothing given: no arguments", async () => {
    expect(await readToolArgs({})).toEqual({});
  });

  it("reads the same object from the command line, a file and stdin", async () => {
    const args = { page: "a.md", content: "# A\n\n\"quoted\" and \\ and 中文" };
    const json = JSON.stringify(args);
    expect(await readToolArgs({ inline: json })).toEqual(args);
    expect(await readToolArgs({ argsFile: file("args.json", json) })).toEqual(args);
    expect(await readToolArgs({ inline: "-", ...stdin(json) })).toEqual(args);
    expect(await readToolArgs({ argsFile: "-", ...stdin(json) })).toEqual(args);
  });

  it("reads a file with a byte order mark, and one in UTF-16 as PowerShell writes it", async () => {
    const args = { query: "Zürich 中文" };
    const json = JSON.stringify(args);
    expect(await readToolArgs({ argsFile: file("bom.json", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)])) })).toEqual(args);
    expect(await readToolArgs({ argsFile: file("utf16le.json", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, "utf16le")])) })).toEqual(args);
    const be = Buffer.from(json, "utf16le").swap16();
    expect(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), be]))).toBe(json);
  });

  it("refuses text that is not JSON, in one line that says where it came from and what to give", async () => {
    for (const [input, from] of [
      [{ inline: "{bad" }, "the command line"],
      [{ inline: "-", ...stdin('{"a": tru') }, "stdin"],
      [{ argsFile: file("bad.json", "{'page': 'a'}") }, file("bad.json", "{'page': 'a'}")],
    ] as const) {
      let err: unknown;
      try { await readToolArgs(input); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(UsageError);
      const message = (err as Error).message;
      expect(message).toContain(`The arguments on ${from} are not valid JSON`);
      expect(message).toContain("--args-file <path>");
      expect(message).not.toContain("\n");
    }
  });

  it("refuses JSON that is not an object", async () => {
    await expect(readToolArgs({ inline: "[1, 2]" })).rejects.toThrow(/are an array, not an object/);
    await expect(readToolArgs({ inline: '"text"' })).rejects.toThrow(/are a string, not an object/);
    await expect(readToolArgs({ inline: "null" })).rejects.toThrow(/are null, not an object/);
    await expect(readToolArgs({ inline: "3" })).rejects.toThrow(/are a number, not an object/);
  });

  it("refuses arguments given twice, an empty source, a missing file and a terminal for stdin", async () => {
    await expect(readToolArgs({ inline: "{}", argsFile: "x.json" })).rejects.toThrow(/given twice/);
    await expect(readToolArgs({ inline: "-", ...stdin("  \n") })).rejects.toThrow(/No arguments on stdin: it is empty/);
    await expect(readToolArgs({ inline: "" })).rejects.toThrow(/No arguments on the command line/);
    await expect(readToolArgs({ argsFile: join(tmp, "none.json") })).rejects.toThrow(/no such file/);
    await expect(readToolArgs({ inline: "-", stdinIsTTY: true, readStdin: () => { throw new Error("must not read"); } })).rejects.toThrow(/it is a terminal/);
    for (const bad of [readToolArgs({ inline: "{}", argsFile: "x" }), readToolArgs({ argsFile: join(tmp, "none.json") })]) {
      await expect(bad).rejects.toBeInstanceOf(UsageError);
    }
  });
});

describe("checkRequired", () => {
  it("passes a call that has what the schema requires, and one for a tool with no schema here", () => {
    expect(() => checkRequired("wiki_write", ["page", "content"], { page: "a.md", content: "" })).not.toThrow();
    expect(() => checkRequired("code_parse", undefined, {})).not.toThrow();
  });

  it("names what is missing and what is required", () => {
    let err: unknown;
    try { checkRequired("wiki_write", ["page", "content"], { page: "a.md" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toBe('wiki_write needs "content", which the arguments do not have. Its required arguments: "page", "content".');
  });
});

describe("exit codes", () => {
  it("2 for a command that was wrong, 1 for one that failed", () => {
    expect(exitCodeFor(new UsageError("bad JSON"))).toBe(2);
    expect(exitCodeFor(new NoKnowledgeBaseError("none", "none"))).toBe(2);
    expect(exitCodeFor(new Error("Unknown tool: wiki_serch"))).toBe(2);
    expect(exitCodeFor(new Error("No page missing.md in wiki/."))).toBe(1);
    expect(exitCodeFor("a string")).toBe(1);
  });

  it("an error is one line, whatever its message", () => {
    expect(errorLine(new Error("first line\n  second line\n"))).toBe("Error: first line second line");
    expect(errorLine("text")).toBe("Error: text");
  });
});
