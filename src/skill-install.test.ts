import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copySkillReferences } from "./skill-install.js";

const skillDir = join(import.meta.dirname, "..", "skills", "agent-wiki");
let dest: string | undefined;
afterEach(() => {
  if (dest) rmSync(dest, { recursive: true, force: true });
  dest = undefined;
});

describe("copySkillReferences", () => {
  it("installs every reference SKILL.md points to, core-tools.md included", () => {
    dest = mkdtempSync(join(tmpdir(), "skill-install-"));
    const copied = copySkillReferences(skillDir, dest);
    expect(copied).toContain("core-tools.md");
    expect(copied).toContain("tools-reference.md");
    const named = [...readFileSync(join(skillDir, "SKILL.md"), "utf-8").matchAll(/references\/([\w.-]+\.md)/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) expect(existsSync(join(dest, "references", name)), name).toBe(true);
  });
});
