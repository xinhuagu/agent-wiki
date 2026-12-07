import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copySkillReferences, setMcpServerEntry } from "./skill-install.js";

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

describe("setMcpServerEntry", () => {
  it("adds the server under the package's current name", () => {
    const servers: Record<string, unknown> = {};
    expect(setMcpServerEntry(servers, "/kb")).toBe("added");
    expect(servers["agent-wiki"]).toEqual({ command: "npx", args: ["-y", "@agent-wiki/cli", "serve", "--wiki-path", "/kb"] });
  });

  it("moves an entry from the former name and keeps the rest of it", () => {
    const servers: Record<string, unknown> = {
      "agent-wiki": { command: "npx", args: ["-y", "@agent-wiki/mcp", "serve", "--wiki-path", "/mine"], env: { A: "1" } },
    };
    expect(setMcpServerEntry(servers, "/other")).toBe("renamed");
    expect(servers["agent-wiki"]).toEqual({ command: "npx", args: ["-y", "@agent-wiki/cli", "serve", "--wiki-path", "/mine"], env: { A: "1" } });
  });

  it("leaves an entry the user set up some other way", () => {
    const own = { command: "agent-wiki", args: ["serve", "-w", "/kb"] };
    const servers: Record<string, unknown> = { "agent-wiki": own };
    expect(setMcpServerEntry(servers, "/other")).toBe("kept");
    expect(servers["agent-wiki"]).toEqual({ command: "agent-wiki", args: ["serve", "-w", "/kb"] });
  });
});
