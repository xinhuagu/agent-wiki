/**
 * What the tools are, as text: for `agent-wiki tools`, `agent-wiki help <tool>`, and the
 * reference the skill ships (skills/agent-wiki/references/tools.md).
 *
 * An MCP client gets each tool's schema from the server. An agent that drives the CLI has
 * only what it is told, and what is written by hand about the tools goes out of date. So
 * all three are made from toolDefinitions(), the list the server serves, and a test fails
 * when the reference in the repository is not what this module writes
 * (docs/skill-first-plan.md, P1-e).
 */

import { PluginSet } from "./code-analysis.js";
import { BUNDLED_PLUGINS } from "./plugins.js";
import { toolDefinitions, type ToolDefinition } from "./server.js";

/** Every language plugin this package ships, loaded. For the full list of tools. */
export async function bundledPlugins(): Promise<PluginSet> {
  return new PluginSet(await Promise.all(BUNDLED_PLUGINS.map((p) => p.load())));
}

/** Every tool, the code tools of the bundled plugins included. */
export async function allToolDefinitions(): Promise<ToolDefinition[]> {
  return toolDefinitions(await bundledPlugins());
}

/** Whether a tool comes with a language plugin. */
export function isCodeTool(name: string): boolean {
  return name.startsWith("code_");
}

/** The first sentence of a description: what the tool is for, in one line. */
export function summary(description: string): string {
  const firstLine = description.split("\n")[0]!.trim();
  // A full stop that ends a sentence: followed by a space and a capital, or by the end.
  // "e.g." and "(.cbl, .cob)" are not that.
  const end = firstLine.search(/(?<!\b(?:e\.g|i\.e|etc|vs))\.(?=\s+[A-Z`]|$)/);
  const sentence = end === -1 ? firstLine : firstLine.slice(0, end + 1);
  return sentence.replace(/:$/, ".");
}

type Property = ToolDefinition["inputSchema"]["properties"][string];

/** A property's type as one word or two: `string`, `string[]`, `object[]`, or its choices. */
export function typeOf(prop: Property): string {
  if (Array.isArray(prop.enum)) return prop.enum.map((v) => `"${v}"`).join(" | ");
  const type = typeof prop.type === "string" ? prop.type : "any";
  if (type === "array") {
    const items = prop.items as { type?: unknown } | undefined;
    return `${typeof items?.type === "string" ? items.type : "any"}[]`;
  }
  return type;
}

interface Argument { name: string; type: string; required: boolean; description: string }

function argumentsOf(def: ToolDefinition): Argument[] {
  const required = new Set(def.inputSchema.required ?? []);
  return Object.entries(def.inputSchema.properties).map(([name, prop]) => ({
    name,
    type: typeOf(prop),
    required: required.has(name),
    description: String(prop.description ?? "").trim(),
  }));
}

/** A minimal call: the required arguments, each with a placeholder for its value. */
export function exampleCall(def: ToolDefinition): string {
  const args = argumentsOf(def).filter((a) => a.required);
  if (args.length === 0) return `agent-wiki call ${def.name}`;
  const body = args.map((a) => {
    const prop = def.inputSchema.properties[a.name]!;
    const value = Array.isArray(prop.enum) ? `"${prop.enum[0]}"` : a.type === "string" ? '"..."' : a.type.endsWith("[]") ? "[...]" : a.type === "boolean" ? "true" : "0";
    return `"${a.name}":${value}`;
  }).join(",");
  return `agent-wiki call ${def.name} '{${body}}'`;
}

function wrap(text: string, width: number, indent: string): string {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line !== "" && line.length + 1 + word.length > width) {
        out.push(indent + line);
        line = word;
      } else {
        line = line === "" ? word : `${line} ${word}`;
      }
    }
    out.push(line === "" ? "" : indent + line);
  }
  return out.join("\n");
}

/** `agent-wiki tools`: one line per tool. */
export function formatToolList(defs: readonly ToolDefinition[], opts: { codeToolsOff?: boolean } = {}): string {
  const width = Math.max(...defs.map((d) => d.name.length));
  const lines = defs.map((d) => `  ${d.name.padEnd(width)}  ${summary(d.description)}`);
  const out = [`${defs.length} tools. Call one with: agent-wiki call <tool> '<json>'   (or --args-file <path>, or - for stdin)`, "", ...lines, ""];
  if (opts.codeToolsOff) {
    out.push("The code tools (code_parse, code_query) are not listed: they come with a language plugin,");
    out.push("and this knowledge base turns none on (plugins: [cobol, jcl] in .agent-wiki.yaml).", "");
  }
  out.push("For a tool's arguments: agent-wiki help <tool>");
  return out.join("\n");
}

/** `agent-wiki help <tool>`: what the tool does and what it takes. */
export function formatToolHelp(def: ToolDefinition): string {
  const args = argumentsOf(def);
  const out = [def.name, "", wrap(def.description, 96, "  "), ""];
  if (args.length === 0) {
    out.push("Arguments: none.");
  } else {
    out.push("Arguments (one JSON object):", "");
    for (const a of args) {
      out.push(`  ${a.name}  (${a.type}${a.required ? ", required" : ""})`);
      if (a.description) out.push(wrap(a.description, 90, "      "));
    }
  }
  out.push("", "Example:", `  ${exampleCall(def)}`);
  return out.join("\n");
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();

function toolSection(def: ToolDefinition): string[] {
  const args = argumentsOf(def);
  const out = [`### ${def.name}`, "", def.description.trim(), ""];
  if (args.length === 0) {
    out.push("No arguments.", "");
  } else {
    out.push("| Argument | Type | Required | Description |", "|---|---|---|---|");
    for (const a of args) out.push(`| \`${a.name}\` | ${cell(a.type.replace(/"/g, "`"))} | ${a.required ? "yes" : ""} | ${cell(a.description)} |`);
    out.push("");
  }
  out.push("```bash", exampleCall(def), "```", "");
  return out;
}

/**
 * The reference the skill ships: every tool with its description and arguments, as the
 * server lists them. `defs` is the full list (allToolDefinitions).
 */
export function renderToolsReference(defs: readonly ToolDefinition[]): string {
  const core = defs.filter((d) => !isCodeTool(d.name));
  const code = defs.filter((d) => isCodeTool(d.name));
  const out = [
    "# agent-wiki tools",
    "",
    "<!-- Generated from the tool definitions (src/server.ts) by `agent-wiki tools --markdown`.",
    "     Do not edit: change the definitions, then run `npm run gen:tools`. -->",
    "",
    `Every tool, with its arguments. Call one with \`agent-wiki call <tool> '<json>'\`; the arguments are one JSON object, which can also come from a file (\`--args-file <path>\`) or from stdin (\`-\`). \`agent-wiki tools\` lists the tools of the installed version, and \`agent-wiki help <tool>\` shows one.`,
    "",
    "| Tool | What it does |",
    "|---|---|",
    ...defs.map((d) => `| [\`${d.name}\`](#${d.name}) | ${cell(summary(d.description))} |`),
    "",
    "## Tools",
    "",
    ...core.flatMap(toolSection),
  ];
  if (code.length > 0) {
    out.push(
      "## Code tools",
      "",
      "These come with a language plugin. A knowledge base lists them only when it turns one on: `plugins: [cobol, jcl]` in `.agent-wiki.yaml`, or `AGENT_WIKI_PLUGINS=cobol,jcl`.",
      "",
      ...code.flatMap(toolSection),
    );
  }
  return out.join("\n").replace(/\n+$/, "\n");
}
