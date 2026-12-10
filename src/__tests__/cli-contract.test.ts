/**
 * The CLI as an agent runs it: one process per call (docs/skill-first-plan.md, P1).
 *
 *   P1-a  a command finds its knowledge base the same way every time, and refuses when
 *         there is none. It never makes one out of the current directory.
 *   P1-b  processes that write at the same time take turns: no page is lost from the log,
 *         the folder index or the write log.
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

function run(cwd: string, args: string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args], { cwd, env: cleanEnv(env), maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      done({ code, stdout, stderr });
    });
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
