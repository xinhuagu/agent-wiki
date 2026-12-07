/**
 * Installing the agent-wiki skill: what the skill reads besides SKILL.md travels with it.
 */

import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Copy every file in a skill's references/ folder next to the installed SKILL.md, so each
 *  reference the skill names is there. Returns the names copied. */
export function copySkillReferences(srcSkillDir: string, destSkillDir: string): string[] {
  const from = join(srcSkillDir, "references");
  if (!existsSync(from)) return [];
  const to = join(destSkillDir, "references");
  mkdirSync(to, { recursive: true });
  const names = readdirSync(from, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort();
  for (const name of names) cpSync(join(from, name), join(to, name));
  return names;
}

/** The npm package that runs the MCP server, and the name it had before 0.23. */
export const PACKAGE_NAME = "@agent-wiki/cli";
const FORMER_PACKAGE_NAME = "@agent-wiki/mcp";

/** Put the agent-wiki server in an MCP client's `servers` map. An entry that is there already
 *  is kept, except that the package's former name in its arguments becomes the current one:
 *  npx would otherwise keep running the last release published under that name. */
export function setMcpServerEntry(servers: Record<string, unknown>, wikiPath: string): "added" | "renamed" | "kept" {
  const existing = servers["agent-wiki"] as { args?: unknown } | undefined;
  if (!existing) {
    servers["agent-wiki"] = { command: "npx", args: ["-y", PACKAGE_NAME, "serve", "--wiki-path", wikiPath] };
    return "added";
  }
  if (Array.isArray(existing.args) && existing.args.includes(FORMER_PACKAGE_NAME)) {
    existing.args = existing.args.map((a) => (a === FORMER_PACKAGE_NAME ? PACKAGE_NAME : a));
    return "renamed";
  }
  return "kept";
}
