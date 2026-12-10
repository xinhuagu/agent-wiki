/**
 * Which knowledge base a command works on (docs/skill-first-plan.md, P1-a): the order of
 * the four sources, and the refusal when none names one.
 */

import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  clearDefault, findUpward, NoKnowledgeBaseError, readDefault, resolveKnowledgeBase, saveDefault, userConfigPath,
} from "./kb-resolve.js";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kb-resolve-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A directory that is a knowledge base as far as resolution goes: it holds the config file. */
function kb(name: string): string {
  const dir = join(tmp, `${name}-${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".agent-wiki.yaml"), "version: \"1\"\n");
  return dir;
}
function plain(name: string): string {
  const dir = join(tmp, `${name}-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
/** An environment with its own user config directory, and nothing else set. */
function envWith(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { XDG_CONFIG_HOME: plain("config"), ...extra };
}

describe("resolveKnowledgeBase", () => {
  it("-w wins over AGENT_WIKI_PATH, the directory around, and the saved default", () => {
    const flag = kb("flag"), fromEnv = kb("env"), around = kb("around"), saved = kb("saved");
    const env = envWith({ AGENT_WIKI_PATH: fromEnv });
    saveDefault(saved, env);
    expect(resolveKnowledgeBase({ flag, env, cwd: around })).toEqual({ root: flag, source: "flag" });
  });

  it("AGENT_WIKI_PATH wins over the directory around and the saved default", () => {
    const fromEnv = kb("env"), around = kb("around"), saved = kb("saved");
    const env = envWith({ AGENT_WIKI_PATH: fromEnv });
    saveDefault(saved, env);
    expect(resolveKnowledgeBase({ env, cwd: around })).toEqual({ root: fromEnv, source: "env" });
  });

  it("the knowledge base around the current directory wins over the saved default", () => {
    const around = kb("around"), saved = kb("saved");
    const env = envWith();
    saveDefault(saved, env);
    const deep = join(around, "wiki", "storage");
    mkdirSync(deep, { recursive: true });
    expect(resolveKnowledgeBase({ env, cwd: deep })).toEqual({ root: around, source: "found" });
  });

  it("the saved default is used when nothing else names one", () => {
    const saved = kb("saved");
    const env = envWith();
    saveDefault(saved, env);
    expect(resolveKnowledgeBase({ env, cwd: plain("elsewhere") })).toEqual({ root: saved, source: "default" });
  });

  it("finds the nearest knowledge base, not an outer one", () => {
    const outer = kb("outer");
    const inner = join(outer, "projects", "inner");
    mkdirSync(join(inner, "wiki"), { recursive: true });
    writeFileSync(join(inner, ".agent-wiki.yaml"), "version: \"1\"\n");
    expect(findUpward(join(inner, "wiki"))).toBe(inner);
    expect(findUpward(join(outer, "projects"))).toBe(outer);
  });

  it("a relative -w is taken from the current directory", () => {
    const parent = plain("parent");
    mkdirSync(join(parent, "kb"));
    writeFileSync(join(parent, "kb", ".agent-wiki.yaml"), "");
    expect(resolveKnowledgeBase({ flag: "kb", env: envWith(), cwd: parent }).root).toBe(join(parent, "kb"));
  });

  it("refuses when nothing names a knowledge base, and says how to point at one", () => {
    const cwd = plain("nowhere");
    let err: unknown;
    try { resolveKnowledgeBase({ env: envWith(), cwd }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(NoKnowledgeBaseError);
    expect((err as NoKnowledgeBaseError).reason).toBe("none");
    const message = (err as Error).message;
    expect(message).toContain(cwd);
    for (const way of ["-w <path>", "AGENT_WIKI_PATH", "agent-wiki use <path>", "agent-wiki init <path>"]) {
      expect(message).toContain(way);
    }
  });

  it("a source that is set but names no knowledge base is an error, not a reason to look further", () => {
    const around = kb("around"), notOne = plain("not-one");
    const env = envWith();
    saveDefault(around, env);

    expect(() => resolveKnowledgeBase({ flag: notOne, env, cwd: around })).toThrow(/from -w/);
    expect(() => resolveKnowledgeBase({ env: { ...env, AGENT_WIKI_PATH: notOne }, cwd: around })).toThrow(/from AGENT_WIKI_PATH/);

    // The saved default was removed after it was saved.
    rmSync(join(around, ".agent-wiki.yaml"));
    let err: unknown;
    try { resolveKnowledgeBase({ env, cwd: plain("elsewhere") }); } catch (e) { err = e; }
    expect((err as NoKnowledgeBaseError).reason).toBe("invalid");
    expect((err as Error).message).toMatch(/agent-wiki use --clear/);
  });

  it("writes nothing while looking", () => {
    const cwd = plain("untouched");
    const env = envWith();
    expect(() => resolveKnowledgeBase({ env, cwd })).toThrow(NoKnowledgeBaseError);
    expect(existsSync(join(cwd, ".agent-wiki.yaml"))).toBe(false);
    expect(existsSync(userConfigPath(env))).toBe(false);
  });
});

describe("the saved default", () => {
  it("is kept in the user's config directory as an absolute path", () => {
    const dir = kb("saved");
    const env = envWith();
    expect(saveDefault(dir, env)).toBe(dir);
    expect(userConfigPath(env)).toBe(join(env.XDG_CONFIG_HOME!, "agent-wiki", "config.json"));
    expect(JSON.parse(readFileSync(userConfigPath(env), "utf-8"))).toEqual({ default: dir });
    expect(readDefault(env)).toBe(dir);
  });

  it("is not saved for a directory that is not a knowledge base", () => {
    const env = envWith();
    expect(() => saveDefault(plain("not-one"), env)).toThrow(/is not a knowledge base/);
    expect(readDefault(env)).toBeNull();
  });

  it("is replaced by the next one, and forgotten with clear", () => {
    const first = kb("first"), second = kb("second");
    const env = envWith();
    saveDefault(first, env);
    saveDefault(second, env);
    expect(readDefault(env)).toBe(second);
    expect(clearDefault(env)).toBe(second);
    expect(readDefault(env)).toBeNull();
    expect(clearDefault(env)).toBeNull();
  });

  it("an unreadable config file is no default", () => {
    const env = envWith();
    mkdirSync(join(env.XDG_CONFIG_HOME!, "agent-wiki"), { recursive: true });
    writeFileSync(userConfigPath(env), "{ not json");
    expect(readDefault(env)).toBeNull();
    const dir = kb("saved");
    saveDefault(dir, env);
    expect(readDefault(env)).toBe(dir);
  });
});
