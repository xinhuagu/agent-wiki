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
