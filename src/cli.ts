#!/usr/bin/env node

/**
 * CLI entry point for agent-wiki.
 *
 * Usage:
 *   npx @agent-wiki/cli                  # start MCP server (stdio)
 *   npx @agent-wiki/cli --wiki-path /kb  # custom wiki root
 *   npx @agent-wiki/cli init ./my-kb     # initialize a new knowledge base
 *   npx @agent-wiki/cli init ./demo --demo  # a workspace with something in it
 *   npx @agent-wiki/cli raw-add notes.md # add a source file (or its next version)
 */

import { Command } from "commander";
import { existsSync, mkdirSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { Wiki } from "./wiki.js";
import { runServer, handleTool, isWriteCall, toolDefinitions } from "./server.js";
import {
  clearDefault, describeSource, NoKnowledgeBaseError, readDefault, resolveKnowledgeBase, saveDefault, userConfigPath,
} from "./kb-resolve.js";
import { withWriteLock } from "./write-lock.js";
import { allToolDefinitions, formatToolHelp, formatToolList, renderToolsReference } from "./tool-docs.js";
import { loadWorkspacePlugins } from "./plugins.js";
import { checkRequired, errorLine, exitCodeFor, EXIT_USAGE, readToolArgs, UsageError } from "./cli-args.js";
import { VERSION } from "./version.js";
import { copySkillReferences, PACKAGE_NAME, setMcpServerEntry } from "./skill-install.js";
import {
  formatDemoCreated, formatRawAdd, formatRawRefresh, formatSearch, formatStatus, formatWorklist,
  type RawAddOutput, type RawRefreshOutput, type SearchOutput, type WorklistOutput,
} from "./cli-format.js";
import type { WorkspaceStatus } from "./status.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const program = new Command();

const KB_OPTION =
  "Knowledge base: the directory that holds .agent-wiki.yaml. Default: AGENT_WIKI_PATH, else the nearest " +
  "one from the current directory upward, else the one saved by `agent-wiki use`";

/** End the command on an error: one line on stderr, and the exit code that says whose fault
 *  it was (src/cli-args.ts: 2 for a command that was wrong, 1 for one that failed). */
function fail(err: unknown): never {
  console.error(errorLine(err));
  process.exit(exitCodeFor(err));
}

interface KbOpts { wikiPath?: string; workspace?: string }

/**
 * The config root of the knowledge base a command works on (src/kb-resolve.ts). When there
 * is none, the command stops here, before anything is written: it never makes a
 * knowledge base out of the current directory.
 */
function kbRoot(opts: KbOpts): string {
  try {
    return resolveKnowledgeBase({ flag: opts.wikiPath }).root;
  } catch (err) {
    fail(err);
  }
}

/**
 * The config root the MCP server runs on. A path given with -w is used as it is, and with
 * none the server falls back to the current directory, as it always has: a client may
 * start the server first and call wiki_admin action:init after. In between, the server
 * finds a knowledge base the way the commands do.
 */
function serveRoot(flag: string | undefined): string {
  if (flag !== undefined) return flag;
  try {
    return resolveKnowledgeBase().root;
  } catch (err) {
    if (!(err instanceof NoKnowledgeBaseError)) throw err;
    if (err.reason === "none") return ".";
    console.error(`Error: ${err.message}`);
    process.exit(EXIT_USAGE);
  }
}

/** The knowledge base, for a command that only reads. */
function openWiki(opts: KbOpts): Wiki {
  return new Wiki(kbRoot(opts), opts.workspace);
}

/**
 * Run `fn` on the knowledge base with its write lock held. The Wiki is made inside the
 * lock, so what it loads when made (the vector index) is what the last writer left.
 */
async function writing<T>(opts: KbOpts, what: string, fn: (wiki: Wiki) => Promise<T> | T): Promise<T> {
  const root = kbRoot(opts);
  const workspace = Wiki.loadConfig(root, opts.workspace).workspace;
  return withWriteLock(workspace, () => fn(new Wiki(root, opts.workspace)), { what });
}

/** Call a tool as the CLI does: on the resolved knowledge base, under the write lock if it writes. */
async function callTool(opts: KbOpts, name: string, args: Record<string, unknown>): Promise<Awaited<ReturnType<typeof handleTool>>> {
  if (!isWriteCall(name, args)) return handleTool(openWiki(opts), name, args);
  const action = typeof args.action === "string" ? ` action:${args.action}` : "";
  return writing(opts, `${name}${action}`, (wiki) => handleTool(wiki, name, args));
}


program
  .name("agent-wiki")
  .description(
    "Agent-driven knowledge base — structured Markdown wiki with MCP server.\n" +
    "raw/ = immutable sources | wiki/ = mutable knowledge | schemas/ = templates"
  )
  .version(VERSION)
  .option("--json", "Output JSON instead of human-readable text")
  // A command line commander refuses (unknown option, missing argument) is the caller's
  // mistake: exit 2, like the other mistakes. --help and --version still exit 0.
  // Subcommands take this over when they are made, so it comes before them.
  .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : EXIT_USAGE));

// `help <tool>` is ours (below); commander's own `help <command>` is folded into it.
program.helpCommand(false);

// Default command: start MCP server
program
  .command("serve", { isDefault: true })
  .description("Start MCP server (stdio transport)")
  .option("-w, --wiki-path <path>", "Path to config root (where .agent-wiki.yaml lives)")
  .option("--workspace <path>", "Workspace directory for all data (wiki/, raw/, schemas/). Overrides config and env.")
  .action(async (opts: { wikiPath?: string; workspace?: string }) => {
    await runServer(serveRoot(opts.wikiPath), opts.workspace);
  });

// Init
program
  .command("init [path]")
  .description("Initialize a new knowledge base")
  .option("--workspace <path>", "Separate workspace directory for data (wiki/, raw/, schemas/)")
  .option("--demo", "Fill it with a small invented example in which each kind of worklist item occurs once")
  .action(async (path: string | undefined, opts: { workspace?: string; demo?: boolean }) => {
    const target = path ?? ".";
    const ws = opts.workspace;
    if (opts.demo) {
      try {
        const { createDemo } = await import("./demo.js");
        const demo = await createDemo(target, ws);
        if (program.opts().json) console.log(JSON.stringify({ ok: true, ...demo }));
        else console.log(formatDemoCreated(target, demo.pages.length, demo.raw.length, demo.inbox, demo.workspace));
      } catch (err) {
        fail(err);
      }
      return;
    }
    try {
      Wiki.init(target, ws);
    } catch (err) {
      fail(err);
    }
    if (program.opts().json) {
      console.log(JSON.stringify({ ok: true, configRoot: target, workspace: ws ?? target }));
    } else {
      console.log(`Knowledge base initialized:`);
      console.log(`  Config:    ${target}/.agent-wiki.yaml`);
      if (ws) {
        console.log(`  Workspace: ${ws}/`);
      }
      console.log("  wiki/     — Mutable Markdown pages (agent-managed)");
      console.log("  raw/      — Immutable source documents (write-once)");
      console.log("  schemas/  — Entity templates (person, concept, event, ...)");
    }
  });

// Which knowledge base
program
  .command("use [path]")
  .description(
    "Save a knowledge base as the default: the one a command works on when it is given no -w,\n" +
    "AGENT_WIKI_PATH is not set and the current directory is not inside a knowledge base.\n" +
    "With no path: show which knowledge base a command run here would use, and why.\n" +
    "Examples:\n" +
    "  use ~/knowledge\n" +
    "  use\n" +
    "  use --clear"
  )
  .option("--clear", "Forget the saved default")
  .action((path: string | undefined, opts: { clear?: boolean }) => {
    const json = program.opts().json === true;
    try {
      if (opts.clear) {
        if (path !== undefined) {
          console.error("Error: give a path or --clear, not both.");
          process.exit(EXIT_USAGE);
        }
        const previous = clearDefault();
        if (json) console.log(JSON.stringify({ ok: true, cleared: previous }));
        else console.log(previous ? `Forgot the default knowledge base (${previous}).` : "No default knowledge base was saved.");
        return;
      }
      if (path !== undefined) {
        const root = saveDefault(path);
        if (json) console.log(JSON.stringify({ ok: true, default: root, config: userConfigPath() }));
        else {
          console.log(`Default knowledge base: ${root}`);
          console.log(`  saved in ${userConfigPath()}`);
          console.log("  -w, AGENT_WIKI_PATH and a knowledge base around the current directory come before it.");
        }
        return;
      }
      const kb = resolveKnowledgeBase();
      if (json) console.log(JSON.stringify({ ok: true, root: kb.root, source: kb.source, default: readDefault() }));
      else {
        console.log(`${kb.root}`);
        console.log(`  ${describeSource(kb.source)}`);
      }
    } catch (err) {
      fail(err);
    }
  });

// Search
program
  .command("search <query>")
  .description("Search wiki pages by keyword")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .option("-n, --limit <n>", "Max results", "10")
  .action(async (query: string, opts: { wikiPath?: string; workspace?: string; limit: string }) => {
    // The same search an agent gets: with how far the answer can be trusted, and what to
    // write when nothing is found.
    const result = await callTool(opts, "wiki_search", { query, limit: parseInt(opts.limit, 10) || 10 });
    if (program.opts().json) {
      console.log(result);
      return;
    }
    console.log(formatSearch(JSON.parse(result as string) as SearchOutput));
  });

// List wiki pages
program
  .command("list")
  .description("List all wiki pages")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .option("-t, --type <type>", "Filter by entity type")
  .option("--tag <tag>", "Filter by tag")
  .action((opts: { wikiPath?: string; workspace?: string; type?: string; tag?: string }) => {
    const wiki = openWiki(opts);
    const pages = wiki.list(opts.type, opts.tag);
    if (program.opts().json) {
      console.log(JSON.stringify({ pages, count: pages.length }, null, 2));
      return;
    }
    if (pages.length === 0) {
      console.log("No pages.");
      return;
    }
    console.log(`${pages.length} pages:`);
    for (const p of pages) {
      console.log(`  ${p}`);
    }
  });

// List raw sources
program
  .command("raw-list")
  .description("List all raw source documents")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action((opts: { wikiPath?: string; workspace?: string }) => {
    const wiki = openWiki(opts);
    const docs = wiki.rawList();
    if (program.opts().json) {
      console.log(JSON.stringify({ documents: docs, count: docs.length }, null, 2));
      return;
    }
    if (docs.length === 0) {
      console.log("No raw documents.");
      return;
    }
    console.log(`${docs.length} raw documents:`);
    for (const d of docs) {
      const url = d.sourceUrl ? ` (${d.sourceUrl})` : "";
      console.log(`  ${d.path} — ${formatBytes(d.size)}${url}`);
    }
  });

// Add a source file
program
  .command("raw-add <file>")
  .description(
    "Add a source file to raw/. When raw/ already has a file of that name, this one is added as its\n" +
    "next version (name_v2.md, ...) and the pages written from the earlier one are listed: they are due for a rewrite.",
  )
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .option("--name <name>", "Name in raw/ (default: the file's own name)")
  .option("-d, --description <text>", "What the file is")
  .action(async (file: string, opts: { wikiPath?: string; workspace?: string; name?: string; description?: string }) => {
    try {
      const result = await callTool(opts, "raw_add", {
        filename: opts.name ?? basename(file),
        source_path: resolve(file),
        description: opts.description,
        auto_version: true,
      });
      // An image comes back with a picture block for the agent; the text block is the result.
      const text = typeof result === "string" ? result : result.find((b) => b.type === "text")?.text ?? "{}";
      if (program.opts().json) console.log(text);
      else console.log(formatRawAdd(JSON.parse(text) as RawAddOutput, opts.name ?? basename(file)));
    } catch (err) {
      fail(err);
    }
  });

// Fetch sources again
program
  .command("raw-refresh [paths...]")
  .description(
    "Fetch raw files again from where they came from (a URL, a Confluence page, a Jira issue): all of " +
    "them, or the paths given. What changed upstream is added as the next version (name_v2.html, ...), " +
    "and the pages written from the earlier one are listed: they are due for a rewrite.",
  )
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (paths: string[], opts: { wikiPath?: string; workspace?: string }) => {
    try {
      const text = await callTool(opts, "raw_refresh", { paths }) as string;
      if (program.opts().json) console.log(text);
      else console.log(formatRawRefresh(JSON.parse(text) as RawRefreshOutput));
    } catch (err) {
      fail(err);
    }
  });

// Verify raw integrity
program
  .command("raw-verify")
  .description("Verify integrity of raw source documents (SHA-256)")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action((opts: { wikiPath?: string; workspace?: string }) => {
    const wiki = openWiki(opts);
    const results = wiki.rawVerify();
    if (program.opts().json) {
      const ok = results.filter(r => r.status === "ok").length;
      const corrupted = results.filter(r => r.status === "corrupted").length;
      const missingMeta = results.filter(r => r.status === "missing-meta").length;
      console.log(JSON.stringify({ results, ok, corrupted, missingMeta }, null, 2));
      return;
    }
    if (results.length === 0) {
      console.log("No raw documents to verify.");
      return;
    }
    let ok = 0, bad = 0, noMeta = 0;
    for (const r of results) {
      if (r.status === "ok") { ok++; }
      else if (r.status === "corrupted") {
        bad++;
        console.log(`  [CORRUPT] ${r.path}`);
      } else {
        noMeta++;
        console.log(`  [NO META] ${r.path}`);
      }
    }
    console.log(`\n${ok} ok, ${bad} corrupted, ${noMeta} missing metadata`);
  });

// Lint
program
  .command("lint")
  .description("Run health checks (contradictions, pages against their sources, orphans, broken links, integrity)")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (opts: { wikiPath?: string; workspace?: string }) => {
    // Lint writes its cache and the log, so it holds the write lock like any other writer.
    const report = await writing(opts, "lint", async (wiki) => {
      // The source check reads documents from the text kept for them; keep what is missing.
      if (wiki.config.lint.checkSources) await wiki.prepareSourceTexts(wiki.buildPageCache().values());
      return wiki.lint();
    }).catch((err: unknown) => {
      fail(err);
    });
    if (program.opts().json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    if (report.issues.length === 0) {
      console.log(`All ${report.pagesChecked} pages + ${report.rawChecked} raw files healthy.`);
      return;
    }
    console.log(`Checked ${report.pagesChecked} pages + ${report.rawChecked} raw files\n`);

    if (report.contradictions.length > 0) {
      console.log(`Contradictions (${report.contradictions.length}${report.contradictionsTruncated ? ", detection stopped early" : ""}):`);
      for (const c of report.contradictions) {
        console.log(`  ${c.pageA} vs ${c.pageB}: ${c.claim}${c.subject ? ` (about "${c.subject}")` : ""}`);
        console.log(`    "${c.excerptA}" vs "${c.excerptB}"`);
      }
      console.log();
    }

    const grouped: Record<string, typeof report.issues> = {};
    for (const issue of report.issues) {
      const cat = issue.category ?? "other";
      if (!grouped[cat]) grouped[cat] = [];
      grouped[cat].push(issue);
    }
    for (const [cat, issues] of Object.entries(grouped)) {
      console.log(`${cat} (${issues.length}):`);
      for (const issue of issues) {
        const icon = issue.severity === "error" ? "ERR" : issue.severity === "warning" ? "WARN" : "INFO";
        console.log(`  [${icon}] ${issue.page}: ${issue.message}`);
        if (issue.suggestion) console.log(`         -> ${issue.suggestion}`);
      }
      console.log();
    }
  });

// ── Generic tool call — direct handleTool() bypass ──────────
program
  .command("call <tool> [json]")
  .description(
    "Call any tool directly (bypasses MCP). The arguments are one JSON object: on the command\n" +
    "line, in a file (--args-file), or on stdin (-). Use a file or stdin for page content:\n" +
    "no shell quoting is involved.\n" +
    "The result is printed on stdout. Exit 0: done. Exit 1: the tool refused or failed.\n" +
    "Exit 2: the call was wrong (arguments, unknown tool, no knowledge base); nothing was done.\n" +
    "Examples:\n" +
    "  call wiki_search '{\"query\":\"BKDK\"}'\n" +
    "  call wiki_read '{\"page\":\"overview.md\"}'\n" +
    "  call wiki_write --args-file page.json\n" +
    "  call wiki_write - < page.json\n" +
    "  call raw_add '{\"filename\":\"notes.md\",\"source_path\":\"/path/to/file\"}'\n" +
    "  call code_parse '{\"path\":\"SAMPLE-D.cbl\"}'   (needs the cobol plugin: plugins: [cobol])\n" +
    "  call wiki_list\n" +
    "  call wiki_graph '{\"query_type\":\"backlinks\",\"page\":\"overview\"}'\n" +
    "  call raw_list"
  )
  .option("--args-file <path>", "Read the JSON arguments from a file (- for stdin)")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (tool: string, json: string | undefined, opts: { argsFile?: string; wikiPath?: string; workspace?: string }) => {
    try {
      const args = await readToolArgs({ inline: json, argsFile: opts.argsFile });
      // The tools a plugin adds and the older names of tools are not in this list; they
      // are left to the tool itself.
      checkRequired(tool, toolDefinitions().find((t) => t.name === tool)?.inputSchema.required as string[] | undefined, args);
      const result = await callTool(opts, tool, args);
      if (typeof result === "string") {
        console.log(result);
      } else {
        // ContentBlock[] — print text blocks, skip image blocks
        for (const block of result) {
          if (block.type === "text") {
            console.log(block.text);
          }
          // An image block is for an MCP client to show. Here the text block names the
          // file (`file`), and the agent opens it with its own reader.

        }
      }
    } catch (err) {
      fail(err);
    }
  });

// ── What the tools are ─────────────────────────────────────
/** The tools a call here can use: with a knowledge base, the ones it lists (the code tools
 *  only with a language plugin on); without one, all of them. */
async function toolsHere(opts: KbOpts): Promise<{ defs: Awaited<ReturnType<typeof allToolDefinitions>>; codeToolsOff: boolean }> {
  let root: string | null = null;
  try {
    root = resolveKnowledgeBase({ flag: opts.wikiPath }).root;
  } catch (err) {
    // Outside a knowledge base this is still worth answering: it is documentation.
    if (!(err instanceof NoKnowledgeBaseError) || err.reason !== "none") throw err;
  }
  if (root === null) return { defs: await allToolDefinitions(), codeToolsOff: false };
  const plugins = await loadWorkspacePlugins(new Wiki(root, opts.workspace));
  return { defs: toolDefinitions(plugins), codeToolsOff: plugins.size === 0 };
}

program
  .command("tools")
  .description(
    "List the tools `call` runs, one line each. In a knowledge base: the tools it has (the code\n" +
    "tools only with a language plugin on). `help <tool>` shows a tool's arguments."
  )
  .option("--markdown", "Print the full reference of every tool, as the skill ships it (references/tools.md)")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (opts: { markdown?: boolean; wikiPath?: string; workspace?: string }) => {
    try {
      if (opts.markdown) {
        process.stdout.write(renderToolsReference(await allToolDefinitions()));
        return;
      }
      const { defs, codeToolsOff } = await toolsHere(opts);
      if (program.opts().json) console.log(JSON.stringify({ tools: defs, count: defs.length }, null, 2));
      else console.log(formatToolList(defs, { codeToolsOff }));
    } catch (err) {
      fail(err);
    }
  });

program
  .command("help [name]")
  .description("Show a tool's description and arguments, or a command's options")
  .action(async (name: string | undefined) => {
    try {
      if (name === undefined) {
        program.outputHelp();
        return;
      }
      const command = program.commands.find((c) => c.name() === name);
      if (command) {
        command.outputHelp();
        return;
      }
      const def = (await allToolDefinitions()).find((t) => t.name === name);
      if (!def) throw new UsageError(`No tool or command named "${name}". agent-wiki tools lists the tools; agent-wiki --help lists the commands.`);
      if (program.opts().json) console.log(JSON.stringify(def, null, 2));
      else console.log(formatToolHelp(def));
    } catch (err) {
      fail(err);
    }
  });

program
  .command("import <path>")
  .description(
    "Import a knowledge bundle into wiki/.\n" +
    "Open Knowledge Format (OKF) v0.3 bundles are supported: a directory or a .zip.\n" +
    "The bundle is checked first; one that is not conformant is refused and nothing is written.\n" +
    "Examples:\n" +
    "  import ./acme-retail --dry-run\n" +
    "  import ./acme-retail.zip\n" +
    "  import ./acme-retail --overwrite"
  )
  .option("--format <format>", "Bundle format", "okf")
  .option("--overwrite", "Replace files that already exist in wiki/")
  .option("--dry-run", "Check and list what would be imported, write nothing")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (path: string, opts: { format: string; overwrite?: boolean; dryRun?: boolean; wikiPath?: string; workspace?: string }) => {
    try {
      const result = await callTool(opts, "wiki_admin", {
        action: "import",
        path,
        format: opts.format,
        overwrite: opts.overwrite === true,
        dry_run: opts.dryRun === true,
      });
      const report = JSON.parse(result as string) as {
        ok: boolean; dryRun: boolean; refused?: string; imported: string[]; conflicts: string[];
        skipped: Array<{ path: string; reason: string }>;
        bundle: { title?: string; okf_version?: string; concepts: number; other_markdown: number; assets: number };
        findings: Array<{ level: string; code: string; path: string; line?: number; message: string }>;
      };
      if (program.opts().json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const b = report.bundle;
        console.log(`Bundle: ${b.title ?? "(untitled)"}${b.okf_version ? `, OKF ${b.okf_version}` : ""}`);
        console.log(`  ${b.concepts} concepts, ${b.other_markdown} other Markdown files, ${b.assets} assets`);
        for (const f of report.findings) {
          const where = f.path === "" ? "(bundle)" : f.path + (f.line ? `:${f.line}` : "");
          console.log(`  ${f.level.padEnd(7)} ${f.code}  ${where}  ${f.message}`);
        }
        for (const c of report.conflicts) console.log(`  exists  ${c}`);
        if (report.ok) {
          console.log(report.dryRun
            ? `Dry run: ${report.imported.length} files would be imported, ${report.skipped.length} skipped. Nothing was written.`
            : `Imported ${report.imported.length} files into wiki/, ${report.skipped.length} skipped. Index rebuilt.`);
        } else {
          console.log(`Not imported: ${report.refused}`);
        }
      }
      if (!report.ok) process.exit(1);
    } catch (err) {
      fail(err);
    }
  });

program
  .command("export")
  .description(
    "Export the workspace as a knowledge bundle.\n" +
    "Writes an Open Knowledge Format (OKF) v0.3 bundle: wikilinks become Markdown links,\n" +
    "sources become resource mappings, and cited raw files are copied to references/raw/.\n" +
    "The workspace itself is not changed.\n" +
    "Examples:\n" +
    "  export --out ./bundle\n" +
    "  export --out ./bundle --overwrite"
  )
  .requiredOption("--out <dir>", "Directory to write the bundle to")
  .option("--format <format>", "Bundle format", "okf")
  .option("--overwrite", "Replace an earlier export in the output directory")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (opts: { out: string; format: string; overwrite?: boolean; wikiPath?: string; workspace?: string }) => {
    try {
      const result = await callTool(opts, "wiki_admin", {
        action: "export",
        out: opts.out,
        format: opts.format,
        overwrite: opts.overwrite === true,
      });
      const report = JSON.parse(result as string) as {
        ok: boolean; out: string; refused?: string; written: string[];
        skipped: Array<{ path: string; reason: string }>;
        links_converted: number; links_unresolved: Array<{ page: string; link: string }>;
        bundle: { title: string; okf_version: string; concepts: number; other_markdown: number; assets: number; raw_files: number };
        findings: Array<{ level: string; code: string; path: string; line?: number; message: string }>;
      };
      if (program.opts().json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const b = report.bundle;
        console.log(`Bundle: ${b.title}, OKF ${b.okf_version}`);
        console.log(`  ${b.concepts} concepts, ${b.other_markdown} other Markdown files, ${b.assets} assets, ${b.raw_files} raw files`);
        console.log(`  ${report.links_converted} wikilinks converted, ${report.links_unresolved.length} without a target (written as text)`);
        for (const u of report.links_unresolved) console.log(`  no target  ${u.page}  [[${u.link}]]`);
        for (const f of report.findings) {
          const where = f.path === "" ? "(bundle)" : f.path + (f.line ? `:${f.line}` : "");
          console.log(`  ${f.level.padEnd(7)} ${f.code}  ${where}  ${f.message}`);
        }
        console.log(report.ok || report.written.length > 0
          ? `${report.ok ? "Exported" : "Written, but not conformant:"} ${report.written.length} files to ${report.out}`
          : `Not exported: ${report.refused}`);
        if (!report.ok && report.written.length > 0) console.log(report.refused);
      }
      if (!report.ok) process.exit(1);
    } catch (err) {
      fail(err);
    }
  });

program
  .command("status")
  .description(
    "The state of the workspace on one screen: pages and how many cite sources, raw files\n" +
    "and how many are cited, what is due by kind, when lint last ran, the version."
  )
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (opts: { wikiPath?: string; workspace?: string }) => {
    try {
      const result = await callTool(opts, "wiki_admin", { action: "status" });
      if (program.opts().json) {
        console.log(result);
        return;
      }
      console.log(formatStatus(JSON.parse(result as string) as WorkspaceStatus));
    } catch (err) {
      fail(err);
    }
  });

program
  .command("worklist")
  .description(
    "List what needs attention, most urgent first:\n" +
    "  rewrite    a page cites a source that has changed, is gone or has a newer version\n" +
    "  reconcile  two pages state different things\n" +
    "  review     a page is past its stale_after, or was changed after its last review\n" +
    "  parse      a code file whose latest version is not parsed (with a language plugin on)\n" +
    "  ingest     a raw file that no page cites yet\n" +
    "Within a kind, pages that many other pages rest on come first."
  )
  .option("--kind <kind>", "Only rewrite, reconcile, review, parse or ingest")
  .option("--limit <n>", "Max items", "50")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (opts: { kind?: string; limit: string; wikiPath?: string; workspace?: string }) => {
    try {
      const result = await callTool(opts, "wiki_admin", { action: "worklist", kind: opts.kind, limit: parseInt(opts.limit, 10) || 50 });
      const list = JSON.parse(result as string) as WorklistOutput;
      if (program.opts().json) {
        console.log(JSON.stringify(list, null, 2));
        return;
      }
      console.log(formatWorklist(list));
    } catch (err) {
      fail(err);
    }
  });

program
  .command("verify <page>")
  .description(
    "Record that a page was reviewed against its sources (OKF `verified`).\n" +
    "Appends a review event; the page text and its other metadata are not changed.\n" +
    "A review counts until the page content changes: after a rewrite the page is\n" +
    "unverified again until someone reviews the new text.\n" +
    "Examples:\n" +
    "  verify concept-yolo --by human:ana\n" +
    "  verify concept-yolo --by process:nightly-check"
  )
  .requiredOption("--by <actor>", "Who reviewed it: human:<id>, process:<id> or <producer>/<version>")
  .option("-w, --wiki-path <path>", KB_OPTION)
  .option("--workspace <path>", "Workspace directory override")
  .action(async (page: string, opts: { by: string; wikiPath?: string; workspace?: string }) => {
    try {
      const result = await callTool(opts, "wiki_admin", { action: "verify", page, by: opts.by });
      const r = JSON.parse(result as string) as { page: string; verified: { by: string; at: string }; trust_tier: string };
      if (program.opts().json) console.log(JSON.stringify(r, null, 2));
      else console.log(`${r.page}: verified by ${r.verified.by} at ${r.verified.at}. Trust tier: ${r.trust_tier}.`);
    } catch (err) {
      fail(err);
    }
  });

// ── Install as skill for various agent harnesses ─────────
program
  .command("install <target>")
  .description(
    "Install agent-wiki as a skill for an agent harness.\n" +
    "Targets:\n" +
    "  aceclaw      — Copy skill to ~/.aceclaw/skills/agent-wiki/\n" +
    "  claude-code  — Copy plugin to ~/.claude/plugins/agent-wiki/"
  )
  .option("--wiki-path <path>", "Wiki path to embed in MCP config (default: current directory)")
  .action((target: string, opts: { wikiPath?: string }) => {
    // Skill sources live next to dist/ in the package root
    const pkgRoot = join(__dirname, "..");

    /** Read version from an installed SKILL.md frontmatter. Returns null if not found. */
    function readInstalledVersion(skillPath: string): string | null {
      if (!existsSync(skillPath)) return null;
      const content = readFileSync(skillPath, "utf-8");
      const m = content.match(/^version:\s*"?([^"\n]+)"?\s*$/m);
      return m ? m[1] : null;
    }

    /** Stamp VERSION placeholder in SKILL.md content and write to dest. */
    function installSkill(src: string, dest: string): void {
      let content = readFileSync(src, "utf-8");
      content = content.replace("${VERSION}", VERSION);
      writeFileSync(dest, content);
    }

    /** Print install/upgrade status line. */
    function printStatus(destSkill: string, label: string): void {
      const oldVersion = readInstalledVersion(destSkill);
      if (oldVersion && oldVersion !== VERSION) {
        console.log(`${label} upgraded: ${oldVersion} -> ${VERSION}`);
      } else if (oldVersion === VERSION) {
        console.log(`${label} already at v${VERSION} (reinstalled)`);
      } else {
        console.log(`${label} installed: v${VERSION}`);
      }
    }

    if (target === "aceclaw") {
      const skillDir = join(homedir(), ".aceclaw", "skills", "agent-wiki");
      const destSkill = join(skillDir, "SKILL.md");
      const srcSkill = join(pkgRoot, "skills", "aceclaw", "SKILL.md");

      if (!existsSync(srcSkill)) {
        console.error(`Error: skill source not found at ${srcSkill}`);
        process.exit(1);
      }

      // Detect existing version before overwriting
      printStatus(destSkill, "Skill");

      // Copy SKILL.md with version stamp
      mkdirSync(skillDir, { recursive: true });
      installSkill(srcSkill, destSkill);
      console.log(`  ${destSkill}`);

      // Add MCP server config to ~/.aceclaw/mcp-servers.json
      const mcpPath = join(homedir(), ".aceclaw", "mcp-servers.json");
      let mcpConfig: Record<string, unknown> = {};
      if (existsSync(mcpPath)) {
        try { mcpConfig = JSON.parse(readFileSync(mcpPath, "utf-8")); } catch { /* ignore */ }
      }

      const servers = (mcpConfig.mcpServers ?? mcpConfig) as Record<string, unknown>;
      const entry = setMcpServerEntry(servers, resolve(opts.wikiPath ?? "."));
      if (entry === "kept") {
        console.log(`MCP server already configured in ${mcpPath}`);
      } else {
        // Write back — use mcpServers key if it was already used, else top-level
        const output = mcpConfig.mcpServers ? mcpConfig : { mcpServers: servers };
        mkdirSync(dirname(mcpPath), { recursive: true });
        writeFileSync(mcpPath, JSON.stringify(output, null, 2) + "\n");
        console.log(entry === "added" ? `MCP server added: ${mcpPath}` : `MCP server now runs ${PACKAGE_NAME}, the package's new name: ${mcpPath}`);
      }

      console.log("\nRestart AceClaw daemon to activate:");
      console.log("  aceclaw daemon restart");

    } else if (target === "claude-code") {
      const pluginDir = join(homedir(), ".claude", "plugins", "agent-wiki");
      const destSkill = join(pluginDir, "skills", "agent-wiki", "SKILL.md");
      const srcPlugin = join(pkgRoot, ".claude-plugin");
      const srcSkills = join(pkgRoot, "skills", "agent-wiki");

      if (!existsSync(srcPlugin) || !existsSync(srcSkills)) {
        console.error(`Error: plugin source not found in ${pkgRoot}`);
        process.exit(1);
      }

      // Detect existing version before overwriting
      printStatus(destSkill, "Plugin");

      // Copy plugin structure with version stamp
      mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
      mkdirSync(join(pluginDir, "skills", "agent-wiki", "references"), { recursive: true });
      cpSync(join(srcPlugin, "plugin.json"), join(pluginDir, ".claude-plugin", "plugin.json"));
      installSkill(join(srcSkills, "SKILL.md"), destSkill);
      copySkillReferences(srcSkills, join(pluginDir, "skills", "agent-wiki"));

      console.log(`  ${pluginDir}/`);
      console.log("\nEnable in Claude Code:");
      console.log("  claude --plugin-dir " + pluginDir);

    } else {
      fail(new UsageError(`Unknown target: ${target}. Available targets: aceclaw, claude-code.`));
    }
  });

program
  .command("web")
  .description("Open the realtime 3D knowledge graph viewer")
  .option("-w, --wiki-path <path>", "Path to the wiki directory (default: the wiki/ of the knowledge base found as for the other commands, else the current directory)")
  .option("--workspace <path>", "Where the workspace's indexes are, for page trust (default: the wiki directory's parent)")
  .option("-p, --port <n>", "HTTP port", "4711")
  .option("--host <host>", "Bind host", "127.0.0.1")
  .option("--open", "Open the browser on startup")
  .action((opts: { wikiPath?: string; workspace?: string; port: string; host: string; open?: boolean }) => {
    const cliPath = fileURLToPath(new URL("../graph-viewer/dist/cli.js", import.meta.url));
    if (!existsSync(cliPath)) {
      console.error("Graph viewer not built. Run: npm run build:graph");
      process.exit(1);
    }
    // The viewer shows any directory of Markdown, so -w names the wiki directory itself.
    // With none, it shows the knowledge base the other commands would use; outside one,
    // the current directory, as before.
    let wikiDir = opts.wikiPath;
    let workspace = opts.workspace;
    if (wikiDir === undefined) {
      try {
        const config = Wiki.loadConfig(resolveKnowledgeBase().root, opts.workspace);
        wikiDir = config.wikiDir;
        workspace ??= config.workspace;
      } catch (err) {
        if (!(err instanceof NoKnowledgeBaseError)) throw err;
        if (err.reason !== "none") {
          console.error(`Error: ${err.message}`);
          process.exit(EXIT_USAGE);
        }
        wikiDir = ".";
      }
    }
    const args = ["--wiki-path", wikiDir, "--port", opts.port, "--host", opts.host];
    if (workspace) args.push("--workspace", workspace);
    if (opts.open) args.push("--open");
    const child = spawn(process.execPath, [cliPath, ...args], { stdio: "inherit" });
    child.on("exit", (code) => process.exit(code ?? 0));
  });

// Whatever a command did not catch itself still ends as one line and an exit code.
program.parseAsync().catch(fail);

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
