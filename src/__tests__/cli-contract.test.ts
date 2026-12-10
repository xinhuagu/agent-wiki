/**
 * The CLI as an agent runs it: one process per call (docs/skill-first-plan.md, P1).
 *
 *   P1-a  a command finds its knowledge base the same way every time, and refuses when
 *         there is none. It never makes one out of the current directory.
 *   P1-b  processes that write at the same time take turns: no page is lost from the log,
 *         the folder index or the write log.
 *   P1-c  the result on stdout and nothing else there; an error as one line on stderr;
 *         exit 0 done, 1 the tool failed, 2 the command was wrong. Arguments also from a
 *         file or stdin, so that a page needs no shell quoting.
 *   P1-d  an image in raw/ comes back as its metadata and the path of the file.
 *   P1-e  `tools` and `help <tool>` say what the tools are, from the definitions.
 *
 * These run the built CLI (dist/cli.js); `npm test` builds it first.
 */

import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { acquireWriteLock, lockPath } from "../write-lock.js";

const CLI = resolve("dist", "cli.js");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "cli-contract-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Every test here starts processes, some of them fifteen one after another. Each takes a
// few hundred milliseconds, more on a busy machine, so the default of 5 s is too little.
vi.setConfig({ testTimeout: 120_000 });

beforeAll(() => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing. Build first: npm run build`);
});

interface Run { code: number; stdout: string; stderr: string }

/** An environment that names no knowledge base, with a user config directory of its own. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(tmp, "user-config"), ...extra };
  for (const name of ["AGENT_WIKI_PATH", "AGENT_WIKI_WORKSPACE", "AGENT_WIKI_LOCK_TIMEOUT_MS"]) {
    if (!(name in extra)) delete env[name];
  }
  return env;
}

function run(cwd: string, args: string[], env: Record<string, string> = {}, stdin?: string): Promise<Run> {
  return new Promise((done) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd, env: cleanEnv(env), maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      done({ code, stdout, stderr });
    });
    // Always closed: a command that reads stdin must not wait on the test runner's.
    child.stdin!.end(stdin ?? "");
  });
}

let n = 0;
function dir(name: string): string {
  const d = join(tmp, `${name}-${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
}
async function kb(name: string): Promise<string> {
  const d = join(tmp, `${name}-${n++}`);
  const made = await run(tmp, ["init", d]);
  expect(made.code).toBe(0);
  return d;
}
const write = (page: string, body: string) => ["call", "wiki_write", JSON.stringify({ page, content: `# ${page}\n\n${body}` })];

describe("P1-a: which knowledge base", () => {
  it("a write in a directory that is not a knowledge base exits non-zero and leaves it empty", async () => {
    const empty = dir("empty");
    const r = await run(empty, write("note.md", "Text."));
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^Error: No knowledge base found/);
    expect(r.stderr).toContain("agent-wiki use <path>");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(readdirSync(empty)).toEqual([]);
  });

  it("every command that works on a knowledge base refuses the same way, and writes nothing", async () => {
    const empty = dir("empty");
    const commands = [
      ["search", "anything"], ["list"], ["raw-list"], ["raw-add", "notes.md"], ["raw-refresh"], ["raw-verify"],
      ["lint"], ["status"], ["worklist"], ["verify", "a.md", "--by", "human:ana"],
      ["import", "bundle"], ["export", "--out", "out"],
      ["call", "wiki_search", '{"query":"anything"}'], ["call", "wiki_admin", '{"action":"rebuild"}'],
    ];
    for (const args of commands) {
      const r = await run(empty, args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr, args.join(" ")).toMatch(/^Error: No knowledge base found/);
    }
    expect(readdirSync(empty)).toEqual([]);
  });

  it("a path that is not a knowledge base is refused whether it comes from -w or AGENT_WIKI_PATH", async () => {
    const empty = dir("empty");
    const around = await kb("around");
    const byFlag = await run(around, ["list", "-w", empty]);
    expect(byFlag.code).toBe(2);
    expect(byFlag.stderr).toContain(`No knowledge base at ${empty} (from -w)`);
    const byEnv = await run(around, ["list"], { AGENT_WIKI_PATH: empty });
    expect(byEnv.code).toBe(2);
    expect(byEnv.stderr).toContain(`No knowledge base at ${empty} (from AGENT_WIKI_PATH)`);
    expect(readdirSync(empty)).toEqual([]);
  });

  it("each source wins over the ones after it: -w, AGENT_WIKI_PATH, the directory around, the saved default", async () => {
    const config = dir("config");
    const [flag, fromEnv, around, saved] = [await kb("flag"), await kb("env"), await kb("around"), await kb("saved")];
    const elsewhere = dir("elsewhere");
    const env = { XDG_CONFIG_HOME: config };

    // A page in each, so that `list` shows which one a command worked on.
    for (const d of [flag, fromEnv, around, saved]) {
      expect((await run(d, write("where.md", d), env)).code).toBe(0);
    }
    const saveIt = await run(elsewhere, ["use", saved], env);
    expect(saveIt.code).toBe(0);
    expect(saveIt.stdout).toContain(`Default knowledge base: ${saved}`);

    const all = [flag, fromEnv, around, saved];
    /** Which of the four a read of the page came from. */
    const which = async (cwd: string, args: string[], extra: Record<string, string> = {}) => {
      const r = await run(cwd, ["call", "wiki_read", '{"page":"where.md"}', ...args], { ...env, ...extra });
      expect(r.code).toBe(0);
      const from = all.filter((d) => r.stdout.includes(d));
      expect(from).toHaveLength(1);
      return from[0];
    };
    expect(await which(around, ["-w", flag], { AGENT_WIKI_PATH: fromEnv })).toBe(flag);
    expect(await which(around, [], { AGENT_WIKI_PATH: fromEnv })).toBe(fromEnv);
    expect(await which(join(around, "wiki"), [])).toBe(around);
    expect(await which(elsewhere, [])).toBe(saved);

    // `use` with no path says which, and why.
    const shown = JSON.parse((await run(join(around, "wiki"), ["--json", "use"], env)).stdout);
    expect(shown).toMatchObject({ root: around, source: "found", default: saved });

    const cleared = await run(elsewhere, ["use", "--clear"], env);
    expect(cleared.stdout).toContain(saved);
    expect((await run(elsewhere, ["list"], env)).code).toBe(2);
  });

  it("use refuses a directory that is not a knowledge base, and init still works anywhere", async () => {
    const config = dir("config");
    const empty = dir("empty");
    const r = await run(empty, ["use", "."], { XDG_CONFIG_HOME: config });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("is not a knowledge base");
    expect(readdirSync(config)).toEqual([]);

    expect((await run(empty, ["init", "."])).code).toBe(0);
    expect((await run(empty, ["use", "."], { XDG_CONFIG_HOME: config })).code).toBe(0);
    expect((await run(empty, ["status"])).code).toBe(0);
  });
});

describe("P1-b: one writer at a time", () => {
  const ROUNDS = 10;
  const WRITERS = 30;

  it(`${WRITERS} processes writing at once, ${ROUNDS} times: every page is in the log, the folder index and the write log`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const base = await kb("parallel");
      const pages = Array.from({ length: WRITERS }, (_, i) => `storage/p${i + 1}.md`);
      const results = await Promise.all(pages.map((page, i) => run(base, write(page, `Body ${i + 1}.`))));
      expect(results.filter((r) => r.code !== 0).map((r) => r.stderr), `round ${round}`).toEqual([]);

      const slugs = pages.map((p) => p.replace(/\.md$/, ""));
      const folderIndex = readFileSync(join(base, "wiki", "storage", "index.md"), "utf-8");
      const log = readFileSync(join(base, "wiki", "log.md"), "utf-8");
      const writeLog = readFileSync(join(base, ".agent-wiki", "evidence-write-log.jsonl"), "utf-8").trim().split("\n");
      for (const slug of slugs) {
        expect(existsSync(join(base, "wiki", `${slug}.md`)), `round ${round}: ${slug}.md`).toBe(true);
        expect(folderIndex, `round ${round}: folder index`).toContain(`[[${slug}]]`);
        expect(log, `round ${round}: log`).toMatch(new RegExp(`${slug}\\.md\\b`));
      }
      expect(folderIndex).toContain(`_${WRITERS} pages_`);
      expect(writeLog, `round ${round}: write log`).toHaveLength(WRITERS);
      for (const line of writeLog) expect(() => JSON.parse(line)).not.toThrow();
      expect(readFileSync(join(base, "wiki", "index.md"), "utf-8")).toContain("storage");

      // What the next reader sees: all of them, and no lock left behind.
      const listed = JSON.parse((await run(base, ["--json", "list"])).stdout) as { pages: string[] };
      for (const page of pages) expect(listed.pages, `round ${round}: list`).toContain(page);
      expect(existsSync(lockPath(base))).toBe(false);
    }
  }, 600_000);

  // The race that shows most readily without the lock: each process looks for the next free
  // version name and then writes it. Unlocked, several pick the same name and all but one
  // are refused (5 or 6 of 20 when this was measured).
  it("20 processes adding a newer copy of the same source at once: 20 versions, none refused", async () => {
    const base = await kb("versions");
    const copies = Array.from({ length: 20 }, (_, i) => {
      const from = join(base, "inbox", String(i + 1));
      mkdirSync(from, { recursive: true });
      writeFileSync(join(from, "schedule.md"), `# Schedule\n\nCopy ${i + 1}. The job starts at 01:${String(i).padStart(2, "0")} UTC.\n`);
      return join(from, "schedule.md");
    });
    const results = await Promise.all(copies.map((file) => run(base, ["raw-add", file])));
    expect(results.filter((r) => r.code !== 0).map((r) => r.stderr)).toEqual([]);

    const expected = ["schedule.md", ...Array.from({ length: 19 }, (_, i) => `schedule_v${i + 2}.md`)].sort();
    const listed = JSON.parse((await run(base, ["--json", "raw-list"])).stdout) as { documents: Array<{ path: string }> };
    expect(listed.documents.map((d) => d.path).sort()).toEqual(expected);
    // Each copy is there once: no version was written over by another.
    const bodies = expected.map((name) => readFileSync(join(base, "raw", name), "utf-8"));
    expect(new Set(bodies).size).toBe(20);
    const verified = JSON.parse((await run(base, ["--json", "raw-verify"])).stdout) as { ok: number; corrupted: number; missingMeta: number };
    expect(verified).toMatchObject({ ok: 20, corrupted: 0, missingMeta: 0 });
  }, 120_000);

  it("a write waits while another process holds the lock, and goes through when it is released", async () => {
    const base = await kb("waits");
    const release = await acquireWriteLock(base, { what: "a long import" });
    let finished = false;
    const pending = run(base, write("late.md", "Written after the wait.")).then((r) => { finished = true; return r; });
    await new Promise((r) => setTimeout(r, 1500));
    expect(finished).toBe(false);
    expect(existsSync(join(base, "wiki", "late.md"))).toBe(false);
    release();
    const r = await pending;
    expect(r.code).toBe(0);
    expect(existsSync(join(base, "wiki", "late.md"))).toBe(true);
  }, 60_000);

  it("a write that cannot get the lock in time fails with exit 1 and says who holds it; a read does not wait", async () => {
    const base = await kb("held");
    expect((await run(base, write("first.md", "Here before."))).code).toBe(0);
    const release = await acquireWriteLock(base, { what: "a long import" });
    try {
      const r = await run(base, write("blocked.md", "Never written."), { AGENT_WIKI_LOCK_TIMEOUT_MS: "300" });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`agent-wiki process ${process.pid}, running a long import`);
      expect(r.stderr).toContain(lockPath(base));
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
      expect(existsSync(join(base, "wiki", "blocked.md"))).toBe(false);

      const read = await run(base, ["call", "wiki_read", '{"page":"first.md"}'], { AGENT_WIKI_LOCK_TIMEOUT_MS: "300" });
      expect(read.code).toBe(0);
    } finally {
      release();
    }
  }, 60_000);

  it("a lock left by a process that was killed does not block the next write", async () => {
    const base = await kb("killed");
    // A process that takes the lock and dies without releasing it.
    const holder = `import(${JSON.stringify(new URL(`file://${resolve("dist", "write-lock.js")}`).href)}).then(async (m) => { await m.acquireWriteLock(${JSON.stringify(base)}); process.kill(process.pid, "SIGKILL"); });`;
    await new Promise<void>((done) => execFile(process.execPath, ["-e", holder], () => done()));
    expect(existsSync(lockPath(base))).toBe(true);

    const r = await run(base, write("after.md", "Written after the crash."), { AGENT_WIKI_LOCK_TIMEOUT_MS: "5000" });
    expect(r.code).toBe(0);
    expect(existsSync(join(base, "wiki", "after.md"))).toBe(true);
    expect(existsSync(lockPath(base))).toBe(false);
  }, 60_000);
});

describe("P1-c: arguments, output and exit codes", () => {
  const oneErrorLine = (r: Run) => {
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toMatch(/^Error: /);
  };

  it("exit 0: the result is on stdout, as JSON, and stderr is empty", async () => {
    const base = await kb("ok");
    const r = await run(base, write("a.md", "Text."));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, page: "a.md" });
    expect(r.stderr).toBe("");

    const search = await run(base, ["call", "wiki_search", '{"query":"text"}']);
    expect(search.code).toBe(0);
    expect(JSON.parse(search.stdout).results[0].path).toBe("a.md");
    expect(search.stderr).toBe("");
  });

  it("exit 1: the tool refused; one line on stderr, nothing on stdout", async () => {
    const base = await kb("failed");
    const r = await run(base, ["call", "wiki_read", '{"page":"missing.md"}']);
    expect(r.code).toBe(1);
    oneErrorLine(r);
    expect(r.stderr).toContain("No page missing.md");
  });

  it("exit 2: bad JSON, with one line that says what to give and no stack trace", async () => {
    const base = await kb("usage");
    const r = await run(base, ["call", "wiki_write", '{"page": "a.md", "content": "it\'s']);
    expect(r.code).toBe(2);
    oneErrorLine(r);
    expect(r.stderr).toContain("not valid JSON");
    expect(r.stderr).toContain("--args-file <path>");
    expect(r.stderr).not.toMatch(/\bat \S+ \(/);
    expect(existsSync(join(base, "wiki", "a.md"))).toBe(false);
  });

  it("exit 2: every other way a call can be wrong, and nothing is written", async () => {
    const base = await kb("usage");
    const wrong: Array<[string[], RegExp, string?]> = [
      [["call", "wiki_serch", '{"query":"x"}'], /Unknown tool: wiki_serch/],
      [["call", "wiki_write", '{"page":"a.md"}'], /wiki_write needs "content"/],
      [["call", "wiki_write", "[]"], /an array, not an object/],
      [["call", "wiki_write", "{}", "--args-file", "x.json"], /given twice/],
      [["call", "wiki_write", "--args-file", "none.json"], /no such file/],
      [["call", "wiki_write", "-"], /stdin: it is empty/, ""],
      [["call", "wiki_write", "-"], /not valid JSON/, "{nope"],
    ];
    for (const [args, message, stdin] of wrong) {
      const r = await run(base, args, {}, stdin);
      expect(r.code, args.join(" ")).toBe(2);
      oneErrorLine(r);
      expect(r.stderr, args.join(" ")).toMatch(message);
    }
    // What commander itself refuses.
    for (const args of [["search"], ["serch", "x"], ["list", "--no-such-option"], ["install", "emacs"]]) {
      const r = await run(base, args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stdout).toBe("");
    }
    expect(readdirSync(join(base, "wiki")).sort()).toEqual(["index.md", "log.md", "timeline.md"]);
  });

  it("--help and --version exit 0", async () => {
    const base = dir("help");
    for (const args of [["--help"], ["--version"], ["call", "--help"]]) {
      const r = await run(base, args);
      expect(r.code, args.join(" ")).toBe(0);
      expect(r.stdout).not.toBe("");
    }
  });

  it("a page with quotes, backslashes, CJK text and 200 KB of content goes in through stdin and --args-file and comes back the same", async () => {
    const base = await kb("roundtrip");
    const tricky = [
      `He said "it's \`fine\`", then 'left'. $HOME is not expanded; neither is %PATH% or !history.`,
      "A Windows path: C:\\Users\\ana\\notes\\new.md, a regex: ^\\d+\\.\\d+$, and a lone backslash \\ at the end \\",
      "中文、日本語、한국어。全角：（括弧）「引用」。Emoji: 🗂️ ✅. Zero-width: a\u200bb.",
      "A tab\there, a trailing space \nand <tags> & ampersands; -- dashes; a line that starts with -w",
    ].join("\n\n");
    const filler = Array.from({ length: 2600 }, (_, i) => `Line ${i}: the quick brown fox, 快速的棕色狐狸, jumps over "the" lazy dog \\ ${i}.`).join("\n");
    const content = `# Round trip\n\n${tricky}\n\n${filler}\n`;
    expect(Buffer.byteLength(content)).toBeGreaterThan(200 * 1024);

    const viaStdin = await run(base, ["call", "wiki_write", "-"], {}, JSON.stringify({ page: "stdin.md", content }));
    expect(viaStdin.stderr).toBe("");
    expect(viaStdin.code).toBe(0);

    const argsFile = join(base, "page.json");
    writeFileSync(argsFile, JSON.stringify({ page: "file.md", content }));
    const viaFile = await run(base, ["call", "wiki_write", "--args-file", argsFile]);
    expect(viaFile.stderr).toBe("");
    expect(viaFile.code).toBe(0);

    // On disk the body is the text that went in, after the frontmatter.
    for (const page of ["stdin.md", "file.md"]) {
      expect(readFileSync(join(base, "wiki", page), "utf-8").endsWith(content), page).toBe(true);
    }

    // And back out through the CLI. wiki_read gives a long page in parts, so this reads a
    // page that holds the awkward text alone; its arguments go in through stdin too.
    const small = await run(base, ["call", "wiki_write", "-"], {}, JSON.stringify({ page: "tricky.md", content: `# Tricky\n\n${tricky}\n` }));
    expect(small.code).toBe(0);
    const read = await run(base, ["call", "wiki_read", "-"], {}, JSON.stringify({ page: "tricky.md" }));
    expect(read.code).toBe(0);
    expect(read.stdout).toContain(tricky);
  });

  it("init says what it made on stdout", async () => {
    const target = join(tmp, `init-${n++}`);
    const r = await run(tmp, ["init", target]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Knowledge base initialized");
    expect(r.stderr).toBe("");
    const again = await run(tmp, ["init", target]);
    expect(again.code).toBe(1);
    oneErrorLine(again);
  });
});

describe("P1-d: an image", () => {
  // A 1x1 PNG.
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

  it("raw_read prints its metadata and the absolute path of the file, which is there", async () => {
    const base = await kb("image");
    const source = join(base, "diagram.png");
    writeFileSync(source, PNG);
    const added = await run(base, ["call", "raw_ingest", JSON.stringify({ mode: "add", filename: "diagrams/flow.png", source_path: source })]);
    expect(added.code).toBe(0);
    expect(added.stderr).toBe("");
    const addedFile = (JSON.parse(added.stdout) as { file: string }).file;
    expect(addedFile).toBe(join(base, "raw", "diagrams", "flow.png"));

    {
      const r = await run(base, ["call", "raw_read", JSON.stringify({ filename: "diagrams/flow.png" })]);
      expect(r.code).toBe(0);
      expect(r.stderr).toBe("");
      const out = JSON.parse(r.stdout) as { binary: boolean; file: string; meta: { mimeType: string; path: string } };
      expect(out).toMatchObject({ binary: true, meta: { mimeType: "image/png", path: "diagrams/flow.png" } });
      expect(out.file).toBe(join(base, "raw", "diagrams", "flow.png"));
      expect(readFileSync(out.file).equals(PNG)).toBe(true);
      // The picture itself is not printed.
      expect(r.stdout).not.toContain(PNG.toString("base64"));
    }
  });

  it("a text file has no file path in its result: its content is there", async () => {
    const base = await kb("text");
    expect((await run(base, ["call", "raw_ingest", '{"mode":"add","filename":"notes.md","content":"# Notes"}'])).code).toBe(0);
    const out = JSON.parse((await run(base, ["call", "raw_read", '{"filename":"notes.md"}'])).stdout) as Record<string, unknown>;
    expect(out.content).toBe("# Notes");
    expect(out).not.toHaveProperty("file");
  });
});

describe("P1-e: what the tools are", () => {
  it("tools lists every tool outside a knowledge base, and the knowledge base's own inside one", async () => {
    const outside = await run(dir("outside"), ["tools"]);
    expect(outside.code).toBe(0);
    expect(outside.stdout).toMatch(/^16 tools\./);
    expect(outside.stdout).toMatch(/^  code_parse +Parse a source file/m);

    const base = await kb("tools");
    const inside = await run(base, ["tools"]);
    expect(inside.stdout).toMatch(/^14 tools\./);
    expect(inside.stdout).not.toMatch(/^  code_parse/m);
    expect(inside.stdout).toContain("plugins: [cobol, jcl]");

    const withPlugins = await run(base, ["tools"], { AGENT_WIKI_PLUGINS: "cobol" });
    expect(withPlugins.stdout).toMatch(/^16 tools\./);
  });

  it("tools --json is the definitions, and help <tool> --json one of them", async () => {
    const base = await kb("tools");
    const list = JSON.parse((await run(base, ["--json", "tools"])).stdout) as { count: number; tools: Array<{ name: string; inputSchema: { required?: string[] } }> };
    expect(list.count).toBe(14);
    expect(list.tools.find((t) => t.name === "wiki_write")!.inputSchema.required).toEqual(["page", "content"]);
    const one = JSON.parse((await run(base, ["--json", "help", "wiki_write"])).stdout) as { name: string };
    expect(one.name).toBe("wiki_write");
  });

  it("help <tool> shows its arguments; help <command> the command; anything else exits 2", async () => {
    const where = dir("help");
    const tool = await run(where, ["help", "wiki_search"]);
    expect(tool.code).toBe(0);
    expect(tool.stdout).toContain("  query  (string, required)");
    expect(tool.stdout).toContain(`agent-wiki call wiki_search '{"query":"..."}'`);

    const code = await run(where, ["help", "code_query"]);
    expect(code.code).toBe(0);
    expect(code.stdout).toContain("query_type");

    const command = await run(where, ["help", "raw-add"]);
    expect(command.code).toBe(0);
    expect(command.stdout).toContain("Usage: agent-wiki raw-add");

    const all = await run(where, ["help"]);
    expect(all.code).toBe(0);
    expect(all.stdout).toContain("Usage: agent-wiki");

    const none = await run(where, ["help", "wiki_serch"]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('No tool or command named "wiki_serch"');
  });

  it("an unknown tool in a call says where the list is", async () => {
    const base = await kb("unknown");
    const r = await run(base, ["call", "wiki_serch"]);
    expect(r.code).toBe(2);
    expect(r.stderr.trim()).toBe("Error: Unknown tool: wiki_serch. agent-wiki tools lists the tools.");
  });

  it("tools --markdown prints the reference the skill ships", async () => {
    const r = await run(dir("markdown"), ["tools", "--markdown"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(readFileSync(resolve("skills", "agent-wiki", "references", "tools.md"), "utf-8"));
  });
});
