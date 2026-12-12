/**
 * Language plugins are optional (src/plugins.ts). A workspace that names none loads none,
 * lists no code tool, and runs the whole loop without COBOL or JCL: sources in, pages with
 * evidence, a source changes, search stops vouching for the page, the worklist has it.
 * A workspace that names a plugin loads that one only, the first time a tool runs.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import yaml from "js-yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Wiki } from "./wiki.js";
import { createServer, handleTool } from "./server.js";
import { createDemo, DEMO_QUERIES } from "./demo.js";
import { BUNDLED_PLUGINS, pluginNote, workspacePlugins } from "./plugins.js";
import { formatStatus } from "./cli-format.js";
import type { WorkspaceStatus } from "./status.js";

// Which plugin modules were imported, in order: the mock imports the real module, and notes it.
const loads = vi.hoisted(() => [] as string[]);
vi.mock("./cobol/plugin.js", async (importOriginal) => {
  loads.push("cobol");
  return importOriginal();
});
vi.mock("./jcl/plugin.js", async (importOriginal) => {
  loads.push("jcl");
  return importOriginal();
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plugins-"));
  delete process.env.AGENT_WIKI_PLUGINS;
});
afterEach(() => {
  delete process.env.AGENT_WIKI_PLUGINS;
  rmSync(root, { recursive: true, force: true });
});

/** A new workspace with `plugins` set in its .agent-wiki.yaml (left out when undefined). */
function workspace(name: string, plugins?: unknown): Wiki {
  const dir = join(root, name);
  Wiki.init(dir);
  if (plugins !== undefined) {
    const path = join(dir, ".agent-wiki.yaml");
    const config = yaml.load(readFileSync(path, "utf-8")) as Record<string, unknown>;
    config.plugins = plugins;
    writeFileSync(path, yaml.dump(config));
  }
  return new Wiki(dir);
}

async function tools(wiki: Wiki) {
  const server = createServer(wiki.config.configRoot);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  return (await client.listTools()).tools;
}

const call = async (wiki: Wiki, tool: string, args: Record<string, unknown>) => JSON.parse((await handleTool(wiki, tool, args)) as string);

const JOB = ["//PAYJOB JOB", "//S1 EXEC PGM=PAYROLL", "//IN DD DSN=PROD.PAY,DISP=SHR"].join("\n");
const PROGRAM = [
  "       IDENTIFICATION DIVISION.",
  "       PROGRAM-ID. PAYROLL.",
  "       PROCEDURE DIVISION.",
  "           STOP RUN.",
].join("\n");

describe("a workspace that names no plugin", () => {
  it("runs the whole loop without importing a plugin, and loads only the one a workspace names", async () => {
    const dir = join(root, "demo");
    await createDemo(dir);
    const wiki = new Wiki(dir);
    expect(wiki.config.plugins).toEqual({ enabled: [], from: "default" });

    const before = await call(wiki, "wiki_search", { query: DEMO_QUERIES.changing, limit: 2 });
    expect(before.evidence.confidence).toBe("strong");
    await call(wiki, "raw_add", { filename: "backup-schedule.md", source_path: join(dir, "inbox", "backup-schedule.md"), auto_version: true });
    const after = await call(wiki, "wiki_search", { query: DEMO_QUERIES.changing, limit: 2 });
    expect(after.evidence.confidence).not.toBe("strong");
    const due = await call(wiki, "wiki_admin", { action: "worklist", kind: "rewrite" });
    expect(due.summary.rewrite).toBeGreaterThan(0);
    await handleTool(wiki, "wiki_admin", { action: "rebuild", evidence_report: true });
    await handleTool(wiki, "wiki_admin", { action: "lint" });
    const status = await call(wiki, "wiki_admin", { action: "status" });
    expect(status.plugins).toEqual({ enabled: [], from: "default", note: null });
    expect(formatStatus(status as WorkspaceStatus)).not.toContain("Plugins");
    expect(readFileSync(join(wiki.config.wikiDir, "evidence-report.md"), "utf-8")).not.toMatch(/COBOL|Lineage/);
    expect((await tools(wiki)).map((t) => t.name)).not.toEqual(expect.arrayContaining(["code_parse"]));
    expect((await tools(wiki)).some((t) => t.name.startsWith("code_"))).toBe(false);
    expect(workspacePlugins(wiki).size).toBe(0);
    expect(loads).toEqual([]);

    // A workspace that names JCL loads JCL, and still not COBOL.
    const jcl = workspace("jcl", ["jcl"]);
    jcl.rawAdd("PAYJOB.jcl", { content: JOB });
    const parsed = await call(jcl, "code_parse", { path: "PAYJOB.jcl" });
    expect(parsed.artifacts).toContain("raw/parsed/jcl/PAYJOB.jcl.model.json");
    expect(loads).toEqual(["jcl"]);

    const both = workspace("both", ["cobol", "jcl"]);
    both.rawAdd("PAYROLL.cbl", { content: PROGRAM });
    await call(both, "code_parse", { path: "PAYROLL.cbl" });
    expect(loads).toEqual(["jcl", "cobol"]);
  });

  it("says which plugin reads a file, and how to turn it on", async () => {
    const wiki = workspace("none");
    wiki.rawAdd("PAYROLL.cbl", { content: PROGRAM });
    await expect(handleTool(wiki, "code_parse", { path: "PAYROLL.cbl" })).rejects.toThrow(
      /The code tools need a language plugin, and this workspace uses none\. This version has cobol \(\.cbl, \.cob, \.cpy\) and jcl \(\.jcl, \.proc, \.prc\); to use them, add `plugins: \[cobol, jcl\]` to \.agent-wiki\.yaml/,
    );
    await expect(handleTool(wiki, "code_query", { query_type: "impact", node_id: "PAYROLL" })).rejects.toThrow(/uses none/);

    const jcl = workspace("jcl-only", ["jcl"]);
    jcl.rawAdd("PAYROLL.cbl", { content: PROGRAM });
    await expect(handleTool(jcl, "code_parse", { path: "PAYROLL.cbl" })).rejects.toThrow(
      "PAYROLL.cbl is COBOL, which the cobol plugin reads, and this workspace does not use it. To use it, add `plugins: [jcl, cobol]` to .agent-wiki.yaml (or set AGENT_WIKI_PLUGINS=jcl,cobol).",
    );
    process.env.AGENT_WIKI_PLUGINS = "jcl";
    const fromEnv = workspace("env");
    fromEnv.rawAdd("PAYROLL.cbl", { content: PROGRAM });
    await expect(handleTool(fromEnv, "code_parse", { path: "PAYROLL.cbl" })).rejects.toThrow("To use it, set AGENT_WIKI_PLUGINS=jcl,cobol.");
  });
});

describe("which plugins a workspace uses", () => {
  it("turns on no plugin by itself, and says how when raw/parsed/ has a plugin's output", async () => {
    const wiki0 = workspace("old");
    mkdirSync(join(wiki0.config.rawDir, "parsed", "cobol"), { recursive: true });
    mkdirSync(join(wiki0.config.rawDir, "parsed", "jcl"), { recursive: true });
    const wiki = new Wiki(wiki0.config.configRoot);
    expect(wiki.config.plugins).toEqual({ enabled: [], from: "default" });
    expect((await tools(wiki)).map((t) => t.name)).not.toContain("code_parse");
    const note =
      "raw/parsed/ has output of the cobol and jcl plugins, which this workspace does not use: the code tools are off. " +
      "To use them, add `plugins: [cobol, jcl]` to .agent-wiki.yaml (or set AGENT_WIKI_PLUGINS=cobol,jcl).";
    const status = await call(wiki, "wiki_admin", { action: "status" });
    expect(status.plugins.note).toBe(note);
    expect(formatStatus(status as WorkspaceStatus)).toContain(note);
    // A workspace that says which plugins it uses is not told again.
    expect(pluginNote(workspace("chosen", ["jcl"]).config)).toBeNull();
    const none = workspace("none", []);
    mkdirSync(join(none.config.rawDir, "parsed", "cobol"), { recursive: true });
    expect(pluginNote(new Wiki(none.config.configRoot).config)).toBeNull();
  });

  it("takes plugins from .agent-wiki.yaml, as a list or one string, and AGENT_WIKI_PLUGINS over it", () => {
    const off = workspace("off", []);
    mkdirSync(join(off.config.rawDir, "parsed", "cobol"), { recursive: true });
    expect(new Wiki(off.config.configRoot).config.plugins).toEqual({ enabled: [], from: "config" });
    expect(workspace("string", "COBOL, jcl").config.plugins).toEqual({ enabled: ["cobol", "jcl"], from: "config" });
    process.env.AGENT_WIKI_PLUGINS = "jcl";
    expect(workspace("env", ["cobol"]).config.plugins).toEqual({ enabled: ["jcl"], from: "env" });
    process.env.AGENT_WIKI_PLUGINS = "";
    expect(workspace("env-empty", ["cobol"]).config.plugins).toEqual({ enabled: [], from: "env" });
  });

  it("reports a plugin name this version does not have, and uses the others", async () => {
    const wiki = workspace("typo", ["cobol", "java"]);
    wiki.rawAdd("PAYROLL.cbl", { content: PROGRAM });
    await call(wiki, "code_parse", { path: "PAYROLL.cbl" });
    const status = await call(wiki, "wiki_admin", { action: "status" });
    expect(status.plugins.note).toBe("Unknown language plugin java in the plugins setting; this version has cobol, jcl.");
  });

  it("lists the code tools with the query types and parameters of the plugins the workspace uses", async () => {
    const jcl = (await tools(workspace("jcl-tools", ["jcl"]))).filter((t) => t.name.startsWith("code_"));
    expect(jcl.map((t) => t.name)).toEqual(["code_parse", "code_query"]);
    expect(jcl[0]!.description).toContain("This workspace's language plugins read JCL (.jcl, .proc, .prc).");
    const jclQuery = jcl[1]!.inputSchema as { properties: Record<string, { enum?: string[] }> };
    expect(jclQuery.properties.query_type!.enum).toEqual(["trace_variable", "impact", "procedure_flow", "dataflow_edges"]);
    expect(jclQuery.properties.field_name).toBeUndefined();

    const both = (await tools(workspace("both-tools", ["cobol", "jcl"]))).filter((t) => t.name.startsWith("code_"));
    expect(both[0]!.description).toContain("COBOL (.cbl, .cob, .cpy) and JCL (.jcl, .proc, .prc)");
    expect(both[1]!.description).toContain("- `field_lineage`: Query compiled field-lineage artifacts");
    const query = both[1]!.inputSchema as { properties: Record<string, { enum?: string[]; description?: string }> };
    expect(query.properties.query_type!.enum).toEqual(["trace_variable", "impact", "procedure_flow", "dataflow_edges", "field_lineage"]);
    expect(query.properties.field_name!.description).toMatch(/^\[field_lineage\]/);
  });

  it("answers a plugin's own query type through the plugin that has it, and says which one when another is named", async () => {
    const wiki = workspace("query", ["cobol", "jcl"]);
    await expect(handleTool(wiki, "code_query", { query_type: "field_lineage", field_name: "X" })).rejects.toThrow(/Compiled field lineage not found for "cobol"/);
    await expect(handleTool(wiki, "code_query", { query_type: "field_lineage", field_name: "X", language: "jcl" })).rejects.toThrow(
      "The jcl plugin does not answer field_lineage; cobol does. Leave language out, or name that plugin.",
    );
    await expect(handleTool(wiki, "code_query", { query_type: "lineage" })).rejects.toThrow(
      'Unknown code_query query_type: "lineage". Expected: trace_variable | impact | procedure_flow | dataflow_edges | field_lineage',
    );
    const jcl = workspace("query-jcl", ["jcl"]);
    await expect(handleTool(jcl, "code_query", { query_type: "field_lineage", field_name: "X" })).rejects.toThrow(
      'Unknown code_query query_type: "field_lineage". Expected: trace_variable | impact | procedure_flow | dataflow_edges',
    );
  });

  it("says what each shipped plugin reads as the plugin itself does", async () => {
    for (const bundled of BUNDLED_PLUGINS) {
      const plugin = await bundled.load();
      expect({ id: plugin.id, languages: plugin.languages, extensions: plugin.extensions }).toEqual({
        id: bundled.id, languages: bundled.languages, extensions: bundled.extensions,
      });
    }
  });
});

describe("the core's imports", () => {
  const src = resolve(dirname(fileURLToPath(import.meta.url)));

  /** The source files reached from `entry` through imports that run (not `import type`). */
  function reached(entry: string): Set<string> {
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf-8");
      const statements = text.matchAll(/^(?:import|export)\s+(type\s+)?([^;]*?)\s+from\s+"(\.[^"]+)";?$|^import\s+"(\.[^"]+)";?$/gms);
      for (const m of statements) {
        if (m[1]) continue; // import type / export type
        const names = m[2]?.match(/^\{([\s\S]*)\}$/)?.[1];
        if (names !== undefined && names.split(",").map((n) => n.trim()).filter(Boolean).every((n) => n.startsWith("type "))) continue;
        const target = resolve(dirname(file), (m[3] ?? m[4])!.replace(/\.js$/, ".ts"));
        visit(target);
      }
    };
    visit(entry);
    return seen;
  }

  it("never reaches a plugin from the server, the CLI or the library entry", () => {
    for (const entry of ["server.ts", "cli.ts", "index.ts", "wiki.ts"]) {
      const files = [...reached(join(src, entry))].map((f) => f.slice(src.length + 1).split(sep).join("/"));
      expect(files.filter((f) => f.startsWith("cobol/") || f.startsWith("jcl/")), entry).toEqual([]);
      // The walk follows imports: the entries that load plugins reach the catalog that loads them.
      if (entry !== "wiki.ts") expect(files, entry).toContain("plugins.ts");
      else expect(files).toContain("okf-compat.ts");
    }
  });

  it("reaches the COBOL modules from the COBOL plugin, and nothing of COBOL from the JCL plugin", () => {
    const cobol = [...reached(join(src, "cobol", "plugin.ts"))].map((f) => f.slice(src.length + 1).split(sep).join("/"));
    expect(cobol).toEqual(expect.arrayContaining(["cobol/parser.ts", "cobol/lineage-query.ts", "code-graph.ts"]));
    const jcl = [...reached(join(src, "jcl", "plugin.ts"))].map((f) => f.slice(src.length + 1).split(sep).join("/"));
    expect(jcl).toContain("jcl/model.ts");
    expect(jcl.filter((f) => f.startsWith("cobol/"))).toEqual([]);
  });
});
