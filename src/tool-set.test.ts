/**
 * `tools: core` (plan B3): a server that lists six tools, and refuses the rest with a
 * message that names the setting. Tested through a real MCP client.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import yaml from "js-yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Wiki } from "./wiki.js";
import { CORE_ADMIN_ACTIONS, CORE_TOOLS, createServer, toolDefinitions } from "./server.js";

let root: string;

async function connect(): Promise<Client> {
  const server = createServer(root);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  return client;
}

function setTools(value: string | undefined): void {
  const path = join(root, ".agent-wiki.yaml");
  const config = yaml.load(readFileSync(path, "utf-8")) as Record<string, unknown>;
  if (value === undefined) delete config.tools;
  else config.tools = value;
  writeFileSync(path, yaml.dump(config));
}

const text = (result: unknown) => ((result as { content: Array<{ text: string }> }).content[0]!.text);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tool-set-"));
  Wiki.init(root);
  delete process.env.AGENT_WIKI_TOOLS;
});
afterEach(() => {
  delete process.env.AGENT_WIKI_TOOLS;
  rmSync(root, { recursive: true, force: true });
});

describe("tools: core", () => {
  it("lists every tool by default", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(toolDefinitions().map((t) => t.name));
    expect(tools.length).toBeGreaterThan(10);
  });

  it("lists six tools, and wiki_admin with its core actions and their parameters only", async () => {
    setTools("core");
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...CORE_TOOLS]);

    const admin = tools.find((t) => t.name === "wiki_admin")!;
    const props = admin.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.action!.enum).toEqual([...CORE_ADMIN_ACTIONS]);
    expect(Object.keys(props).sort()).toEqual(
      ["action", "apply_fixes", "by", "claim", "excerpt_a", "excerpt_b", "kind", "limit", "note", "page", "page_a", "page_b", "winner", "withdraw"],
    );
    const listedActions = [...admin.description!.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1]);
    expect(listedActions.sort()).toEqual([...CORE_ADMIN_ACTIONS].sort());
    // The other tools are listed exactly as under tools: all.
    const full = toolDefinitions();
    for (const t of tools.filter((t) => t.name !== "wiki_admin")) expect(t).toEqual(full.find((f) => f.name === t.name));
  });

  it("serves the core tools and actions", async () => {
    setTools("core");
    const client = await connect();
    const written = await client.callTool({ name: "wiki_write", arguments: { page: "a.md", content: "---\ntitle: A\ntype: note\n---\nAlpha." } });
    expect(written.isError).toBeFalsy();
    const status = await client.callTool({ name: "wiki_admin", arguments: { action: "status" } });
    expect(status.isError).toBeFalsy();
    expect(JSON.parse(text(status)).pages.total).toBe(1);
  });

  it("refuses a tool it does not list, naming the setting", async () => {
    setTools("core");
    const client = await connect();
    const result = await client.callTool({ name: "wiki_list", arguments: {} });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Error: wiki_list is not available on this server: it lists the core tools only \(tools: core in \.agent-wiki\.yaml, or AGENT_WIKI_TOOLS=core\)\. Use raw_ingest, raw_read, wiki_read, wiki_write, wiki_search, wiki_admin, or set tools: all/);
    // Legacy names of hidden tools are refused too.
    expect((await client.callTool({ name: "wiki_rebuild", arguments: {} })).isError).toBe(true);
    expect((await client.callTool({ name: "batch", arguments: { operations: [] } })).isError).toBe(true);
  });

  it("refuses a wiki_admin action it does not list, naming the setting", async () => {
    setTools("core");
    const client = await connect();
    const result = await client.callTool({ name: "wiki_admin", arguments: { action: "rebuild" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/wiki_admin action "rebuild" is not available on this server: it lists the core actions only \(tools: core in \.agent-wiki\.yaml/);
    expect(text(result)).toMatch(/Use worklist, status, lint, verify, reconcile, dispute/);
  });

  it("can be set from the environment, which wins over the file", async () => {
    process.env.AGENT_WIKI_TOOLS = "core";
    expect((await (await connect()).listTools()).tools).toHaveLength(6);
    setTools("core");
    process.env.AGENT_WIKI_TOOLS = "all";
    expect((await (await connect()).listTools()).tools.length).toBeGreaterThan(6);
  });

  it("has a version of the skill that covers the core tools and actions, and no other", () => {
    const doc = readFileSync(join(import.meta.dirname, "..", "skills", "agent-wiki", "references", "core-tools.md"), "utf-8");
    const tools = [...doc.matchAll(/^\| [^|]+ \| `([a-z_]+)` \|/gm)].map((m) => m[1]);
    expect(tools).toEqual([...CORE_TOOLS]);
    const actions = new Set([...doc.matchAll(/"action":"([a-z-]+)"/g)].map((m) => m[1]));
    expect([...actions].sort()).toEqual([...CORE_ADMIN_ACTIONS].sort());
  });

  it("does not limit the CLI's handler", async () => {
    setTools("core");
    const { handleTool } = await import("./server.js");
    const wiki = new Wiki(root);
    expect(wiki.config.tools).toBe("core");
    expect(JSON.parse((await handleTool(wiki, "wiki_list", {})) as string)).toBeDefined();
  });
});
