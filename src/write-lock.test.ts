/**
 * The write lock of a workspace (docs/skill-first-plan.md, P1-b), within one process:
 * one holder at a time, a stale lock taken over, a held one named when the wait runs out.
 * Separate processes are in src/__tests__/cli-contract.test.ts.
 */

import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { acquireWriteLock, lockPath, readLock, readWriteSeq, withWriteLock, WriteLockTimeoutError, WriteWatch } from "./write-lock.js";
import { Wiki } from "./wiki.js";
import { isWriteCall, runTool } from "./server.js";

const tmp = mkdtempSync(join(tmpdir(), "write-lock-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
const workspace = () => join(tmp, `ws-${n++}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The pid of a process that has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return child.pid;
}

/** Put a lock file in place as another process would have left it. */
function plantLock(ws: string, info: Record<string, unknown>, ageMs = 0): string {
  const path = lockPath(ws);
  mkdirSync(join(ws, ".agent-wiki"), { recursive: true });
  writeFileSync(path, JSON.stringify(info));
  if (ageMs > 0) {
    const then = new Date(Date.now() - ageMs);
    utimesSync(path, then, then);
  }
  return path;
}

describe("withWriteLock", () => {
  it("makes the lock file while it runs and removes it after, also when the work fails", async () => {
    const ws = workspace();
    await withWriteLock(ws, () => {
      expect(readLock(lockPath(ws))).toMatchObject({ pid: process.pid, host: hostname(), what: "wiki_write" });
    }, { what: "wiki_write" });
    expect(existsSync(lockPath(ws))).toBe(false);

    await expect(withWriteLock(ws, () => { throw new Error("the write failed"); })).rejects.toThrow("the write failed");
    expect(existsSync(lockPath(ws))).toBe(false);
  });

  it("lets one caller in at a time, and all of them in the end", async () => {
    const ws = workspace();
    let inside = 0, most = 0, done = 0;
    await Promise.all(Array.from({ length: 20 }, () => withWriteLock(ws, async () => {
      inside++;
      most = Math.max(most, inside);
      await sleep(5);
      inside--;
      done++;
    })));
    expect(most).toBe(1);
    expect(done).toBe(20);
    expect(existsSync(lockPath(ws))).toBe(false);
  });

  it("returns what the work returns", async () => {
    expect(await withWriteLock(workspace(), async () => 42)).toBe(42);
  });
});

describe("a lock that is held", () => {
  it("fails a waiter after the timeout, naming the holder and the lock file", async () => {
    const ws = workspace();
    // Held by this process, so the holder is alive.
    const release = await acquireWriteLock(ws, { what: "raw_ingest action:fetch" });
    try {
      let err: unknown;
      const start = Date.now();
      try { await acquireWriteLock(ws, { timeoutMs: 150 }); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(WriteLockTimeoutError);
      expect(Date.now() - start).toBeGreaterThanOrEqual(140);
      const message = (err as Error).message;
      expect(message).toContain(`process ${process.pid}`);
      expect(message).toContain("raw_ingest action:fetch");
      expect(message).toContain(lockPath(ws));
    } finally {
      release();
    }
    // Free again: the next one gets it at once.
    await withWriteLock(ws, () => undefined, { timeoutMs: 0 });
  });

  it("is waited for, and taken when the holder is done", async () => {
    const ws = workspace();
    const order: string[] = [];
    const release = await acquireWriteLock(ws);
    const second = withWriteLock(ws, () => { order.push("second"); });
    await sleep(60);
    order.push("first done");
    release();
    await second;
    expect(order).toEqual(["first done", "second"]);
  });

  it("is not removed by a release that comes after someone else took it over", async () => {
    const ws = workspace();
    const release = await acquireWriteLock(ws);
    // As if this lock had been judged stale and broken, and another process took the lock.
    rmSync(lockPath(ws));
    const other = plantLock(ws, { pid: process.pid, host: hostname(), since: new Date().toISOString(), token: "someone-else" });
    release();
    expect(readLock(other)?.token).toBe("someone-else");
  });
});

describe("a stale lock", () => {
  it("left by a process that is gone is taken over", async () => {
    const ws = workspace();
    plantLock(ws, { pid: deadPid(), host: hostname(), since: "2026-12-01T00:00:00.000Z", token: "dead" });
    let ran = false;
    await withWriteLock(ws, () => { ran = true; }, { timeoutMs: 1000 });
    expect(ran).toBe(true);
    expect(existsSync(lockPath(ws))).toBe(false);
  });

  it("from another host is taken over once it has not been touched for the stale time", async () => {
    const ws = workspace();
    const info = { pid: 1, host: "some-other-host", since: "2026-12-01T00:00:00.000Z", token: "far" };

    // Fresh: the pid cannot be checked from here, so the lock is honoured.
    plantLock(ws, info);
    await expect(acquireWriteLock(ws, { timeoutMs: 100, staleMs: 60_000 })).rejects.toThrow(/on some-other-host/);

    // Old: no holder touches it any more.
    plantLock(ws, info, 120_000);
    let ran = false;
    await withWriteLock(ws, () => { ran = true; }, { timeoutMs: 1000, staleMs: 60_000 });
    expect(ran).toBe(true);
  });

  it("that is not a lock at all (a crash while writing it) is taken over after a moment", async () => {
    const ws = workspace();
    const path = lockPath(ws);
    mkdirSync(join(ws, ".agent-wiki"), { recursive: true });
    writeFileSync(path, "");
    const then = new Date(Date.now() - 10_000);
    utimesSync(path, then, then);
    let ran = false;
    await withWriteLock(ws, () => { ran = true; }, { timeoutMs: 1000 });
    expect(ran).toBe(true);
  });

  it("is taken over by one of many waiters at a time", async () => {
    const ws = workspace();
    plantLock(ws, { pid: deadPid(), host: hostname(), since: "2026-12-01T00:00:00.000Z", token: "dead" });
    let inside = 0, most = 0, done = 0;
    await Promise.all(Array.from({ length: 10 }, () => withWriteLock(ws, async () => {
      inside++;
      most = Math.max(most, inside);
      await sleep(3);
      inside--;
      done++;
    })));
    expect(most).toBe(1);
    expect(done).toBe(10);
  });
});

describe("the count of writes", () => {
  it("goes up by one for each turn under the lock, and the holder is told both ends", async () => {
    const ws = workspace();
    expect(readWriteSeq(ws)).toBe(0);
    expect(await withWriteLock(ws, (turn) => turn)).toEqual({ previousSeq: 0, seq: 1 });
    expect(await withWriteLock(ws, (turn) => turn)).toEqual({ previousSeq: 1, seq: 2 });
    expect(readWriteSeq(ws)).toBe(2);
  });

  it("goes up when the write is done, so a reader that looked during it looks again after", async () => {
    const ws = workspace();
    const watch = new WriteWatch(ws);
    await withWriteLock(ws, async () => {
      // Another process reads while this write is under way, e.g. while it waits for a fetch.
      expect(readWriteSeq(ws)).toBe(0);
      expect(watch.othersWrote()).toBe(false);
      await sleep(5);
    });
    expect(watch.othersWrote()).toBe(true);

    // A write that failed may have changed files all the same.
    await expect(withWriteLock(ws, () => { throw new Error("failed halfway"); })).rejects.toThrow("failed halfway");
    expect(watch.othersWrote()).toBe(true);
  });

  it("tells a watcher about the writes of others, not about its own", async () => {
    const ws = workspace();
    const watch = new WriteWatch(ws);
    expect(watch.othersWrote()).toBe(false);

    // Its own write.
    await withWriteLock(ws, (turn) => { expect(watch.othersWroteBefore(turn)).toBe(false); });
    expect(watch.othersWrote()).toBe(false);

    // Someone else's, seen at the next read, once.
    await withWriteLock(ws, () => undefined);
    expect(watch.othersWrote()).toBe(true);
    expect(watch.othersWrote()).toBe(false);

    // Someone else's, seen at the next write.
    await withWriteLock(ws, () => undefined);
    await withWriteLock(ws, (turn) => { expect(watch.othersWroteBefore(turn)).toBe(true); });
    expect(watch.othersWrote()).toBe(false);
  });

  it("a server that keeps its index in memory finds a page another process wrote", async () => {
    const root = workspace();
    Wiki.init(root);
    const server = new Wiki(root);
    const watch = new WriteWatch(server.config.workspace);
    const search = async (wiki: Wiki, w?: WriteWatch) =>
      (JSON.parse((await runTool(wiki, "wiki_search", { query: "heliotrope" }, undefined, w)) as string) as { results: Array<{ path: string }> }).results.map((r) => r.path);

    await runTool(server, "wiki_write", { page: "first.md", content: "# First\n\nAbout nothing much." }, undefined, watch);
    expect(await search(server, watch)).toEqual([]); // the index is now in memory

    // Another process: a Wiki of its own on the same files.
    await runTool(new Wiki(root), "wiki_write", { page: "second.md", content: "# Second\n\nThe heliotrope valve." });

    expect(await search(server)).toEqual([]); // unwatched, the old index answers
    expect(await search(server, watch)).toEqual(["second.md"]);
  });
});

describe("which calls take the lock", () => {
  it("every tool that writes, under its public name and its older one", () => {
    const writers = [
      "raw_ingest", "raw_add", "raw_fetch", "raw_import_confluence", "raw_import_jira", "raw_refresh",
      "wiki_write", "wiki_delete", "wiki_admin", "wiki_init", "wiki_rebuild", "wiki_lint",
      "wiki_reconcile", "wiki_dispute", "wiki_verify", "wiki_import", "wiki_evidence_report",
      "knowledge_ingest", "knowledge_ingest_batch", "knowledge_digest_write", "code_parse",
    ];
    for (const name of writers) expect(isWriteCall(name, {}), name).toBe(true);
    for (const name of ["wiki_read", "wiki_search", "wiki_list", "wiki_graph", "raw_read", "raw_list", "raw_versions", "raw_coverage"]) {
      expect(isWriteCall(name, {}), name).toBe(false);
    }
  });

  it("a batch, when any of its operations writes", () => {
    expect(isWriteCall("batch", { operations: [{ tool: "wiki_read" }, { tool: "wiki_dispute" }] })).toBe(true);
    expect(isWriteCall("batch", { operations: [{ tool: "wiki_read" }, { tool: "wiki_search" }] })).toBe(false);
    expect(isWriteCall("batch", { operations: "not a list" })).toBe(false);
  });
});
