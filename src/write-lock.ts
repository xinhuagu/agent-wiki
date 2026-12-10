/**
 * One writer at a time, across processes.
 *
 * The MCP server serializes its writes in a RequestQueue (queue.ts), which holds for one
 * process. The CLI is a new process for every call, so two agents, or one agent running
 * calls in parallel, write at the same time: each reads the index, adds its own page and
 * writes the index back, and the last one to write drops the others' pages.
 *
 * The lock is a file, `<workspace>/.agent-wiki/write.lock`, made with the exclusive flag:
 * the file system lets one process make it, and the others wait until it is gone. It holds
 * who has it (pid, host, since when), so a waiter can tell a writer that died from one that
 * is slow:
 *
 *   - same host and the pid is no longer running: the lock is stale;
 *   - not touched for `staleMs`: the lock is stale. The holder touches it every few
 *     seconds, so only a dead or frozen holder gets that old. This is the rule for a lock
 *     taken on another host, where the pid cannot be checked.
 *
 * A stale lock is removed under a second, short-lived lock (`write.lock.break`). Without
 * it, two waiters that both saw the stale lock could each remove it, the second one
 * removing the fresh lock of the first.
 *
 * A waiter that does not get the lock within `timeoutMs` fails with a message that names
 * the holder.
 */

import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";

export const LOCK_DIR = ".agent-wiki";
export const LOCK_FILE = "write.lock";
/** A count of the writes made under the lock. A process that stays (the MCP server) reads
 *  it to see that another process has written since it last looked. */
export const SEQ_FILE = "write.seq";

/** Default wait for the lock: as long as the server's queue waits for a write. */
export const DEFAULT_LOCK_TIMEOUT_MS = 120_000;
/** A lock not touched for this long has no live holder. */
export const DEFAULT_LOCK_STALE_MS = 10 * 60_000;
/** How often the holder touches its lock. */
const HEARTBEAT_MS = 5_000;
/** The break lock is held for a few file operations; one this old was left by a crash. */
const BREAK_LOCK_STALE_MS = 5_000;

export interface LockInfo {
  pid: number;
  host: string;
  /** ISO time the lock was taken. */
  since: string;
  /** Distinguishes two locks of the same pid, and this process's lock from another's. */
  token: string;
  /** What is being written, for the message a waiter gets. */
  what?: string;
}

export interface LockOptions {
  /** How long to wait for the lock. Default: AGENT_WIKI_LOCK_TIMEOUT_MS, else 120 s. */
  timeoutMs?: number;
  /** Age after which an untouched lock is stale. Default 10 min. */
  staleMs?: number;
  /** What is being written, e.g. the tool name. Shown to a waiter that times out. */
  what?: string;
}

/** The lock was not free within the timeout. */
export class WriteLockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteLockTimeoutError";
  }
}

export function lockPath(workspace: string): string {
  return join(workspace, LOCK_DIR, LOCK_FILE);
}

function timeoutFromEnv(): number {
  const n = Number(process.env.AGENT_WIKI_LOCK_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 0 && process.env.AGENT_WIKI_LOCK_TIMEOUT_MS !== "" && process.env.AGENT_WIKI_LOCK_TIMEOUT_MS !== undefined
    ? n
    : DEFAULT_LOCK_TIMEOUT_MS;
}

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** Who holds the lock, or null when the file is gone or is not (yet) readable as a lock. */
export function readLock(path: string): LockInfo | null {
  try {
    const data = JSON.parse(readFileSync(path, "utf-8")) as Partial<LockInfo>;
    if (typeof data.pid === "number" && typeof data.host === "string" && typeof data.token === "string") {
      return { pid: data.pid, host: data.host, since: String(data.since ?? ""), token: data.token, what: data.what };
    }
  } catch { /* gone, or written halfway */ }
  return null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process is there, it is another user's.
    return errno(err) === "EPERM";
  }
}

function ageMs(path: string): number | null {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** Whether the lock at `path` has no live holder. A file that is gone is not stale: it is free. */
function isStale(path: string, staleMs: number): boolean {
  const age = ageMs(path);
  if (age === null) return false;
  if (age > staleMs) return true;
  const info = readLock(path);
  // Unreadable: either being written right now, or left broken by a crash. Give a writer
  // a moment to finish before calling it broken.
  if (info === null) return age > 2_000;
  return info.host === hostname() && !pidAlive(info.pid);
}

/** Make `path` exclusively with `body`. False when it exists already. */
function createExclusive(path: string, body: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (err) {
    const code = errno(err);
    if (code === "EEXIST") return false;
    // Windows refuses with one of these while a file of that name is being deleted or is
    // open elsewhere. To the caller it is the same thing: not free yet.
    if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) return false;
    throw err;
  }
  try {
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
  return true;
}

function removeIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if (errno(err) !== "ENOENT") throw err;
  }
}

/**
 * Remove the lock if it is stale. Only the holder of the break lock looks and removes, so
 * the check and the removal are one step as far as other waiters are concerned.
 */
function breakIfStale(path: string, staleMs: number): void {
  const breakPath = `${path}.break`;
  if (!createExclusive(breakPath, String(process.pid))) {
    // Someone else is breaking it. A break lock left by a crash is removed, and the next
    // round tries again.
    const age = ageMs(breakPath);
    if (age !== null && age > BREAK_LOCK_STALE_MS) removeIfExists(breakPath);
    return;
  }
  try {
    if (isStale(path, staleMs)) removeIfExists(path);
  } finally {
    removeIfExists(breakPath);
  }
}

function describeHolder(info: LockInfo | null): string {
  if (!info) return "another agent-wiki process";
  const where = info.host === hostname() ? "" : ` on ${info.host}`;
  const what = info.what ? `, running ${info.what}` : "";
  return `agent-wiki process ${info.pid}${where}${what}, since ${info.since}`;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Locks this process holds, removed if the process exits without releasing them. */
const held = new Map<string, string>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const [path, token] of held) {
      try {
        if (readLock(path)?.token === token) unlinkSync(path);
      } catch { /* nothing more to do on the way out */ }
    }
  });
}

/**
 * Take the write lock of a workspace. Resolves to a function that releases it.
 * Prefer `withWriteLock`, which cannot forget to release.
 */
export async function acquireWriteLock(workspace: string, options: LockOptions = {}): Promise<() => void> {
  const path = lockPath(workspace);
  const timeoutMs = options.timeoutMs ?? timeoutFromEnv();
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const info: LockInfo = {
    pid: process.pid,
    host: hostname(),
    since: new Date().toISOString(),
    token: randomBytes(8).toString("hex"),
    ...(options.what ? { what: options.what } : {}),
  };
  mkdirSync(dirname(path), { recursive: true });

  const start = Date.now();
  let delay = 10;
  for (;;) {
    info.since = new Date().toISOString();
    if (createExclusive(path, JSON.stringify(info) + "\n")) break;
    if (isStale(path, staleMs)) {
      breakIfStale(path, staleMs);
      // A moment, not a spin: another waiter may be the one breaking it.
      await sleep(5);
      continue;
    }
    const waited = Date.now() - start;
    if (waited >= timeoutMs) {
      throw new WriteLockTimeoutError(
        `The knowledge base is being written by ${describeHolder(readLock(path))}. ` +
        `Waited ${Math.round(waited / 1000)} s for it to finish. Try again when it is done. ` +
        `If no such process is running, delete ${path}.`,
      );
    }
    // Jitter, so that waiters do not all come back at the same moment.
    await sleep(Math.min(delay + Math.random() * delay, Math.max(1, timeoutMs - waited)));
    delay = Math.min(delay * 1.5, 200);
  }

  held.set(path, info.token);
  installExitHook();
  // Touch the lock while it is held, so that its age says whether the holder is alive.
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch { /* the lock is gone; release finds out */ }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    held.delete(path);
    // Remove our lock only: if it was broken as stale and taken by another, leave theirs.
    // A failure to remove it must not replace the result of the write: a lock that stays
    // is taken over as stale, since its process ends or stops touching it.
    try {
      if (readLock(path)?.token === info.token) removeIfExists(path);
    } catch { /* see above */ }
  };
}

/** How many writes have been made under the lock of this workspace. 0 before the first. */
export function readWriteSeq(workspace: string): number {
  try {
    const n = Number(readFileSync(join(workspace, LOCK_DIR, SEQ_FILE), "utf-8").trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : -1;
  } catch {
    return 0;
  }
}

/** The count of writes, as the holder of the lock finds it and as it will leave it. */
export interface WriteTurn {
  /** The count when the lock was taken: the writes made before this one. */
  previousSeq: number;
  /** The count once this write is done. It is written to the file when the work ends. */
  seq: number;
}

/** Run `fn` holding the workspace's write lock. */
export async function withWriteLock<T>(workspace: string, fn: (turn: WriteTurn) => Promise<T> | T, options: LockOptions = {}): Promise<T> {
  const release = await acquireWriteLock(workspace, options);
  try {
    const previousSeq = readWriteSeq(workspace);
    const seq = Math.max(previousSeq, 0) + 1;
    try {
      return await fn({ previousSeq, seq });
    } finally {
      // The count goes up when the write is done, not when it starts: a reader that looks
      // while the write is under way must find a change again once the pages are there.
      // It also goes up after a write that failed, which may have changed some files.
      try {
        writeFileSync(join(workspace, LOCK_DIR, SEQ_FILE), `${seq}\n`);
      } catch { /* a reader misses this write; it must not replace the write's own result */ }
    }
  } finally {
    release();
  }
}

/**
 * For a process that keeps a knowledge base in memory between calls: whether another
 * process has written to the workspace since this one last looked. Its own writes do not
 * count.
 */
export class WriteWatch {
  private seen: number;
  constructor(private readonly workspace: string) {
    this.seen = readWriteSeq(workspace);
  }
  /** Before a read: true when someone else wrote since the last look. */
  othersWrote(): boolean {
    const now = readWriteSeq(this.workspace);
    const changed = now !== this.seen;
    this.seen = now;
    return changed;
  }
  /** Inside the lock, before a write: true when someone else wrote since the last look. */
  othersWroteBefore(turn: WriteTurn): boolean {
    const changed = turn.previousSeq !== this.seen;
    this.seen = turn.seq;
    return changed;
  }
}
