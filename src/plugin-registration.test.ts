/**
 * A plugin registered in code (registerPlugin) is in every workspace's set, whatever the
 * workspace's `plugins` setting: a program that embeds agent-wiki opts in by registering.
 * Its query types are code_query types there. (A file of its own: the registry is global.)
 */

import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerPlugin, type CodeAnalysisPlugin } from "./code-analysis.js";
import { Wiki } from "./wiki.js";
import { handleTool, listedTools } from "./server.js";
import { loadWorkspacePlugins } from "./plugins.js";
import { withPlugins } from "./__tests__/use-plugins.js";

const root = mkdtempSync(join(tmpdir(), "plugin-registration-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const notes: CodeAnalysisPlugin = {
  id: "notes",
  languages: ["Notes"],
  extensions: [".note"],
  parse: (source) => source.split("\n"),
  normalize: () => ({ units: [], procedures: [], symbols: [], relations: [], diagnostics: [] }),
  generateWikiPages: () => [],
  queries: {
    lines: {
      description: "Count the lines of a raw file.",
      parameters: { file: { type: "string", description: "[lines] Raw file to count" } },
      run: async (args, context) => ({ plugin: context.pluginId, lines: (await context.readRaw(String(args.file)))?.split("\n").length ?? null }),
    },
  },
};

describe("a plugin registered in code", () => {
  it("is in a workspace that names no plugin, with its query type and parameters", async () => {
    registerPlugin(notes);
    const wiki = Wiki.init(join(root, "ws"));
    expect(wiki.config.plugins.enabled).toEqual([]);
    wiki.rawAdd("a.note", { content: "one\ntwo\nthree" });
    const result = JSON.parse((await handleTool(wiki, "code_query", { query_type: "lines", file: "a.note" })) as string);
    expect(result).toEqual({ plugin: "notes", lines: 3 });
    const query = listedTools("all", await loadWorkspacePlugins(wiki)).find((t) => t.name === "code_query")!;
    expect(query.inputSchema.properties.query_type!.enum).toContain("lines");
    expect(query.inputSchema.properties.file).toEqual({ type: "string", description: "[lines] Raw file to count" });
  });

  it("is not asked to parse its files when it builds no graph", async () => {
    registerPlugin(notes);
    await withPlugins(async () => {
      const wiki = Wiki.init(join(root, "impact"));
      wiki.rawAdd("ORDERS.cbl", {
        content: [
          "       IDENTIFICATION DIVISION.",
          "       PROGRAM-ID. ORDERS.",
          "       PROCEDURE DIVISION.",
          "           CALL 'BILLING'.",
          "           STOP RUN.",
        ].join("\n"),
      });
      await handleTool(wiki, "code_parse", { path: "ORDERS.cbl" });
      wiki.rawAdd("a.note", { content: "one" });
      // impact over every graph: notes builds none, so a.note is not part of what it read.
      const impact = JSON.parse((await handleTool(wiki, "code_query", { query_type: "impact", node_id: "ORDERS" })) as string);
      expect(impact.freshness).toBeUndefined();
    }, "cobol");
  });
});
