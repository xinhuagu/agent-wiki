/**
 * The tools as text (docs/skill-first-plan.md, P1-e): the reference the skill ships is
 * what the tool definitions say, and the skill names no tool, mode or action that is not
 * there.
 */

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  allToolDefinitions, exampleCall, formatToolHelp, formatToolList, renderToolsReference, summary, typeOf,
} from "./tool-docs.js";
import { toolDefinitions } from "./server.js";

const skills = join(import.meta.dirname, "..", "skills");
const REFERENCE = join(skills, "agent-wiki", "references", "tools.md");

/** Every Markdown file of the skills: the two SKILL.md and the references. */
function skillFiles(): string[] {
  const files: string[] = [];
  for (const skill of readdirSync(skills)) {
    files.push(join(skills, skill, "SKILL.md"));
    const refs = join(skills, skill, "references");
    try {
      for (const name of readdirSync(refs)) if (name.endsWith(".md")) files.push(join(refs, name));
    } catch { /* a skill without references */ }
  }
  return files;
}

describe("skills/agent-wiki/references/tools.md", () => {
  it("is what the tool definitions generate (after a change to them: npm run gen:tools)", async () => {
    expect(readFileSync(REFERENCE, "utf-8")).toBe(renderToolsReference(await allToolDefinitions()));
  });

  it("has every tool the server can list, the code tools in a section of their own", async () => {
    const defs = await allToolDefinitions();
    const doc = readFileSync(REFERENCE, "utf-8");
    expect(defs.map((d) => d.name)).toEqual(expect.arrayContaining([...toolDefinitions().map((d) => d.name), "code_parse", "code_query"]));
    for (const def of defs) {
      expect(doc).toContain(`### ${def.name}\n`);
      for (const arg of Object.keys(def.inputSchema.properties)) expect(doc, `${def.name}.${arg}`).toContain(`| \`${arg}\` |`);
    }
    expect(doc.indexOf("## Code tools")).toBeLessThan(doc.indexOf("### code_parse"));
    expect(doc.indexOf("### batch")).toBeLessThan(doc.indexOf("## Code tools"));
  });
});

describe("what the skills say about the tools", () => {
  it("every tool they name is one the server lists", async () => {
    const names = new Set((await allToolDefinitions()).map((d) => d.name));
    const unknown: string[] = [];
    for (const file of skillFiles()) {
      const text = readFileSync(file, "utf-8");
      const called = [...text.matchAll(/agent-wiki call ([a-z_]+)/g)].map((m) => m[1]!);
      const quoted = [...text.matchAll(/`((?:raw|wiki|code|knowledge)_[a-z_]+)`/g)].map((m) => m[1]!);
      for (const name of new Set([...called, ...quoted])) {
        if (name === "knowledge_gap") continue; // a field of the search result, not a tool
        if (!names.has(name)) unknown.push(`${file.slice(skills.length + 1)}: ${name}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it("every mode, action and query type in a call they show is one the tool takes", async () => {
    const defs = new Map((await allToolDefinitions()).map((d) => [d.name, d]));
    const wrong: string[] = [];
    let checked = 0;
    for (const file of skillFiles()) {
      const text = readFileSync(file, "utf-8");
      // A call with its JSON on the same line, in single quotes or in a table cell.
      for (const m of text.matchAll(/agent-wiki call ([a-z_]+) '(\{.*?\})'/g)) {
        const def = defs.get(m[1]!);
        if (!def) continue;
        let args: Record<string, unknown>;
        try { args = JSON.parse(m[2]!) as Record<string, unknown>; } catch { continue; }
        for (const [key, value] of Object.entries(args)) {
          const prop = def.inputSchema.properties[key];
          if (!prop) wrong.push(`${file.slice(skills.length + 1)}: ${m[1]} has no argument "${key}"`);
          else if (Array.isArray(prop.enum) && !prop.enum.includes(value as string)) wrong.push(`${file.slice(skills.length + 1)}: ${m[1]} ${key}: "${String(value)}"`);
          checked++;
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(20);
  });
});

describe("summary", () => {
  it("is the first sentence", () => {
    expect(summary("Delete a wiki page. Cannot delete system pages (index.md, log.md, timeline.md).")).toBe("Delete a wiki page.");
    expect(summary("Query parsed code knowledge. Select `query_type` to control behavior:\n- `impact`: ...")).toBe("Query parsed code knowledge.");
    expect(summary("Parse a source file from raw/ into structured code knowledge (AST, normalized model, summary). This workspace's plugins read COBOL (.cbl, .cob).")).toBe("Parse a source file from raw/ into structured code knowledge (AST, normalized model, summary).");
    expect(summary("List versions, e.g. report_v2.xlsx. Then more.")).toBe("List versions, e.g. report_v2.xlsx.");
    expect(summary("No full stop")).toBe("No full stop");
  });

  it("gives every tool a line of its own, short enough for a list", async () => {
    for (const def of await allToolDefinitions()) {
      const line = summary(def.description);
      expect(line.length, def.name).toBeGreaterThan(10);
      expect(line.length, def.name).toBeLessThan(120);
      expect(line, def.name).not.toContain("\n");
    }
  });
});

describe("a tool's help", () => {
  const def = toolDefinitions().find((d) => d.name === "wiki_graph")!;

  it("names each argument with its type, and which are required", () => {
    const text = formatToolHelp(def);
    expect(text.startsWith("wiki_graph\n")).toBe(true);
    expect(text).toContain('  query_type  ("backlinks" | "neighbors" | "orphans" | "broken_links" | "shortest_path", required)');
    expect(text).toContain("  page  (string)");
    expect(text).toContain("  directed  (boolean)");
    expect(text).toContain(`  agent-wiki call wiki_graph '{"query_type":"backlinks"}'`);
  });

  it("types: arrays by what they hold", () => {
    const ingest = toolDefinitions().find((d) => d.name === "raw_ingest")!;
    expect(typeOf(ingest.inputSchema.properties.tags!)).toBe("string[]");
    expect(typeOf(ingest.inputSchema.properties.recursive!)).toBe("boolean");
    expect(typeOf(toolDefinitions().find((d) => d.name === "batch")!.inputSchema.properties.operations!)).toBe("object[]");
  });

  it("an example is a call that parses, with the required arguments", () => {
    for (const d of toolDefinitions()) {
      const example = exampleCall(d);
      const json = example.match(/'(\{.*\})'$/)?.[1];
      const required = d.inputSchema.required ?? [];
      if (required.length === 0) expect(example).toBe(`agent-wiki call ${d.name}`);
      else expect(Object.keys(JSON.parse(json!.replace(/\[\.\.\.\]/g, "[]")))).toEqual(required);
    }
  });
});

describe("the list of tools", () => {
  it("has one line per tool, and says where the code tools are when a knowledge base has none", () => {
    const defs = toolDefinitions();
    const text = formatToolList(defs, { codeToolsOff: true });
    expect(text).toContain(`${defs.length} tools.`);
    for (const d of defs) expect(text).toMatch(new RegExp(`^  ${d.name} +\\S`, "m"));
    expect(text).toContain("plugins: [cobol, jcl]");
    expect(formatToolList(defs)).not.toContain("plugins:");
    expect(text).toContain("agent-wiki help <tool>");
  });
});
