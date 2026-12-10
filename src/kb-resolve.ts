/**
 * Which knowledge base a command works on.
 *
 * An MCP client names the knowledge base once, in its config. The CLI is run from wherever
 * the agent happens to be, so it has to find the knowledge base itself, the same way every
 * time, and refuse when there is none: a write must never make a new wiki/ in a directory
 * that only happened to be the current one.
 *
 * The order (docs/skill-first-plan.md, P1-a). The first that is set wins:
 *   1. `-w, --wiki-path <path>`
 *   2. `AGENT_WIKI_PATH`
 *   3. the nearest `.agent-wiki.yaml`, from the current directory upward
 *   4. the default saved by `agent-wiki use <path>`
 *
 * A source that is set but does not name a knowledge base is an error. It does not fall
 * through to the next one: the caller meant that place, and another would be a surprise.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

export const CONFIG_FILE = ".agent-wiki.yaml";
export const PATH_ENV = "AGENT_WIKI_PATH";

export type KnowledgeBaseSource = "flag" | "env" | "found" | "default";

export interface ResolvedKnowledgeBase {
  /** The config root: the directory that holds `.agent-wiki.yaml`. Absolute. */
  root: string;
  source: KnowledgeBaseSource;
}

export interface ResolveInput {
  /** The value of `-w, --wiki-path`, when the caller gave one. */
  flag?: string;
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Defaults to `process.cwd()`. */
  cwd?: string;
}

/** No knowledge base could be resolved. The message says how to point at one. */
export class NoKnowledgeBaseError extends Error {
  /** "none": nothing names a knowledge base. "invalid": something does, and it is not one. */
  readonly reason: "none" | "invalid";
  constructor(message: string, reason: "none" | "invalid" = "invalid") {
    super(message);
    this.name = "NoKnowledgeBaseError";
    this.reason = reason;
  }
}

const HOW_TO_POINT =
  `Point at one with -w <path> or ${PATH_ENV}, run the command inside one, ` +
  `or save a default with: agent-wiki use <path>. To make a new one: agent-wiki init <path>.`;

/** Whether `dir` is the config root of a knowledge base. */
export function isKnowledgeBase(dir: string): boolean {
  try {
    return statSync(join(dir, CONFIG_FILE)).isFile();
  } catch {
    return false;
  }
}

/** The nearest directory that holds `.agent-wiki.yaml`, from `from` upward. */
export function findUpward(from: string): string | null {
  let dir = resolve(from);
  for (;;) {
    if (isKnowledgeBase(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Where `agent-wiki use` keeps the default: one file for the user, outside any knowledge base. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base =
    env.XDG_CONFIG_HOME ||
    (process.platform === "win32" && env.APPDATA ? env.APPDATA : join(env.HOME || homedir(), ".config"));
  return join(base, "agent-wiki", "config.json");
}

/** The default knowledge base saved by `agent-wiki use`, or null. An unreadable file is no default. */
export function readDefault(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const data = JSON.parse(readFileSync(userConfigPath(env), "utf-8")) as { default?: unknown };
    return typeof data.default === "string" && data.default !== "" ? data.default : null;
  } catch {
    return null;
  }
}

/** Save `path` as the default knowledge base. Refuses a directory that is not one. */
export function saveDefault(path: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = resolve(path);
  if (!isKnowledgeBase(root)) {
    throw new NoKnowledgeBaseError(
      `${root} is not a knowledge base: it has no ${CONFIG_FILE}. To make one there: agent-wiki init ${path}`,
    );
  }
  const file = userConfigPath(env);
  let data: Record<string, unknown> = {};
  try {
    const existing = JSON.parse(readFileSync(file, "utf-8")) as unknown;
    if (existing && typeof existing === "object" && !Array.isArray(existing)) data = existing as Record<string, unknown>;
  } catch { /* no file yet, or not JSON: start again */ }
  data.default = root;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  return root;
}

/** Forget the saved default. Returns the path that was saved, or null. */
export function clearDefault(env: NodeJS.ProcessEnv = process.env): string | null {
  const file = userConfigPath(env);
  const previous = readDefault(env);
  if (!existsSync(file)) return previous;
  let data: Record<string, unknown> = {};
  try {
    const existing = JSON.parse(readFileSync(file, "utf-8")) as unknown;
    if (existing && typeof existing === "object" && !Array.isArray(existing)) data = existing as Record<string, unknown>;
  } catch { /* not JSON: nothing worth keeping */ }
  delete data.default;
  if (Object.keys(data).length === 0) rmSync(file, { force: true });
  else writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  return previous;
}

/**
 * Resolve the knowledge base for a command, or throw NoKnowledgeBaseError.
 * Reads the file system; writes nothing.
 */
export function resolveKnowledgeBase(input: ResolveInput = {}): ResolvedKnowledgeBase {
  const env = input.env ?? process.env;
  const cwd = input.cwd ?? process.cwd();

  if (input.flag !== undefined && input.flag !== "") {
    const root = resolve(cwd, input.flag);
    if (!isKnowledgeBase(root)) {
      throw new NoKnowledgeBaseError(
        `No knowledge base at ${root} (from -w): it has no ${CONFIG_FILE}. To make one there: agent-wiki init ${input.flag}`,
      );
    }
    return { root, source: "flag" };
  }

  const fromEnv = env[PATH_ENV];
  if (fromEnv !== undefined && fromEnv !== "") {
    const root = resolve(cwd, fromEnv);
    if (!isKnowledgeBase(root)) {
      throw new NoKnowledgeBaseError(
        `No knowledge base at ${root} (from ${PATH_ENV}): it has no ${CONFIG_FILE}. Correct or unset ${PATH_ENV}, or pass -w <path>.`,
      );
    }
    return { root, source: "env" };
  }

  const found = findUpward(cwd);
  if (found) return { root: found, source: "found" };

  const saved = readDefault(env);
  if (saved !== null) {
    const root = resolve(saved);
    if (!isKnowledgeBase(root)) {
      throw new NoKnowledgeBaseError(
        `The default knowledge base, ${root}, has no ${CONFIG_FILE} any more. ` +
        `Save another with: agent-wiki use <path>, or forget it with: agent-wiki use --clear.`,
      );
    }
    return { root, source: "default" };
  }

  throw new NoKnowledgeBaseError(
    `No knowledge base found: ${cwd} is not inside one, and no default is saved. ${HOW_TO_POINT}`,
    "none",
  );
}

/** One line on where a resolved knowledge base came from, for `agent-wiki use`. */
export function describeSource(source: KnowledgeBaseSource): string {
  switch (source) {
    case "flag": return "from -w";
    case "env": return `from ${PATH_ENV}`;
    case "found": return `the nearest ${CONFIG_FILE} from the current directory upward`;
    case "default": return "the default saved by agent-wiki use";
  }
}
