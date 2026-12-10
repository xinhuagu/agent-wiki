/**
 * MCP Server — Exposes Agent Wiki as tools to any MCP-compatible agent.
 *
 * Architecture (Karpathy LLM Wiki, upgraded):
 *
 *   raw/  → Immutable source layer (raw_add, raw_list, raw_read, raw_verify)
 *   wiki/ → Mutable knowledge layer (read, write, delete, search, lint, synthesize)
 *
 * The agent IS the LLM. This server is pure data operations.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { applyTrust, type TrustedResult, buildSearchEnvelope, downgradeForContradictions, downgradeForLifecycle, downgradeForReadPage, downgradeForSourceDrift, downgradeForSourceMismatch, PROVENANCE_LIMIT } from "./evidence-search.js";
import { lifecycleConcerns, okfLifecycle, okfTrust, parseOkfTimestamp } from "./okf-compat.js";
import { rankByCurrency } from "./search-currency.js";
import { buildWorklist, WORKLIST_KINDS, type WorklistKind } from "./worklist.js";
import { importOkfBundle } from "./okf-import.js";
import { exportOkfBundle } from "./okf-export.js";
import type { SearchResult } from "./search.js";
import { rotateEventLog, summarizeLastWeek } from "./evidence-write-log.js";
import { appendSearchEvent, rotateSearchLog } from "./evidence-search-log.js";
import { runEvidenceReport } from "./evidence-report.js";
import { migrateExistingPagesForEvidence } from "./evidence-migration.js";
import { absentDeterministic, strongDeterministic, type EvidenceEnvelope } from "./evidence.js";
import { fileFreshness, graphFreshness, withFreshness, type CodeFreshness } from "./code-freshness.js";
import { buildOkfPackageReport, runOkfPackageReport } from "./okf.js";
import { join, resolve, basename, extname, posix } from "node:path";
import { rawVersionOf } from "./raw-version.js";
import { createHash } from "node:crypto";
import { Wiki, type ToolSet, type SourceCheckEntry, describeSourceDrift, isDisputePage, isReconciliationPage, isSystemPage, pageKey, splitSections, buildToc, findSectionByHeading, matchSimpleGlob, safePath, type Contradiction, type WikiPage } from "./wiki.js";
import { computeWikiGraph, runWikiGraphQuery, WIKI_GRAPH_QUERY_TYPES } from "./wiki-graph.js";
import { extractDocument, chunkSegments, guessMime, type ExtractionSegment } from "./extraction.js";
import matter from "gray-matter";
import { VERSION } from "./version.js";
import { RequestQueue } from "./queue.js";
import { withWriteLock, WriteWatch } from "./write-lock.js";
import { PluginSet, parsedArtifactStem, summarizeModel, type CodeAnalysisPlugin, type CodeQuery } from "./code-analysis.js";
import { loadWorkspacePlugins, noPluginFor, noPluginsEnabled, pluginNote, workspacePlugins } from "./plugins.js";
import { canonicalNodeId, deserializeGraph, displayLabel, graphEdgesFrom, graphImpactOf, mergeGraphs } from "./code-graph.js";
import type { CodeProcedure, CodeRelation, NormalizedCodeModel } from "./code-analysis.js";
import type { GraphDiagnostic, GraphEdge, GraphNode, KnowledgeGraph, NodeKind, SerializedGraph } from "./code-graph.js";
import { recordDispute, withdrawDispute } from "./disputes.js";
import { disputeCandidates } from "./dispute-candidates.js";
import { buildStatus, pagesWithoutSources } from "./status.js";
import { embeddingStatus } from "./embeddings.js";

/** Contradictions listed in a wiki_admin lint response; the worklist has all of them. */
const MAX_LINT_CONTRADICTIONS_LISTED = 50;

export function createServer(wikiPath?: string, workspace?: string): Server {
  const wiki = new Wiki(wikiPath, workspace);
  const note = pluginNote(wiki.config);
  if (note) console.error(`[agent-wiki] ${note}`);
  const server = new Server(
    { name: "agent-wiki", version: VERSION },
    { capabilities: { tools: {} } }
  );

  // ── List Tools ──────────────────────────────────────────────

  // The code tools are listed only when the workspace uses a language plugin (src/plugins.ts).
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listedTools(wiki.config.tools, await loadWorkspacePlugins(wiki)),
  }));

  // ── Call Tool (with concurrency control) ────────────────────

  const queue = new RequestQueue();
  // The server keeps its search index in memory; a CLI call or a second server may write
  // to the same workspace in between.
  const watch = new WriteWatch(wiki.config.workspace);

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    const params = args as Record<string, unknown>;

    const isWrite = isWriteCall(name, params);

    const refused = notListed(wiki.config.tools, name, params);
    if (refused) return { content: [{ type: "text" as const, text: `Error: ${refused}` }], isError: true };

    const run = async () => {
      try {
        // The queue orders this process's calls; the lock in runTool keeps out other
        // processes writing to the same workspace (a CLI call, a second server).
        const result = await runTool(wiki, name, params, undefined, watch);
        if (typeof result === "string") {
          return { content: [{ type: "text" as const, text: result }] };
        }
        return { content: result };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${msg}` }],
          isError: true,
        };
      }
    };

    return isWrite ? queue.write(run) : queue.read(run);
  });

  return server;
}

// ── Which calls write ─────────────────────────────────────────

/** Tools that mutate state. The server runs them one at a time, and every caller takes the
 *  workspace's write lock around them (runTool). */
const WRITE_TOOLS = new Set([
  // Consolidated public tools
  "raw_ingest",    // add/fetch/import_confluence/import_jira all mutate raw/
  "wiki_admin",    // init/rebuild/lint all mutate state (config is read-only but routed through write queue for safety)
  "knowledge_ingest", // batch/digest_write both mutate state
  // Public tools retained from the original surface (write classification unchanged)
  "wiki_write", "wiki_delete",
  // Legacy aliases (not in public surface but remain functional for backward compatibility)
  "raw_add", "raw_fetch", "raw_import_confluence", "raw_import_jira", "raw_refresh",
  "wiki_init", "wiki_rebuild",
  "wiki_lint", // writes .lint-cache.json + log.md
  "wiki_reconcile", "wiki_verify", "wiki_import",
  "wiki_dispute", // records or withdraws a dispute: a page, the log, the indexes
  "wiki_evidence_report", // with write: true, writes evidence-report.md
  "code_parse", // writes parsed artifacts under raw/parsed/
  "knowledge_ingest_batch", // writes to raw/ and raw/digest-packs/
  "knowledge_digest_write", // writes to wiki/
]);

/** Whether a call mutates the workspace. A batch does when any of its operations does;
 *  a malformed batch does not (handleTool answers it with a validation error). */
export function isWriteCall(name: string, args: Record<string, unknown>): boolean {
  if (name === "batch") {
    const ops = args.operations;
    return Array.isArray(ops) && ops.some((op: any) => WRITE_TOOLS.has(op?.tool));
  }
  return WRITE_TOOLS.has(name);
}

/**
 * handleTool, with the workspace's write lock held around a call that writes. This is the
 * entry point for anything that serves a caller: the CLI, where every call is a process of
 * its own, and the MCP server, which may share a workspace with either.
 * handleTool itself takes no lock: it calls itself (batch, wiki_admin), and the lock is
 * not re-entrant.
 */
export async function runTool(
  wiki: Wiki,
  name: string,
  args: Record<string, unknown>,
  opts?: HandleToolOpts,
  /** For a caller that keeps `wiki` between calls: forget what it holds in memory when
   *  another process has written to the workspace since the last call. */
  watch?: WriteWatch,
): Promise<string | ContentBlock[]> {
  if (!isWriteCall(name, args)) {
    if (watch?.othersWrote()) wiki.refreshFromDisk();
    return handleTool(wiki, name, args, opts);
  }
  const action = typeof args.action === "string" ? ` action:${args.action}` : "";
  return withWriteLock(wiki.config.workspace, (turn) => {
    if (watch?.othersWroteBefore(turn)) wiki.refreshFromDisk();
    return handleTool(wiki, name, args, opts);
  }, { what: `${name}${action}` });
}

// ── Tool list ─────────────────────────────────────────────────

/** The tools `tools: core` lists (plan B3): enough to put material in, ask a question
 *  and see what is due. The handlers are the same; only what is listed changes. */
export const CORE_TOOLS: readonly string[] = ["raw_ingest", "raw_read", "wiki_read", "wiki_write", "wiki_search", "wiki_admin"];
/** The wiki_admin actions `tools: core` offers. */
export const CORE_ADMIN_ACTIONS: readonly string[] = ["worklist", "status", "lint", "verify", "reconcile", "dispute"];

const CORE_SETTING = "tools: core in .agent-wiki.yaml, or AGENT_WIKI_TOOLS=core";

/** The tools a server lists under a tool set. Under `core`, wiki_admin shows only its core
 *  actions and their parameters. */
export function listedTools(set: ToolSet, plugins: PluginSet = new PluginSet()): ToolDefinition[] {
  const all = toolDefinitions(plugins);
  if (set !== "core") return all;
  return all.filter((t) => CORE_TOOLS.includes(t.name)).map((t) => (t.name === "wiki_admin" ? coreAdmin(t) : t));
}

/** wiki_admin as `tools: core` lists it: the description lines and parameters of the core
 *  actions only. A parameter belongs to the actions its description names in brackets. */
function coreAdmin(tool: ToolDefinition): ToolDefinition {
  const [intro, ...lines] = tool.description.split("\n");
  const description = [intro, ...lines.filter((l) => CORE_ADMIN_ACTIONS.includes(/^- `([^`]+)`/.exec(l)?.[1] ?? ""))].join("\n");
  const properties: ToolDefinition["inputSchema"]["properties"] = {};
  for (const [key, prop] of Object.entries(tool.inputSchema.properties)) {
    if (key === "action") {
      properties[key] = { ...prop, enum: [...CORE_ADMIN_ACTIONS] };
      continue;
    }
    const actions = [...(prop.description ?? "").matchAll(/\[([a-z, -]+)\]/g)].flatMap((m) => m[1]!.split(",").map((a) => a.trim()));
    if (actions.some((a) => CORE_ADMIN_ACTIONS.includes(a))) properties[key] = prop;
  }
  return { ...tool, description, inputSchema: { ...tool.inputSchema, properties } };
}

/**
 * Why a call is refused under the tool set, or null when it is allowed: under `core`, a
 * tool or a wiki_admin action that is not listed. The message names the setting, so whoever
 * reads it knows where the limit comes from.
 */
export function notListed(set: ToolSet, name: string, args: Record<string, unknown>): string | null {
  if (set !== "core") return null;
  if (!CORE_TOOLS.includes(name)) {
    return `${name} is not available on this server: it lists the core tools only (${CORE_SETTING}). ` +
      `Use ${CORE_TOOLS.join(", ")}, or set tools: all to list every tool.`;
  }
  if (name === "wiki_admin" && typeof args.action === "string" && !CORE_ADMIN_ACTIONS.includes(args.action)) {
    return `wiki_admin action "${args.action}" is not available on this server: it lists the core actions only (${CORE_SETTING}). ` +
      `Use ${CORE_ADMIN_ACTIONS.join(", ")}, or set tools: all for every action.`;
  }
  return null;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, { description?: string; enum?: string[] } & Record<string, unknown>>; required?: string[] };
}

/** Every tool the server offers, as `tools: all` lists them. The code tools come with the
 *  workspace's language plugins: without one, they are not listed. */
export function toolDefinitions(plugins: PluginSet = new PluginSet()): ToolDefinition[] {
  const tools: ToolDefinition[] = [
      // ═══════════════════════════════════════════════════════
      //  RAW LAYER — Immutable source documents
      // ═══════════════════════════════════════════════════════
      {
        name: "raw_ingest",
        description:
          "Ingest raw source documents into the knowledge base. Select `mode` to control the ingestion method:\n" +
          "- `add`: Add a local file or content string (immutable, SHA-256 verified). Supports directory imports. Single images (<10MB) returned inline — you MUST immediately call wiki_write to describe them.\n" +
          "- `fetch`: Download a file from a URL into raw/ (arXiv abstract URLs auto-converted to PDF). Single images returned inline — you MUST immediately call wiki_write to describe them.\n" +
          "- `import_confluence`: Recursively import Confluence pages with attachments and hierarchy. Supports both Cloud (`*.atlassian.net/wiki/...`) and Server / Data Center (`{host}/spaces/...`). Defaults to reading the CONFLUENCE_API_TOKEN env var; pass `auth_env` to point at any other variable. Token format accepted: `email:api-token` (Cloud Basic), `Bearer <pat>` (explicit), or a bare PAT (Bearer prefix added automatically).\n" +
          "- `import_jira`: Import a Jira issue with comments, attachments, and linked issues. Supports both Cloud and Server / Data Center; auto-falls-back to REST API v2 on older Server / DC. Defaults to reading the JIRA_API_TOKEN env var; pass `auth_env` to point at any other variable. Token format accepted: `email:api-token` (Cloud Basic), `Bearer <pat>` (explicit), or a bare PAT (Bearer prefix added automatically).\n" +
          "- `refresh`: Fetch raw files again from where they came from (a URL, a Confluence page, a Jira issue): all of them, or those in `paths`. What changed upstream is added as the next version of the file, and the pages written from the earlier version are listed as due for a rewrite; what did not change adds nothing. Importing a page or issue again does the same.",
        inputSchema: {
          type: "object" as const,
          properties: {
            mode: {
              type: "string",
              enum: ["add", "fetch", "import_confluence", "import_jira", "refresh"],
              description: "Ingestion mode: add (local file/content), fetch (URL download), import_confluence (Confluence pages), import_jira (Jira issues), refresh (fetch raw files again)",
            },
            filename: {
              type: "string",
              description: "[add] Filename in raw/ (e.g. 'paper.pdf'). For directory imports, becomes subdirectory prefix (e.g. 'my-docs').",
            },
            content: {
              type: "string",
              description: "[add] File content as string. Either content or source_path is required.",
            },
            source_path: {
              type: "string",
              description: "[add] Absolute path to local file or directory to copy into raw/. If directory, all files imported recursively. Either content or source_path is required.",
            },
            source_url: {
              type: "string",
              description: "[add/fetch] Original URL where the document was downloaded from",
            },
            description: {
              type: "string",
              description: "[add/fetch] Brief description of what this source contains",
            },
            tags: {
              type: "array",
              items: { type: "string" },
              description: "[add/fetch] Tags for categorization",
            },
            auto_version: {
              type: "boolean",
              description: "[add] If true and file already exists, create a versioned copy (e.g. report_v2.xlsx) instead of failing. Default: false.",
            },
            pattern: {
              type: "string",
              description: "[add] File pattern filter for directory imports (e.g. '*.html', '*.{html,css}'). Ignored for single files.",
            },
            url: {
              type: "string",
              description: "[fetch] URL to download from. arXiv abs URLs auto-converted to PDF links. [import_confluence] Confluence page URL. [import_jira] Jira issue URL.",
            },
            recursive: {
              type: "boolean",
              description: "[import_confluence] Import child pages recursively (default: false)",
            },
            depth: {
              type: "number",
              description: "[import_confluence] Max recursion depth (-1 = unlimited, default: 50 when recursive=true)",
            },
            auth_env: {
              type: "string",
              description: "[import_confluence] Auth env var name (default: CONFLUENCE_API_TOKEN). [import_jira] Auth env var name (default: JIRA_API_TOKEN)",
            },
            include_comments: {
              type: "boolean",
              description: "[import_jira] Include issue comments (default: true)",
            },
            include_attachments: {
              type: "boolean",
              description: "[import_jira] Download attachments (default: true)",
            },
            include_links: {
              type: "boolean",
              description: "[import_jira] Import linked issues (default: true)",
            },
            link_depth: {
              type: "number",
              description: "[import_jira] Levels of linked issues to follow (default: 1)",
            },
            paths: {
              type: "array",
              items: { type: "string" },
              description: "[refresh] Raw files to fetch again, e.g. ['raw/pricing.html'] (any version of each). Default: every file fetched from a URL, Confluence or Jira.",
            },
          },
          required: ["mode"],
        },
      },
      {
        name: "raw_versions",
        description:
          "List all versions of a raw file, sorted by version number, with the latest version marked. Given a base filename (e.g. 'report.xlsx'), returns all matching versions (report.xlsx as v1, report_v2.xlsx, report_v3.xlsx, etc.) with metadata and a 'latest' field pointing to the newest file.",
        inputSchema: {
          type: "object" as const,
          properties: {
            filename: {
              type: "string",
              description: "Base filename to list versions of (e.g. 'report.xlsx')",
            },
          },
          required: ["filename"],
        },
      },
      {
        name: "raw_list",
        description:
          "List all raw source documents with metadata (path, source URL, download time, hash, size).",
        inputSchema: {
          type: "object" as const,
          properties: {},
        },
      },
      {
        name: "raw_coverage",
        description:
          "Report which raw/ files are not yet referenced by any wiki page. Answers 'what should I compile next?' — returns uncovered files sorted by recency/size, plus overall coverage ratio. Matches frontmatter 'sources' and inline 'raw/...' body references. Parsed artifacts (raw/parsed/) are excluded.",
        inputSchema: {
          type: "object" as const,
          properties: {
            limit: {
              type: "number",
              description: "Max uncovered entries to return. Default: 50.",
            },
            sort: {
              type: "string",
              enum: ["newest", "oldest", "largest"],
              description: "Sort order for uncovered entries. Default: 'newest'.",
            },
            tag: {
              type: "string",
              description: "Only consider raw files with this tag.",
            },
          },
        },
      },
      {
        name: "raw_read",
        description:
          "Read a raw source document's content and metadata. Raw files are immutable — this is read-only. Text/SVG files return content as string; document files (PDF, DOCX, XLSX, PPTX) have text extracted automatically; an image is returned inline (<10MB) where the client shows images; other binary files return metadata only. A binary result has `file`, the absolute path of the file: over the CLI, open an image from there.\n\nPagination by format:\n- PDF: use 'pages' for page ranges (e.g. '1-5')\n- PPTX: use 'pages' for slide ranges (e.g. '1-10')\n- XLSX: use 'sheet' to read a specific sheet; response always includes 'sheet_names'\n- DOCX / text: use 'offset' + 'limit' for line-based pagination (default limit: 200)\n\nFor large documents, paginate rather than reading all at once.",
        inputSchema: {
          type: "object" as const,
          properties: {
            filename: {
              type: "string",
              description: "Filename relative to raw/ (e.g. 'article-yolo.md')",
            },
            pages: {
              type: "string",
              description: "Page/slide range (e.g. '1-5', '3', '1-3,7-10'). Applies to PDF and PPTX. Omit to read all.",
            },
            sheet: {
              type: "string",
              description: "Sheet name for XLSX files. Omit to read all sheets (response always includes sheet_names list).",
            },
            offset: {
              type: "number",
              description: "Line offset for paginating text/DOCX files. Default: 0.",
            },
            limit: {
              type: "number",
              description: "Max lines to return for text/DOCX pagination. Default: 200, max: 500.",
            },
          },
          required: ["filename"],
        },
      },
      // raw_verify removed — wiki_lint already includes SHA-256 integrity checks
      // raw_fetch, raw_import_confluence, raw_import_jira folded into raw_ingest
      // ═══════════════════════════════════════════════════════
      //  WIKI LAYER — Mutable compiled knowledge
      // ═══════════════════════════════════════════════════════
      {
        name: "wiki_read",
        description:
          "Read one or more wiki pages. Single page: pass `page`. Multiple pages: pass `pages` array — reads all in one request, saving N-1 round trips. " +
          "RECOMMENDED WORKFLOW: (1) call without 'section' to get the TOC for large pages, " +
          "(2) use wiki_search 'section' field to jump directly to the relevant heading, " +
          "(3) call with 'section' to read only that part. " +
          "Large pages without 'section' are truncated at 200 lines — check 'truncated' and 'toc' in the response.",
        inputSchema: {
          type: "object" as const,
          properties: {
            page: {
              type: "string",
              description: "Page path relative to wiki/ (e.g. 'concept-gil.md'). Use for single-page reads.",
            },
            pages: {
              type: "array",
              items: { type: "string" },
              description: "Array of page paths for multi-page reads. Returns an array of results in one request.",
            },
            section: {
              type: "string",
              description: "Heading to read (e.g. '## Installation'). Case-insensitive partial match. Returns that section and its sub-sections only. Use the 'section' field from wiki_search results to navigate directly.",
            },
            offset: {
              type: "number",
              description: "First line to return, 0-indexed (default: 0). Fallback for line-based paging when section navigation is insufficient.",
            },
            limit: {
              type: "number",
              description: "Max lines to return (default: 200, max: 500).",
            },
          },
        },
      },
      {
        name: "wiki_write",
        description:
          "Create or update a wiki page. Content should include YAML frontmatter (title, type, tags, sources) and Markdown body. Timestamps (created/updated) are auto-managed. Auto-routes root-level pages to matching topic subdirectories (via frontmatter `topic` field or tag matching). Auto-links: scans body for mentions of existing page titles and injects [[slug|text]] links automatically (skips code blocks, existing links, URLs). Wiki pages are MUTABLE — they represent compiled knowledge that improves over time. " +
          "Set `return_content: true` to include the final written content in the response — eliminates the follow-up wiki_read call in write-then-reference workflows. " +
          "When the page states a date, number, required version, negation or frontmatter value that a related page (shared tag or link) states differently, or a recorded dispute names it, the response lists them in `possible_conflicts` with both excerpts. " +
          "The page is also compared with the raw files it cites: what it states otherwise than a source is listed in `source_mismatches`, and a year, measured number or required version that none of its sources contains in `not_in_sources`. The write is never refused for either.",
        inputSchema: {
          type: "object" as const,
          properties: {
            page: {
              type: "string",
              description: "Page path relative to wiki/",
            },
            content: {
              type: "string",
              description:
                "Full page content including YAML frontmatter and Markdown body",
            },
            source: {
              type: "string",
              description: "Provenance — why this write is happening",
            },
            actor: {
              type: "string",
              description: "Who is writing, as an OKF actor: <producer>/<version> for an agent (e.g. my-agent/gpt-5), human:<id> for a person. Recorded in the page's generated.by when the content changes. Default: agent-wiki/<version>.",
            },
            return_content: {
              type: "boolean",
              description: "If true, include the final written content in the response. Eliminates a follow-up wiki_read call. Default: false.",
            },
          },
          required: ["page", "content"],
        },
      },
      {
        name: "wiki_delete",
        description: "Delete a wiki page. Cannot delete system pages (index.md, log.md, timeline.md).",
        inputSchema: {
          type: "object" as const,
          properties: {
            page: {
              type: "string",
              description: "Page path relative to wiki/",
            },
          },
          required: ["page"],
        },
      },
      {
        name: "wiki_list",
        description:
          "List all wiki pages, optionally filtered by entity type or tag.",
        inputSchema: {
          type: "object" as const,
          properties: {
            type: {
              type: "string",
              description:
                "Filter by entity type (person, concept, event, artifact, code, comparison, summary, how-to, note, synthesis)",
            },
            tag: {
              type: "string",
              description: "Filter by tag",
            },
          },
        },
      },
      {
        name: "wiki_graph",
        description:
          "Query the [[wikilink]] graph between wiki pages. Select `query_type`:\n" +
          "- `backlinks`: pages that link to `page`, each with the line the link sits on.\n" +
          "- `neighbors`: pages within `depth` hops of `page`, following links in both directions.\n" +
          "- `orphans`: pages that no other page links to.\n" +
          "- `broken_links`: [[links]] whose target is no page, and bare links whose name several pages share.\n" +
          "- `shortest_path`: the shortest chain of links between `from` and `to`, depth-capped.\n" +
          "Read-only; the graph is rebuilt from the pages on every call. Each response carries an evidence " +
          "envelope: a direct link is strong, a path or neighbourhood over 2+ hops is weak (a chain of links " +
          "does not show the ends are related), and an empty result or a search that hit the depth cap abstains.",
        inputSchema: {
          type: "object" as const,
          properties: {
            query_type: {
              type: "string",
              enum: [...WIKI_GRAPH_QUERY_TYPES],
              description: "Query type: backlinks, neighbors, orphans, broken_links, or shortest_path",
            },
            page: {
              type: "string",
              description: "[backlinks, neighbors] Page path or slug, e.g. 'concept-gil', 'concept-gil.md' or 'topic/foo'",
            },
            depth: {
              type: "number",
              description: "[neighbors] How many hops to follow (default 1, max 3)",
            },
            from: {
              type: "string",
              description: "[shortest_path] Page path or slug to start from",
            },
            to: {
              type: "string",
              description: "[shortest_path] Page path or slug to reach",
            },
            max_depth: {
              type: "number",
              description: "[shortest_path] Longest path to look for, in hops (default 6, max 10). When the cap stops the search the response abstains.",
            },
            directed: {
              type: "boolean",
              description: "[shortest_path] true: follow links only from a page to the pages it links to. Default false: follow links both ways.",
            },
            include_system: {
              type: "boolean",
              description: "[neighbors, shortest_path] Also walk through system pages (index.md, log.md, timeline.md, */index.md). Default false: they link to almost every page and would connect everything.",
            },
            limit: {
              type: "number",
              description: "[backlinks, neighbors, orphans, broken_links] Maximum rows returned (default 100, max 500); `truncated` says when more exist",
            },
          },
          required: ["query_type"],
        },
      },
      {
        name: "wiki_search",
        description:
          "Full-text keyword search across all wiki pages. Returns paths, scores, and snippets sorted by relevance. " +
          "Uses BM25 by default; switches to hybrid BM25+vector re-ranking when `search.hybrid: true` is set in " +
          ".agent-wiki.yaml (requires wiki_admin action:rebuild to build the vector index first). " +
          "Set include_content=true for simple inline content (with optional inline_budget cap). " +
          "Set read_top_n to additionally read the top N unique matching pages (deduplicated) — enables combined search+read in one call; " +
          "returns a `pages` array with full content and `nextReads` for unread matches. " +
          "Use `type` or `tags` to narrow results without a separate wiki_list call. " +
          "When no results are found, returns a `knowledge_gap` field with a suggested page slug, title, type, and tags — use it to decide what to create with wiki_write.",
        inputSchema: {
          type: "object" as const,
          properties: {
            query: {
              type: "string",
              description: "Search query (keywords)",
            },
            limit: {
              type: "number",
              description: "Max results (default: 10)",
            },
            type: {
              type: "string",
              description: "Filter results to a specific entity type (person, concept, event, artifact, code, comparison, summary, how-to, note, synthesis). Applied after BM25 ranking.",
            },
            tags: {
              type: "array",
              items: { type: "string" },
              description: "Filter results to pages that have at least one of these tags. Applied after BM25 ranking.",
            },
            include_content: {
              type: "boolean",
              description: "If true, include page content inline in results. When a section matched, returns that section; otherwise returns first 200 lines. Saves a follow-up batch read. Default: false.",
            },
            inline_budget: {
              type: "number",
              description: "Max total characters of inlined content across all results (only with include_content=true). Greedy — top-scoring results get content first; lower-scoring ones fall back to snippet-only when budget is exhausted. Omit for no limit.",
            },
            min_trust: {
              type: "string",
              enum: ["machine-confirmed", "human-reviewed"],
              description: "The OKF trust tier the answer needs (default: unset, trust does not affect confidence). When the top cited page is below it, evidence.confidence drops from strong to weak and the rationale says which tier the page has. Reviews are recorded with wiki_admin action:verify.",
            },
            read_top_n: {
              type: "number",
              description: "How many unique top-scoring pages to read in full (default: unset). When set, activates combined search+read mode: deduplicates search hits, reads up to N unique pages, and returns a `pages` array alongside `results`. Max: 10.",
            },
            section: {
              type: "string",
              description: "Section heading filter applied to all page reads when read_top_n is set (e.g. '## Installation'). Case-insensitive partial match.",
            },
            per_page_limit: {
              type: "number",
              description: "Max lines per page when read_top_n is set (default: 200, max: 500). Pages exceeding this are truncated with metadata.",
            },
            include_toc: {
              type: "boolean",
              description: "Include table of contents for truncated pages when read_top_n is set (default: false).",
            },
          },
          required: ["query"],
        },
      },
      // wiki_search_read folded into wiki_search (read_top_n parameter)
      {
        name: "wiki_admin",
        description:
          "Wiki administration and maintenance. Select `action` to control behavior:\n" +
          "- `init`: Initialize a new knowledge base — creates wiki/, raw/, schemas/ directories and default templates.\n" +
          "- `config`: Show current workspace configuration: directories, lint settings, search settings, entity templates.\n" +
          "- `format-check`: Validate the agent-wiki package manifest (`agent-wiki.yaml`), package inventory, and conformance findings against package profile v0.1. This is agent-wiki's own format, not upstream Open Knowledge Format conformance.\n" +
          "- `rebuild`: Rebuild index.md, timeline.md, code knowledge graphs, and optionally the vector index (when search.hybrid is enabled). Set evidence_report=true to also regenerate the evidence report and persist it to wiki/evidence-report.md as part of the rebuild. Set okf_report=true to persist evidence/okf-report.json.\n" +
          "- `lint`: Run comprehensive health checks: contradictions, orphan pages, broken links, raw file integrity (SHA-256), synthesis page integrity. Set apply_fixes=true to auto-repair fixable issues.\n" +
          "- `evidence-report`: Aggregate evidence-first telemetry into a corpus-level Markdown report (source coverage, lineage diagnostics, 4-week write trend, Phase 2b readiness gates). Set write=true to also persist the report to wiki/evidence-report.md.\n" +
          "- `reconcile`: Settle a contradiction between two pages. With `page_a` and `page_b` only, returns both claims with each page's sources so you can judge. Add `winner` (one of the two pages) to write a reconciliation page that records the decision and marks the other claim superseded; search then stops flagging that claim. Nothing is decided for you, neither page is edited, and the result is always `inferred`.\n" +
          "- `dispute`: Record that two pages disagree when lint does not see it (\"keeps its index in Postgres\" against \"keeps its index in S3\"). Give `page_a`, `page_b`, `excerpt_a` and `excerpt_b` (each copied word for word from its page), `by` (an OKF actor) and optionally `claim` and `note`. It then counts like a detected contradiction: search lowers confidence, the worklist lists it, `reconcile` settles it. It closes by itself when either passage changes; `withdraw: true` withdraws one recorded by mistake.\n" +
          "- `dispute-candidates`: Pairs of passages from related pages that are likely to be about the same thing, for you to judge: lint finds only the disagreements its patterns know. Each pair has both passages in full, its `id`, and the words they share; best first, `limit` pairs (default 10), optionally only those with `page`. Nothing is judged for you. If a pair disagrees, record it with `dispute`; if not, pass its id in `no_conflict` with `by`, and it is not proposed again until one of its passages changes.\n" +
          "- `worklist`: What needs attention, most urgent first: pages to rewrite because a cited source changed, pairs of pages to reconcile, reviews that lapsed, code files to parse (with a language plugin on), raw files no page cites. Each item says why and what to do. Filter with `kind`, cap with `limit`.\n" +
          "- `status`: The state of the workspace in one answer: pages and how many cite sources, raw files and how many are cited, what is due by kind, when lint last ran, the version. Start here in an unfamiliar workspace.\n" +
          "- `verify`: Record that `by` (an OKF actor such as human:ana) checked `page` against its sources.\n" +
          "- `export`: Write the wiki as an OKF v0.3 bundle to `out`.\n" +
          "- `import`: Import an Open Knowledge Format (OKF) v0.3 bundle from `path` (a directory or a .zip) into wiki/. The bundle is checked first and refused, with the rule it breaks, when it is not conformant; nothing is converted. Refuses to replace existing files unless `overwrite` is true. Set `dry_run` to check and list what would be copied without writing.",
        inputSchema: {
          type: "object" as const,
          properties: {
            action: {
              type: "string",
              enum: ["init", "config", "format-check", "rebuild", "lint", "evidence-report", "reconcile", "dispute", "dispute-candidates", "import", "export", "verify", "worklist", "status"],
              description: "Administration action to perform",
            },
            path: {
              type: "string",
              description: "[init] Config root — where .agent-wiki.yaml is created (default: current directory). [import] Directory or .zip archive that holds the OKF bundle, on the machine the server runs on.",
            },
            workspace: {
              type: "string",
              description: "[init] Separate workspace directory for wiki/, raw/, schemas/. If omitted, data goes in path.",
            },
            apply_fixes: {
              type: "boolean",
              description: "[lint] If true, automatically fix auto-fixable issues (missing frontmatter → inject title/type/tags). Default: false.",
            },
            write: {
              type: "boolean",
              description: "[evidence-report] If true, persist the report to wiki/evidence-report.md in addition to returning it. Default: false.",
            },
            evidence_report: {
              type: "boolean",
              description: "[rebuild] If true, also regenerate the evidence report and persist it to wiki/evidence-report.md as part of the rebuild. Useful for keeping the dashboard fresh without a separate evidence-report call. Default: false.",
            },
            okf_report: {
              type: "boolean",
              description: "[rebuild] If true, regenerate the agent-wiki package inventory/conformance report and persist it to evidence/okf-report.json. Default: false.",
            },
            format: {
              type: "string",
              enum: ["okf"],
              description: "[import, export] Bundle format. Only okf (Open Knowledge Format v0.3) is supported. Default: okf.",
            },
            out: {
              type: "string",
              description: "[export] Directory on the server's machine to write the bundle to. Must be empty or not exist, unless overwrite is set.",
            },
            overwrite: {
              type: "boolean",
              description: "[import] Replace files that already exist in wiki/. [export] Replace an earlier export in the output directory. Default: false, the operation is refused instead.",
            },
            dry_run: {
              type: "boolean",
              description: "[import] Check the bundle and report what would be imported without writing anything. Default: false.",
            },
            kind: {
              type: "string",
              enum: [...WORKLIST_KINDS],
              description: "[worklist] Only items of this kind. Default: all, most urgent first.",
            },
            limit: {
              type: "number",
              description: "[worklist] Max items to return. Default: 50. [dispute-candidates] Max pairs to return. Default: 10, at most 50.",
            },
            page: {
              type: "string",
              description: "[verify] The page that was reviewed, relative to wiki/. [dispute-candidates] Only pairs with this page.",
            },
            by: {
              type: "string",
              description: "[verify, dispute, dispute-candidates] Who confirmed the page against its sources, who records the dispute, or who judged the pairs in no_conflict, as an OKF actor: human:<id> for a person, process:<id> for an automated check, <producer>/<version> for an agent. Only human: gives the human-reviewed tier.",
            },
            page_a: {
              type: "string",
              description: "[reconcile, dispute] First page of the contradicting pair, relative to wiki/",
            },
            page_b: {
              type: "string",
              description: "[reconcile, dispute] Second page of the contradicting pair, relative to wiki/",
            },
            excerpt_a: {
              type: "string",
              description: "[dispute] The passage of page_a that the other page contradicts, copied word for word",
            },
            excerpt_b: {
              type: "string",
              description: "[dispute] The passage of page_b that contradicts it, copied word for word",
            },
            claim: {
              type: "string",
              description: "[dispute] A short label for what is disputed, e.g. \"owner\". Default: \"recorded dispute\". One dispute per pair and claim; recording the same again replaces it.",
            },
            withdraw: {
              type: "boolean",
              description: "[dispute] Withdraw the dispute between page_a and page_b about claim, when it was recorded by mistake. The dispute page stays, marked withdrawn.",
            },
            winner: {
              type: "string",
              description: "[reconcile] Which of the two pages holds the claim you judge correct. Omit to only see both claims and their sources.",
            },
            note: {
              type: "string",
              description: "[reconcile, dispute, dispute-candidates] Why that page wins, recorded in the reconciliation page; why the pages disagree, recorded in the dispute page; or why the pairs in no_conflict do not.",
            },
            no_conflict: {
              type: "array",
              items: { type: "string" },
              description: "[dispute-candidates] Ids of pairs you judged not to disagree, as a previous call returned them; needs by. They are not proposed again until one of their passages changes.",
            },
            max_chars: {
              type: "number",
              description: "[dispute-candidates] Longest passage returned, in characters; a longer one is cut at a sentence and marked truncated. Default: 1000.",
            },
          },
          required: ["action"],
        },
      },
      // wiki_log removed — use wiki_read("log.md") instead
      // wiki_lint, wiki_init, wiki_config, wiki_rebuild folded into wiki_admin
      // wiki_classify removed — wiki_write auto-classifies internally
      // wiki_synthesize removed — agent can call wiki_read on multiple pages directly

      // ═══════════════════════════════════════════════════════
      //  BATCH — Combine multiple tool calls into one request
      // ═══════════════════════════════════════════════════════
      {
        name: "batch",
        description:
          "Execute multiple tool calls in a single request. Reduces tool-call count for LLM subscriptions " +
          "that bill per-request (e.g. GitHub Copilot). Supports ANY combination of tools — " +
          "e.g. read 5 wiki pages, write 3 pages, add 2 raw files, search, all in one call. " +
          "Writes rebuild the wiki index once at the end, not per write; rebuild ops are merged and run before the next op that reads, so a search after one sees it. " +
          "Each operation is independent — one failure does not abort the batch. Nested batch calls are not allowed.",
        inputSchema: {
          type: "object" as const,
          properties: {
            operations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  tool: {
                    type: "string",
                    description: "Tool name (e.g. 'wiki_read', 'wiki_write', 'raw_add', 'raw_read', 'wiki_search')",
                  },
                  args: {
                    type: "object",
                    description: "Tool arguments — same as calling the tool individually",
                  },
                },
                required: ["tool"],
              },
              description: "Array of operations to execute sequentially",
            },
          },
          required: ["operations"],
        },
      },

      // ═══════════════════════════════════════════════════════
      //  KNOWLEDGE INGESTION — Batch import, extract, chunk, pack
      // ═══════════════════════════════════════════════════════
      {
        name: "knowledge_ingest",
        description:
          "Knowledge ingestion pipeline. Select `mode` to control behavior:\n" +
          "- `batch`: Batch import, extract, chunk, and pack source documents into digest packs. " +
          "Scans a directory (or single file), imports to raw/, extracts text with structural provenance " +
          "(per-page PDF, per-sheet XLSX, per-slide PPTX), chunks into fixed-line segments, then packs " +
          "into markdown digest packs under raw/digest-packs/{topic}/. Files already in raw/ are skipped.\n" +
          "- `digest_write`: Write LLM-generated digest summaries to wiki with structured provenance. " +
          "Creates or updates one or more wiki pages from digested content, linking back to source raw files and digest packs. " +
          "Index is rebuilt once at the end. Each page gets auto-classified, auto-routed, and timestamped.",
        inputSchema: {
          type: "object" as const,
          properties: {
            mode: {
              type: "string",
              enum: ["batch", "digest_write"],
              description: "Ingestion mode: batch (import and pack source documents) or digest_write (write LLM summaries to wiki)",
            },
            source_path: {
              type: "string",
              description: "[batch] Absolute path to a directory or single file to ingest",
            },
            pattern: {
              type: "string",
              description: "[batch] Glob filter when source_path is a directory (e.g. '*.pdf', '*.{xlsx,docx}')",
            },
            maxFiles: {
              type: "number",
              description: "[batch] Maximum files to process (default: 100, max: 1000)",
            },
            topic: {
              type: "string",
              description: "[batch] Topic name for organizing digest packs (default: 'general')",
            },
            chunkLines: {
              type: "number",
              description: "[batch] Maximum lines per chunk (default: 100)",
            },
            packLines: {
              type: "number",
              description: "[batch] Maximum lines per digest pack (default: 500)",
            },
            continueOnError: {
              type: "boolean",
              description: "[batch] Continue processing on individual file errors (default: true)",
            },
            pages: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  page: {
                    type: "string",
                    description: "Page path relative to wiki/ (e.g. 'concept-transformer.md')",
                  },
                  title: {
                    type: "string",
                    description: "Page title",
                  },
                  body: {
                    type: "string",
                    description: "Markdown body content (without frontmatter — auto-generated)",
                  },
                  type: {
                    type: "string",
                    description: "Entity type (concept, person, event, how-to, summary, synthesis, etc.). Auto-classified if omitted.",
                  },
                  tags: {
                    type: "array",
                    items: { type: "string" },
                    description: "Tags for categorization. Auto-classified if omitted.",
                  },
                  topic: {
                    type: "string",
                    description: "Topic subdirectory for auto-routing (e.g. 'trade-lifecycle')",
                  },
                  sources: {
                    type: "array",
                    items: { type: "string" },
                    description: "Source raw file paths (e.g. ['raw/topic/doc.pdf'])",
                  },
                  sourcePacks: {
                    type: "array",
                    items: { type: "string" },
                    description: "Digest pack paths used to generate this page",
                  },
                },
                required: ["page", "title", "body"],
              },
              description: "[digest_write] Array of wiki pages to write",
            },
          },
          required: ["mode"],
        },
      },
      // knowledge_ingest_batch, knowledge_digest_write folded into knowledge_ingest

  ];
  return [...tools, ...codeToolDefinitions(plugins)];
}

/**
 * code_parse and code_query for the workspace's language plugins: the languages they
 * read, and the query types and parameters a plugin adds (COBOL: field_lineage). A
 * workspace with no plugin gets neither.
 */
function codeToolDefinitions(plugins: PluginSet): ToolDefinition[] {
  const list = plugins.list();
  if (list.length === 0) return [];
  const languages = list.map((p) => `${p.languages.join("/")} (${p.extensions.join(", ")})`).join(" and ");
  const pluginQueries: Array<[string, CodeQuery]> = [];
  for (const plugin of list) {
    for (const [type, query] of Object.entries(plugin.queries ?? {})) {
      if (!CORE_QUERY_TYPES.includes(type) && !pluginQueries.some(([t]) => t === type)) pluginQueries.push([type, query]);
    }
  }
  const queryTypes = [...CORE_QUERY_TYPES, ...pluginQueries.map(([type]) => type)];
  const pluginParameters: Record<string, { type: string; description: string; enum?: string[] }> = {};
  for (const [, query] of pluginQueries) Object.assign(pluginParameters, query.parameters ?? {});
  return [
    {
      name: "code_parse",
      description:
        `Parse a source file from raw/ into structured code knowledge (AST, normalized model, summary). This workspace's language plugins read ${languages}. Persists artifacts under raw/parsed/<language>/ and writes wiki pages for what it parses. Optionally traces all references to a variable.`,
      inputSchema: {
        type: "object" as const,
        properties: {
          path: {
            type: "string",
            description: "Path to source file in raw/ (e.g. 'PAYROLL.cbl')",
          },
          trace_variable: {
            type: "string",
            description: "Optional: variable name to trace (e.g. 'WS-TOTAL-SALARY')",
          },
        },
        required: ["path"],
      },
    },
    {
      name: "code_query",
      description:
        "Query parsed code knowledge. Select `query_type` to control behavior:\n" +
        "- `trace_variable`: Trace all references to a variable in a parsed source file — shows where it is read, written, or passed, grouped by section/paragraph.\n" +
        "- `impact`: Query the compiled knowledge graph for downstream impact — returns affected programs, copybooks, or datasets grouped by dependency depth, with evidence and uncertainty markers.\n" +
        "- `procedure_flow`: Query parsed procedure/section PERFORM flow for one source file — returns section-level and paragraph-level flow, optionally focused on one procedure.\n" +
        "- `dataflow_edges`: Query field-level dataflow edges — MOVE/COMPUTE/ADD assignment, EXEC SQL host-variable, and CALL USING parameter edges. Filter by `from`/`to`, or set `field`+`transitive: true` to follow chains across the full graph." +
        pluginQueries.map(([type, query]) => `\n- \`${type}\`: ${query.description}`).join(""),
      inputSchema: {
        type: "object" as const,
        properties: {
          query_type: {
            type: "string",
            enum: queryTypes,
            description: `Query type: ${queryTypes.join(", ")}`,
          },
          path: {
            type: "string",
            description: "[trace_variable/procedure_flow/dataflow_edges] Path to source file in raw/ (e.g. 'PAYROLL.cbl')",
          },
          variable: {
            type: "string",
            description: "[trace_variable] Variable name to trace (e.g. 'WS-TOTAL-SALARY')",
          },
          node_id: {
            type: "string",
            description: "[impact] Canonical node ID or logical name (e.g. 'copybook:DATE-UTILS' or 'DATE-UTILS')",
          },
          kind: {
            type: "string",
            description: "[impact] Optional node kind: program, copybook, dataset, job, or step",
          },
          max_depth: {
            type: "number",
            description: "[impact/dataflow_edges] Maximum traversal depth (default: 10)",
          },
          language: {
            type: "string",
            description: `[${["impact", ...pluginQueries.map(([type]) => type)].join("/")}] Language plugin whose compiled artifacts to read: ${list.map((p) => `'${p.id}'`).join(" or ")}. Impact without it reads every parsed language's graph together, so a program's impact reaches the steps and jobs that run it; a plugin's own query type is answered by the plugin that has it`,
          },
          procedure: {
            type: "string",
            description: "[procedure_flow] Optional procedure/section/paragraph name to focus traversal from (e.g. 'A100-INIT')",
          },
          procedure_kind: {
            type: "string",
            description: "[procedure_flow] Optional procedure kind filter: section or paragraph",
          },
          from: {
            type: "string",
            description: "[dataflow_edges] Filter: only edges whose source field matches (e.g. 'EMP-SALARY')",
          },
          to: {
            type: "string",
            description: "[dataflow_edges] Filter: only edges whose target field matches (e.g. 'WS-TOTAL-SALARY')",
          },
          field: {
            type: "string",
            description: "[dataflow_edges] Starting field for transitive traversal (requires transitive: true)",
          },
          transitive: {
            type: "boolean",
            description: "[dataflow_edges] Follow edges transitively from `field` (default: false)",
          },
          direction: {
            type: "string",
            enum: ["downstream", "upstream", "both"],
            description: "[dataflow_edges] Traversal direction when transitive: true — downstream (default), upstream, or both",
          },
          ...pluginParameters,
        },
        required: ["query_type"],
      },
    },
  ];
}

/** The code_query types the core answers for every plugin; a plugin adds its own (CodeAnalysisPlugin.queries). */
const CORE_QUERY_TYPES: readonly string[] = ["trace_variable", "impact", "procedure_flow", "dataflow_edges"];

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

const IMAGE_MIME_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp",
  "image/avif", "image/bmp", "image/tiff",
]);
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

/** The absolute path of a raw file, from its name relative to raw/ (with or without "raw/"). */
export function rawFilePath(wiki: Wiki, name: string): string {
  return resolve(wiki.config.rawDir, name.replace(/^raw\//, ""));
}

/** If filePath is a displayable image under the size limit, return an image ContentBlock; else null. */
export function tryImageBlock(filePath: string, mimeType: string): ContentBlock | null {
  if (!IMAGE_MIME_TYPES.has(mimeType)) return null;
  if (!existsSync(filePath)) return null;
  const size = statSync(filePath).size;
  if (size > MAX_INLINE_IMAGE_BYTES) return null;
  const data = readFileSync(filePath).toString("base64");
  return { type: "image", data, mimeType };
}

/** Recursively walk a directory, returning relative file paths (skips dotfiles). */
function walkSourceDir(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...walkSourceDir(full).map(f => join(entry.name, f)));
    } else {
      result.push(entry.name);
    }
  }
  return result.sort();
}

/** Validate and sanitize a topic string to a safe path slug. */
function sanitizeTopic(raw: string): string {
  if (!raw || /\.\.|^\/|^\\|\x00/.test(raw)) {
    throw new Error(`Invalid topic: "${raw}". Must not contain "..", absolute paths, or null bytes.`);
  }
  return raw.replace(/[^a-zA-Z0-9_\-/]/g, "-").replace(/\/{2,}/g, "/").replace(/^\/|\/$/g, "");
}

function normalizeImpactKind(raw?: string): NodeKind | undefined {
  if (!raw) return undefined;
  switch (raw.trim().toLowerCase()) {
    case "program":
      return "Program";
    case "copybook":
      return "Copybook";
    case "dataset":
      return "Dataset";
    case "job":
      return "Job";
    case "step":
      return "Step";
    default:
      throw new Error(`Unsupported node kind: ${raw}. Expected one of: program, copybook, dataset, job, step.`);
  }
}

function normalizeProcedureKind(raw?: string): "section" | "paragraph" | undefined {
  if (!raw) return undefined;
  const kind = raw.trim().toLowerCase();
  if (kind === "section" || kind === "paragraph") return kind;
  throw new Error(`Unsupported procedure_kind: ${raw}. Expected one of: section, paragraph.`);
}

/**
 * A newer version of `filePath` (`name_v2.ext` for `name.ext`) that is parsed already, if
 * there is one. Its pages describe the system: the graph and lineage are built from it, so
 * parsing the older file again must not write the older file's pages over them.
 */
function newerParsedVersion(wiki: Wiki, plugin: CodeAnalysisPlugin, filePath: string): string | null {
  const { chain, version } = rawVersionOf(filePath);
  const dir = posix.dirname(filePath);
  const absDir = join(wiki.config.rawDir, dir);
  if (!existsSync(absDir)) return null;
  let newest: { file: string; version: number } | null = null;
  for (const name of readdirSync(absDir)) {
    const other = dir === "." ? name : posix.join(dir, name);
    const v = rawVersionOf(other);
    if (v.chain !== chain || v.version <= version || (newest && v.version <= newest.version)) continue;
    const parsed = join(wiki.config.rawDir, "parsed", plugin.id, `${parsedArtifactStem(plugin, other)}.normalized.json`);
    if (existsSync(parsed)) newest = { file: other, version: v.version };
  }
  return newest?.file ?? null;
}

async function loadParsedNormalizedModel(wiki: Wiki, filePath: string): Promise<NormalizedCodeModel> {
  const plugin = workspacePlugins(wiki).forFile(filePath);
  if (!plugin) throw new Error(noPluginFor(wiki.config, workspacePlugins(wiki), filePath));
  const rawResult = await wiki.rawRead(`parsed/${plugin.id}/${parsedArtifactStem(plugin, filePath)}.normalized.json`);
  if (!rawResult || rawResult.content === null) {
    throw new Error(`${filePath} has not been parsed yet. Run code_parse on it first.`);
  }
  try {
    return JSON.parse(rawResult.content) as NormalizedCodeModel;
  } catch (err) {
    throw new Error(`The parsed form of ${filePath} cannot be read (${err instanceof Error ? err.message : String(err)}). Run code_parse on it again to rebuild it.`);
  }
}

function procedureSectionName(procedure?: CodeProcedure): string | null {
  if (!procedure) return null;
  return procedure.kind === "section" ? procedure.name : procedure.parentProcedure ?? null;
}

function procedureSummary(procedure?: CodeProcedure): Record<string, unknown> | null {
  if (!procedure) return null;
  return {
    name: procedure.name,
    kind: procedure.kind,
    parentUnit: procedure.parentUnit ?? null,
    parentProcedure: procedure.parentProcedure ?? null,
    section: procedureSectionName(procedure),
    loc: procedure.loc,
  };
}

function resolveProcedure(
  procedures: CodeProcedure[],
  requested: string,
  kind?: "section" | "paragraph",
): CodeProcedure {
  const needle = requested.trim().toLowerCase();
  if (!needle) throw new Error("procedure must not be empty");
  const matches = procedures.filter((procedure) => {
    if (kind && procedure.kind !== kind) return false;
    return procedure.name.toLowerCase() === needle;
  });
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(
      `Procedure "${requested}" is ambiguous. Use procedure_kind to narrow it. Matches: ${matches.map((p) => `${p.kind}:${p.name}`).join(", ")}`
    );
  }
  const names = procedures.filter((p) => !kind || p.kind === kind).map((p) => p.name);
  const shown = names.slice(0, 20).join(", ") + (names.length > 20 ? `, and ${names.length - 20} more` : "");
  throw new Error(`No ${kind ?? "section or paragraph"} named "${requested}" in this program. ${names.length ? `It has: ${shown}.` : "It has none."}`);
}

function buildProcedureFlowResponse(
  model: NormalizedCodeModel,
  query: {
    path: string;
    procedure?: string;
    procedureKind?: "section" | "paragraph";
    maxDepth: number;
  },
): Record<string, unknown> {
  const procedures = model.procedures.filter((procedure) =>
    procedure.kind === "section" || procedure.kind === "paragraph"
  );
  const procedureByName = new Map<string, CodeProcedure>();
  for (const procedure of procedures) {
    const key = procedure.name.toLowerCase();
    if (!procedureByName.has(key)) procedureByName.set(key, procedure);
  }

  const performRelations = model.relations.filter((relation) => relation.type === "perform");
  const performs = performRelations.map((relation) => {
    const fromProcedure = procedureByName.get(relation.from.toLowerCase());
    const toProcedure = procedureByName.get(relation.to.toLowerCase());
    return {
      from: {
        name: relation.from,
        kind: fromProcedure?.kind ?? null,
        section: procedureSectionName(fromProcedure),
      },
      to: {
        name: relation.to,
        kind: toProcedure?.kind ?? null,
        section: procedureSectionName(toProcedure),
      },
      line: relation.loc.line,
      thru: typeof relation.metadata?.thru === "string" ? relation.metadata.thru : null,
    };
  });

  const sectionCallMap = new Map<string, {
    fromSection: string;
    toSection: string;
    callers: Set<string>;
    targets: Set<string>;
    count: number;
  }>();
  for (const perform of performs) {
    const fromSection = perform.from.section;
    const toSection = perform.to.section;
    if (!fromSection || !toSection) continue;
    const key = `${fromSection}→${toSection}`;
    const aggregate = sectionCallMap.get(key) ?? {
      fromSection,
      toSection,
      callers: new Set<string>(),
      targets: new Set<string>(),
      count: 0,
    };
    aggregate.callers.add(perform.from.name);
    aggregate.targets.add(perform.to.name);
    aggregate.count += 1;
    sectionCallMap.set(key, aggregate);
  }
  const sectionCalls = [...sectionCallMap.values()]
    .map((entry) => ({
      fromSection: entry.fromSection,
      toSection: entry.toSection,
      count: entry.count,
      callers: [...entry.callers].sort((a, b) => a.localeCompare(b)),
      targets: [...entry.targets].sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => a.fromSection.localeCompare(b.fromSection) || a.toSection.localeCompare(b.toSection));

  const response: Record<string, unknown> = {
    query: {
      type: "procedure_flow",
      path: query.path,
      procedure: query.procedure ?? null,
      procedure_kind: query.procedureKind ?? null,
      maxDepth: query.maxDepth,
    },
    unit: model.units[0] ?? null,
    summary: {
      sections: procedures.filter((procedure) => procedure.kind === "section").length,
      paragraphs: procedures.filter((procedure) => procedure.kind === "paragraph").length,
      performRelations: performs.length,
      sectionCalls: sectionCalls.length,
    },
    procedures: {
      sections: procedures
        .filter((procedure) => procedure.kind === "section")
        .map((procedure) => procedureSummary(procedure)),
      paragraphs: procedures
        .filter((procedure) => procedure.kind === "paragraph")
        .map((procedure) => procedureSummary(procedure)),
    },
    performs,
    sectionCalls,
  };

  if (!query.procedure) return response;

  const focus = resolveProcedure(procedures, query.procedure, query.procedureKind);
  const adjacency = new Map<string, Array<CodeRelation & { metadata?: Record<string, unknown> }>>();
  for (const relation of performRelations) {
    const fromKey = relation.from.toLowerCase();
    const fromList = adjacency.get(fromKey) ?? [];
    fromList.push(relation);
    adjacency.set(fromKey, fromList);

    const fromProcedure = procedureByName.get(fromKey);
    const fromSection = procedureSectionName(fromProcedure);
    if (fromSection) {
      const sectionKey = fromSection.toLowerCase();
      const sectionList = adjacency.get(sectionKey) ?? [];
      sectionList.push({
        ...relation,
        from: fromSection,
        metadata: {
          ...(relation.metadata ?? {}),
          viaParagraph: relation.from,
        },
      });
      adjacency.set(sectionKey, sectionList);
    }
  }

  const flowByDepth: Array<Record<string, unknown>> = [];
  const visited = new Set<string>([focus.name.toLowerCase()]);
  let frontier = new Set<string>([focus.name.toLowerCase()]);

  for (let depth = 1; depth <= query.maxDepth; depth++) {
    const edges = [...frontier].flatMap((name) => adjacency.get(name) ?? []);
    const currentLevelTargets = new Set<string>();
    for (const edge of edges) {
      const targetKey = edge.to.toLowerCase();
      if (visited.has(targetKey)) continue;
      currentLevelTargets.add(targetKey);
    }
    if (currentLevelTargets.size === 0) break;

    const nodes = [...currentLevelTargets]
      .sort((a, b) => a.localeCompare(b))
      .map((targetKey) => {
        visited.add(targetKey);
        const targetProcedure = procedureByName.get(targetKey);
        const via = edges
          .filter((edge) => edge.to.toLowerCase() === targetKey)
          .map((edge) => {
            const fromProcedure = procedureByName.get(edge.from.toLowerCase());
            return {
              from: edge.from,
              fromKind: fromProcedure?.kind ?? null,
              fromSection: procedureSectionName(fromProcedure),
              viaParagraph: typeof edge.metadata?.viaParagraph === "string" ? edge.metadata.viaParagraph : null,
              line: edge.loc.line,
              thru: typeof edge.metadata?.thru === "string" ? edge.metadata.thru : null,
            };
          });
        return {
          name: targetProcedure?.name ?? targetKey,
          kind: targetProcedure?.kind ?? null,
          parentUnit: targetProcedure?.parentUnit ?? null,
          parentProcedure: targetProcedure?.parentProcedure ?? null,
          section: procedureSectionName(targetProcedure),
          resolved: Boolean(targetProcedure),
          loc: targetProcedure?.loc ?? null,
          via,
        };
      });

    flowByDepth.push({ depth, nodes });
    frontier = currentLevelTargets;
  }

  response.focus = procedureSummary(focus);
  response.flowByDepth = flowByDepth;
  response.summary = {
    ...(response.summary as Record<string, unknown>),
    reachableProcedures: flowByDepth.reduce((count, level) => count + (((level.nodes as unknown[])?.length) ?? 0), 0),
    focusDepths: flowByDepth.length,
  };
  return response;
}

function codeQueryConsumesCompiledArtifacts(wiki: Wiki, args: Record<string, unknown>): boolean {
  const queryType = args.query_type as string | undefined;
  if (queryType === "impact") return true;
  return queryType !== undefined && workspacePlugins(wiki).answering(queryType).some((p) => p.queries![queryType]!.readsCompiledArtifacts === true);
}

/** The message for a `language` that is not a plugin of this workspace. */
function unknownLanguage(wiki: Wiki, language: string): string {
  const have = workspacePlugins(wiki).list().map((p) => p.id);
  return `${language} is not a language plugin of this workspace, which uses ${have.join(", ")}. ` +
    `Use one of those, or leave language out.`;
}

/**
 * A code_query type a plugin answers (CodeAnalysisPlugin.queries): the plugin `language`
 * names, else the first that has it.
 */
async function runPluginQuery(wiki: Wiki, queryType: string | undefined, args: Record<string, unknown>): Promise<unknown> {
  const plugins = workspacePlugins(wiki);
  const answering = queryType ? plugins.answering(queryType) : [];
  if (answering.length === 0) {
    const types = [...CORE_QUERY_TYPES, ...plugins.list().flatMap((p) => Object.keys(p.queries ?? {}))];
    throw new Error(`Unknown code_query query_type: "${queryType}". Expected: ${[...new Set(types)].join(" | ")}`);
  }
  const language = (args.language as string | undefined)?.trim().toLowerCase() || undefined;
  let plugin = answering[0]!;
  if (language) {
    const named = plugins.get(language);
    if (!named) throw new Error(unknownLanguage(wiki, language));
    if (!named.queries?.[queryType!]) {
      throw new Error(`The ${named.id} plugin does not answer ${queryType}; ${answering.map((p) => p.id).join(", ")} does. Leave language out, or name that plugin.`);
    }
    plugin = named;
  }
  const query = plugin.queries![queryType!]!;
  const result = await query.run(args, {
    pluginId: plugin.id,
    // The file's text whatever its extension: a plugin reads its own artifacts and sources.
    readRaw: async (path) => {
      const full = safePath(wiki.config.rawDir, path);
      return existsSync(full) && statSync(full).isFile() ? readFileSync(full, "utf-8") : null;
    },
  });
  // A result with an envelope says whether what it was read off is current.
  if (!result || typeof result !== "object" || !isEnvelope((result as Record<string, unknown>).evidence)) return result;
  const freshness = query.readsCompiledArtifacts
    ? graphFreshness(wiki, graphPlugins(wiki, plugin.id), result)
    : typeof args.path === "string" ? fileFreshness(wiki, args.path) : null;
  return freshness ? current(result as Record<string, unknown>, freshness) : result;
}

/** A plugin and, through graphInputs, the plugins whose graphs its own is built from
 *  (an input that builds no graph gives it nothing). */
function graphPlugins(wiki: Wiki, id: string): string[] {
  const plugins = workspacePlugins(wiki);
  const out: string[] = [];
  const visit = (pid: string) => {
    if (out.includes(pid)) return;
    const plugin = plugins.get(pid);
    if (!plugin || (pid !== id && !plugin.buildKnowledgeGraph)) return;
    out.push(pid);
    for (const input of plugin.graphInputs ?? []) visit(input);
  };
  visit(id);
  return out;
}

function isEnvelope(value: unknown): value is EvidenceEnvelope {
  return !!value && typeof value === "object" && typeof (value as EvidenceEnvelope).confidence === "string"
    && typeof (value as EvidenceEnvelope).rationale === "string";
}

/** A code_query response that says, when what it was read off is not current, which files to parse. */
function current<T extends Record<string, unknown>>(response: T, freshness: CodeFreshness): T {
  if (freshness.current || !isEnvelope(response.evidence)) return response;
  return { ...response, evidence: withFreshness(response.evidence, freshness), freshness };
}

/** The parser could not read all of the file: what it left out is not in the model. */
function withParseErrors(evidence: EvidenceEnvelope, model: NormalizedCodeModel, filePath: string): EvidenceEnvelope {
  const errors = (model.diagnostics ?? []).filter((d) => d.severity === "error");
  if (errors.length === 0) return evidence;
  return {
    ...evidence,
    confidence: evidence.confidence === "strong" ? "weak" : evidence.confidence,
    rationale: `${evidence.rationale} The parser reported ${errors.length} error(s) in ${filePath} (${errors[0]!.message}${errors.length > 1 ? " …" : ""}): what it could not read is not in the model.`,
  };
}

/**
 * The code graph for impact queries. With a language, that plugin's graph;
 * without one, every plugin's graph merged into one, so impact crosses from
 * COBOL programs to the JCL steps and jobs that run them.
 */
async function loadCompiledGraph(wiki: Wiki, language?: string): Promise<KnowledgeGraph> {
  if (language) {
    const plugin = workspacePlugins(wiki).get(language);
    if (!plugin) throw new Error(unknownLanguage(wiki, language));
    const graph = await readCompiledGraph(wiki, plugin);
    if (!graph) {
      throw new Error(
        `No code graph for ${plugin.id.toUpperCase()} yet: no ${plugin.id.toUpperCase()} file has been parsed. Run code_parse on one or more ${plugin.id.toUpperCase()} files first.`
      );
    }
    return deserializeGraph(graph);
  }
  const graphs: SerializedGraph[] = [];
  for (const plugin of workspacePlugins(wiki).inGraphOrder()) {
    if (!plugin.buildKnowledgeGraph) continue;
    const graph = await readCompiledGraph(wiki, plugin);
    if (graph) graphs.push(graph);
  }
  if (graphs.length === 0) {
    const languages = workspacePlugins(wiki).list().filter((p) => p.buildKnowledgeGraph).flatMap((p) => p.languages).join(" or ");
    throw new Error(`No code graph yet: no source file has been parsed. Run code_parse on ${languages} files first.`);
  }
  return graphs.length === 1 ? deserializeGraph(graphs[0]!) : mergeGraphs(graphs);
}

async function readCompiledGraph(wiki: Wiki, plugin: CodeAnalysisPlugin): Promise<SerializedGraph | null> {
  const rawResult = await wiki.rawRead(`parsed/${plugin.id}/knowledge-graph.json`);
  if (!rawResult || rawResult.content === null) return null;
  try {
    return JSON.parse(rawResult.content) as SerializedGraph;
  } catch (err) {
    throw new Error(`The code graph built for ${plugin.id.toUpperCase()} cannot be read (${err instanceof Error ? err.message : String(err)}). Run code_parse on the files again to rebuild it.`);
  }
}

/** The compiled graphs a plugin's graph reads (its graphInputs), as they are on disk now. */
function graphInputsFor(wiki: Wiki, plugin: CodeAnalysisPlugin): { graphs: Record<string, unknown> } {
  const graphs: Record<string, unknown> = {};
  for (const id of plugin.graphInputs ?? []) {
    const file = join(wiki.config.rawDir, "parsed", id, "knowledge-graph.json");
    if (!existsSync(file)) continue;
    try {
      graphs[id] = JSON.parse(readFileSync(file, "utf-8"));
    } catch {
      // Left out: the input's next rebuild writes it again and rebuilds this graph.
    }
  }
  return { graphs };
}

function removeParsedArtifactIfExists(wiki: Wiki, relativePath: string): void {
  const fullPath = safePath(wiki.config.rawDir, relativePath);
  if (existsSync(fullPath)) rmSync(fullPath, { force: true });
  if (existsSync(`${fullPath}.meta.yaml`)) rmSync(`${fullPath}.meta.yaml`, { force: true });
}

function removeWikiPageIfExists(wiki: Wiki, pagePath: string): void {
  if (wiki.read(pagePath)) {
    wiki.delete(pagePath);
  }
}

function applyDerivedArtifacts(
  wiki: Wiki,
  pluginId: string,
  derived: {
    artifacts: Array<{ path: string; content: string }>;
    wikiPages: Array<{ path: string; content: string }>;
    staleArtifacts?: string[];
    staleWikiPages?: string[];
  },
): Array<string> {
  const writtenArtifacts: string[] = [];
  const currentArtifactPaths = new Set(derived.artifacts.map((artifact) => artifact.path));
  const currentWikiPagePaths = new Set(derived.wikiPages.map((page) => page.path));

  for (const artifactPath of derived.staleArtifacts ?? []) {
    if (!currentArtifactPaths.has(artifactPath)) {
      removeParsedArtifactIfExists(wiki, `parsed/${pluginId}/${artifactPath}`);
    }
  }
  for (const pagePath of derived.staleWikiPages ?? []) {
    if (!currentWikiPagePaths.has(pagePath)) {
      removeWikiPageIfExists(wiki, pagePath);
    }
  }

  for (const artifact of derived.artifacts) {
    wiki.rawAddParsedArtifact(`parsed/${pluginId}/${artifact.path}`, artifact.content);
    writtenArtifacts.push(`raw/parsed/${pluginId}/${artifact.path}`);
  }
  for (const page of derived.wikiPages) {
    wiki.write(page.path, page.content);
  }
  return writtenArtifacts;
}

/**
 * The wiki paths rebuildDeferredGraphs would write or delete right now, without doing it.
 * An import uses this to keep bundle files off paths a plugin owns.
 */
function pluginGeneratedWikiPaths(wiki: Wiki): Set<string> {
  const paths = new Set<string>();
  for (const plugin of workspacePlugins(wiki).inGraphOrder()) {
    const parsedDir = join(wiki.config.rawDir, "parsed", plugin.id);
    try {
      for (const page of plugin.rebuildAggregatePages?.(parsedDir) ?? []) paths.add(page.path);
      for (const page of plugin.buildKnowledgeGraph?.(parsedDir, graphInputsFor(wiki, plugin))?.wikiPages ?? []) paths.add(page.path);
      const derived = plugin.buildDerivedArtifacts?.(parsedDir, { config: wiki.config });
      for (const page of derived?.wikiPages ?? []) paths.add(page.path);
      for (const stale of derived?.staleWikiPages ?? []) paths.add(stale);
    } catch { /* a plugin that cannot build now will not write on the rebuild either */ }
  }
  return paths;
}

/**
 * Rebuild a plugin's aggregate pages, knowledge graph and derived artifacts from
 * everything parsed for it. With graphOnly, just the graph and its pages (what a
 * change in an input graph can change). Returns the wiki pages written.
 */
function rebuildPluginGraph(
  wiki: Wiki,
  plugin: CodeAnalysisPlugin,
  opts: { graphOnly?: boolean; onGraph?: (size: { nodes: number; edges: number }) => void } = {},
): string[] {
  const written: string[] = [];
  // A graph rebuilt because an input changed rewrites only the pages that came out different:
  // parsing one COBOL program must not rewrite (and log) every JCL job page.
  const write = (path: string, content: string): void => {
    if (opts.graphOnly && generatedPageUnchanged(wiki, path, content)) return;
    wiki.write(path, content);
    written.push(path);
  };
  const parsedDir = join(wiki.config.rawDir, "parsed", plugin.id);
  if (plugin.rebuildAggregatePages && !opts.graphOnly) {
    for (const page of plugin.rebuildAggregatePages(parsedDir)) {
      wiki.write(page.path, page.content);
      written.push(page.path);
    }
  }
  if (plugin.buildKnowledgeGraph) {
    const graphResult = plugin.buildKnowledgeGraph(parsedDir, graphInputsFor(wiki, plugin));
    if (graphResult) {
      wiki.rawAddParsedArtifact(
        `parsed/${plugin.id}/knowledge-graph.json`,
        JSON.stringify(graphResult.serialized, null, 2),
      );
      for (const page of graphResult.wikiPages) write(page.path, page.content);
      const serialized = graphResult.serialized as { nodes?: unknown[]; edges?: unknown[] };
      opts.onGraph?.({ nodes: serialized.nodes?.length ?? 0, edges: serialized.edges?.length ?? 0 });
    }
  }
  if (plugin.buildDerivedArtifacts && !opts.graphOnly) {
    const derived = plugin.buildDerivedArtifacts(parsedDir, { config: wiki.config });
    if (derived) {
      applyDerivedArtifacts(wiki, plugin.id, derived);
      written.push(...derived.wikiPages.map((page) => page.path));
    }
  }
  return written;
}

/**
 * True when the page exists with this body and these sources, word for word, sealed against
 * the sources as they are now. A source added again with other content changes no word of a
 * page built from it, but the page must be sealed against it again, or it reads as drifted.
 */
function generatedPageUnchanged(wiki: Wiki, path: string, content: string): boolean {
  const existing = wiki.read(path);
  if (!existing) return false;
  const next = matter(content);
  const sources = (value: unknown): string => (Array.isArray(value) ? value.map(String).sort().join("\n") : "");
  const seals = (value: unknown): string => {
    const map = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    return Object.keys(map).sort().map((key) => `${key}=${String(map[key])}`).join("\n");
  };
  return existing.content.trim() === next.content.trim()
    && sources(existing.frontmatter.sources) === sources(next.data.sources)
    && seals(existing.frontmatter.sources_sha) === seals(wiki.sourceSeals(next.data.sources));
}

/** After plugin `id`'s graph changed: rebuild the graphs that read it, if anything is parsed for them. */
function rebuildGraphsReading(wiki: Wiki, id: string): string[] {
  const written: string[] = [];
  for (const plugin of workspacePlugins(wiki).readingGraph(id)) {
    if (!existsSync(join(wiki.config.rawDir, "parsed", plugin.id))) continue;
    written.push(...rebuildPluginGraph(wiki, plugin, { graphOnly: true }));
  }
  return written;
}

/** Every plugin's graph, aggregate pages and derived artifacts, in graph order. Returns the size of each graph built. */
function rebuildDeferredGraphs(wiki: Wiki): Array<{ id: string; nodes: number; edges: number }> {
  const graphs: Array<{ id: string; nodes: number; edges: number }> = [];
  for (const plugin of workspacePlugins(wiki).inGraphOrder()) {
    rebuildPluginGraph(wiki, plugin, { onGraph: (size) => graphs.push({ id: plugin.id, ...size }) });
  }
  return graphs;
}

function resolveImpactNode(graph: KnowledgeGraph, requested: string, kind?: NodeKind): GraphNode {
  const trimmed = requested.trim();
  if (!trimmed) {
    throw new Error("node_id must not be empty");
  }
  const needle = trimmed.toLowerCase();
  const nodes = Array.from(graph.nodes.values()).filter((node) => !kind || node.kind === kind);
  // Names match without regard to case, but where that finds several (a UNIX file is
  // case-sensitive: /u/app/Data and /u/app/data are two), the one spelled exactly wins.
  const pick = (matches: GraphNode[], exact: (node: GraphNode) => boolean): GraphNode | GraphNode[] | null => {
    if (matches.length === 1) return matches[0]!;
    if (matches.length === 0) return null;
    const same = matches.filter(exact);
    return same.length === 1 ? same[0]! : matches;
  };

  const byId = pick(nodes.filter((node) => node.id.toLowerCase() === needle), (node) => node.id === trimmed);
  if (Array.isArray(byId)) {
    throw new Error(`node_id "${requested}" names more than one thing: ${byId.map((n) => n.id).join(", ")}. Pass kind, or one of these ids.`);
  }
  if (byId) return byId;

  const byLabel = pick(nodes.filter((node) => displayLabel(node.id).toLowerCase() === needle), (node) => displayLabel(node.id) === trimmed);
  if (Array.isArray(byLabel)) {
    throw new Error(
      `"${requested}" names more than one thing: ${byLabel.map((n) => n.id).join(", ")}. Pass kind, or one of these ids as node_id.`
    );
  }
  if (byLabel) return byLabel;

  if (kind) {
    const canonical = canonicalNodeId(kind, trimmed);
    const canonicalMatch = graph.nodes.get(canonical) ?? Array.from(graph.nodes.values()).find((node) => node.id.toLowerCase() === canonical.toLowerCase());
    if (canonicalMatch) return canonicalMatch;
  }

  throw new Error(`Nothing named "${requested}" in the code graph. Give a program, copybook, dataset, job or step as the source spells it (or its id, such as program:PAYROLL), and run code_parse on the file that defines it if it is new.`);
}

function summarizeEvidence(edge: GraphEdge): Record<string, unknown> {
  return {
    to: edge.to,
    toLabel: displayLabel(edge.to),
    relationship: edge.kind,
    confidence: edge.confidence,
    sourceFile: edge.evidence.sourceFile,
    line: edge.evidence.line,
    reason: edge.evidence.reason,
  };
}

function diagnosticNodeIds(diag: GraphDiagnostic): Set<string> {
  const matches = diag.message.match(/\b(?:program|copybook|dataset|job|step):[^\s"'`\],)]+/g) ?? [];
  return new Set([...matches, ...(diag.nodes ?? [])]);
}

function buildImpactResponse(graph: KnowledgeGraph, sourceNode: GraphNode, maxDepth: number): Record<string, unknown> {
  const levels = graphImpactOf(graph, sourceNode.id, maxDepth);
  const impactedIds = new Set<string>();
  let previousLevelIds = new Set<string>([sourceNode.id]);
  const impactedByDepth: Array<Record<string, unknown>> = [];
  let unresolvedNodes = 0;
  let lowerConfidencePaths = 0;

  for (let depth = 1; depth <= maxDepth; depth++) {
    const levelNodes = levels.get(depth) ?? [];
    if (levelNodes.length === 0) continue;
    const currentIds = new Set(levelNodes.map((node) => node.id));
    const nodes = levelNodes.map((node) => {
      impactedIds.add(node.id);
      if (!node.resolved) unresolvedNodes++;
      const viaEdges = graphEdgesFrom(graph, node.id).filter((edge) => previousLevelIds.has(edge.to));
      const hasLowerConfidence = viaEdges.some((edge) => edge.confidence !== "deterministic");
      if (hasLowerConfidence) lowerConfidencePaths++;
      const warnings: string[] = [];
      if (!node.resolved) warnings.push("unresolved-node");
      if (hasLowerConfidence) warnings.push("lower-confidence-path");
      return {
        node_id: node.id,
        label: displayLabel(node.id),
        kind: node.kind,
        resolved: node.resolved ?? false,
        sourceFile: node.sourceFile ?? null,
        metadata: node.metadata ?? {},
        via: viaEdges.map(summarizeEvidence),
        warnings,
      };
    });
    impactedByDepth.push({ depth, nodes });
    previousLevelIds = currentIds;
  }

  const relevantNodeIds = new Set<string>([sourceNode.id, ...impactedIds]);
  // A diagnostic is about these nodes when its message names one or it lists one in `nodes`
  // (a PROC that calls itself names the job it was being expanded in there).
  const relevantDiagnostics = graph.diagnostics.filter((diag) =>
    Array.from(diagnosticNodeIds(diag)).some((id) => relevantNodeIds.has(id))
  );

  // An error the parser or the graph builder reported on one of these nodes (a PROC it
  // could not expand, say) means part of what they lead to may be missing.
  const errorDiagnostics = relevantDiagnostics.filter((diag) => diag.severity === "error").length;

  // Envelope reflects the weakest link in the impact path: any unresolved
  // node, any non-deterministic edge or any error on the way downgrades the
  // whole response, because a consumer claiming "X impacts Y" is only as
  // strong as the shakiest hop.
  const evidence: EvidenceEnvelope =
    impactedIds.size === 0
      ? {
          confidence: "absent",
          basis: "deterministic",
          abstain: true,
          rationale: "No nodes impacted by the requested source.",
          provenance: [],
        }
      : unresolvedNodes === 0 && lowerConfidencePaths === 0 && errorDiagnostics === 0
      ? {
          confidence: "strong",
          basis: "deterministic",
          abstain: false,
          rationale: `${impactedIds.size} node(s) reachable via fully deterministic edges.`,
          provenance: [],
        }
      : unresolvedNodes === 0 && lowerConfidencePaths === 0
      ? {
          confidence: "weak",
          basis: "deterministic",
          abstain: false,
          rationale:
            `${impactedIds.size} node(s) reachable via fully deterministic edges, but `
            + `${errorDiagnostics} error(s) were reported on them: part of what they lead to may be missing (see diagnostics).`,
          provenance: [],
        }
      : {
          confidence: "weak",
          basis: "inferred",
          abstain: false,
          rationale:
            `${impactedIds.size} node(s) reached, with ${unresolvedNodes} unresolved `
            + `and ${lowerConfidencePaths} non-deterministic path(s)`
            + (errorDiagnostics > 0 ? `, and ${errorDiagnostics} error(s) reported on them.` : "."),
          provenance: [],
        };

  return {
    query: {
      requested: sourceNode.id,
      maxDepth,
    },
    source: {
      node_id: sourceNode.id,
      label: displayLabel(sourceNode.id),
      kind: sourceNode.kind,
      resolved: sourceNode.resolved ?? false,
      sourceFile: sourceNode.sourceFile ?? null,
      metadata: sourceNode.metadata ?? {},
    },
    summary: {
      affectedNodes: impactedIds.size,
      depths: impactedByDepth.length,
      unresolvedNodes,
      lowerConfidencePaths,
      diagnostics: relevantDiagnostics.length,
      errorDiagnostics,
    },
    evidence,
    impactedByDepth,
    diagnostics: relevantDiagnostics,
  };
}

/** Internal options — not exposed to MCP callers. */
/**
 * Flag a search envelope when a page it cites is in an open contradiction, was written
 * against a raw source that has since moved on, or says of itself that it is not current.
 * The first two read an index that lint and rebuild persisted: one stat each, no
 * detection. The third reads the frontmatter of the cited pages (at most three) and also
 * puts their OKF trust tier and lifecycle on the result, where the page states any.
 */
/** Pages whose sealed source is an earlier version of the raw file just added. */
/** For an import that wrote new versions of files it had imported before: which, and the
 *  pages written from the earlier ones. */
function newVersionsReport(wiki: Wiki, added: ReadonlyArray<{ path: string; previous: string }>): Record<string, unknown> {
  if (added.length === 0) return {};
  const affected = pagesCitingEarlierVersions(wiki, added.map((a) => a.path));
  return {
    new_versions: added.map((a) => ({ path: `raw/${a.path}`, supersedes: `raw/${a.previous}` })),
    ...(affected.length > 0
      ? {
          affected_pages: affected,
          next: `${affected.length} page(s) were written from a version that changed upstream. Check them against the new version and rewrite; wiki_admin action:worklist lists everything that is due.`,
        }
      : {}),
  };
}

/** The pages that cite an earlier version of any of `rawPaths`, new versions just added. */
function pagesCitingEarlierVersions(wiki: Wiki, rawPaths: readonly string[]): string[] {
  if (rawPaths.length === 0) return [];
  const added = new Set(rawPaths);
  try {
    const drift = wiki.refreshSourceDriftIndex().pages;
    return Object.entries(drift)
      .filter(([, entries]) => entries.some((e) => added.has(e.newerVersion?.replace(/^raw\//, "") ?? "")))
      .map(([page]) => page)
      .sort();
  } catch {
    return [];
  }
}

function pagesCitingEarlierVersion(wiki: Wiki, rawPath: string): string[] {
  if (!/_v\d+(\.[^./]+)?$/.test(rawPath)) return []; // not a versioned name: nothing it could supersede
  try {
    const drift = wiki.refreshSourceDriftIndex().pages;
    return Object.entries(drift)
      .filter(([, entries]) => entries.some((e) => e.newerVersion?.replace(/^raw\//, "") === rawPath))
      .map(([page]) => page)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Extra candidates fetched beyond the requested limit before ranking by currency. Without
 * them a retired page that is the best match would fill the last place and its current
 * successor, one rank below the cut, could never be brought up.
 */
const CURRENCY_HEADROOM = 10;

/**
 * Order search results by what is known about each page's currency (search-currency.ts):
 * the frontmatter of the pages found, and the source-drift index that lint and rebuild keep.
 */
function rankSearchResults(wiki: Wiki, results: SearchResult[]): SearchResult[] {
  if (results.length === 0) return results;
  const drift = wiki.sourceDriftIndex()?.pages ?? {};
  return rankByCurrency(results, (path) => {
    const page = wiki.read(path);
    if (!page) return undefined;
    const lc = okfLifecycle(page.frontmatter, path);
    const generatedAt = parseOkfTimestamp((page.frontmatter.generated as Record<string, unknown> | undefined)?.at);
    const updatedAt = page.updated ? Date.parse(page.updated) : NaN;
    return {
      deprecated: lc.status === "deprecated",
      stale: lc.staleness === "stale" || lc.staleness === "malformed",
      drifted: (drift[path]?.length ?? 0) > 0,
      changedAt: generatedAt ?? (Number.isFinite(updatedAt) ? updatedAt : undefined),
    };
  });
}

function readMinTrust(value: unknown): "machine-confirmed" | "human-reviewed" | undefined {
  if (value === undefined || value === null || value === "" || value === "unverified") return undefined;
  if (value === "machine-confirmed" || value === "human-reviewed") return value;
  throw new Error(`min_trust: unknown tier "${String(value)}". Expected: machine-confirmed | human-reviewed`);
}

function withIndexDowngrades(
  wiki: Wiki,
  results: SearchResult[],
  envelope: EvidenceEnvelope,
  minTrust?: "machine-confirmed" | "human-reviewed",
): EvidenceEnvelope {
  if (envelope.abstain || results.length === 0) return envelope;
  const cited = results.slice(0, PROVENANCE_LIMIT);
  let out = envelope;
  const lifecycle: Array<{ page: string; concerns: string[] }> = [];
  const trusted: TrustedResult[] = [];
  for (const r of cited) {
    const page = wiki.read(r.path);
    if (!page) continue;
    const lc = okfLifecycle(page.frontmatter, r.path);
    const trust = okfTrust(page.frontmatter);
    const tier = trust?.tier;
    trusted.push({ page: r.path, tier, lapsed: trust?.lapsed, beforeChange: trust?.before_change });
    if (tier || lc.status !== undefined || lc.staleness !== "unset") {
      r.okf = {
        ...(tier ? { trust_tier: tier } : {}),
        ...(trust?.lapsed ? { review_lapsed: true } : {}),
        ...(lc.status !== undefined ? { status: lc.status } : {}),
        ...(lc.supersededBy ? { superseded_by: lc.supersededBy } : {}),
        ...(lc.staleAfter !== undefined ? { stale_after: lc.staleAfter, stale: lc.staleness !== "fresh" } : {}),
      };
    }
    lifecycle.push({ page: r.path, concerns: lifecycleConcerns(lc) });
  }
  out = downgradeForLifecycle(out, lifecycle);
  out = applyTrust(out, trusted, minTrust);
  const contradictions = wiki.contradictionIndex();
  if (contradictions) {
    out = downgradeForContradictions(
      out,
      cited.map((r) => ({ page: r.path, disputes: contradictions.pages[r.path] ?? [] })),
    );
  }
  const checked = wiki.sourceCheckIndex();
  if (checked) {
    out = downgradeForSourceMismatch(
      out,
      cited.map((r) => ({
        page: r.path,
        mismatches: (checked.pages[r.path]?.mismatches ?? []).map((m) => ({ source: m.source, pageSays: m.pageSays, sourceSays: m.sourceSays })),
      })),
    );
  }
  const drift = wiki.sourceDriftIndex();
  if (drift) {
    out = downgradeForSourceDrift(
      out,
      cited.map((r) => ({
        page: r.path,
        sources: (drift.pages[r.path] ?? []).map((d) => ({ source: d.source, detail: describeSourceDrift(d) })),
      })),
    );
  }
  return out;
}

function reconcileSide(page: WikiPage, excerpt: string): Record<string, unknown> {
  return {
    page: page.path,
    title: page.title,
    excerpt,
    sources: page.sources,
    ...(page.updated ? { updated: page.updated } : {}),
  };
}

/** The error for a page that is not there. */
function pageNotFound(pagePath: string): string {
  return `No page ${pagePath} in wiki/. Give the path relative to wiki/; wiki_search finds a page by what it is about.`;
}

/** How a set of contradictions came to be known, for a rationale. */
function howFound(list: Array<{ kind?: string }>): string {
  const recorded = list.filter((c) => c.kind === "recorded").length;
  if (recorded === 0) return "found by pattern matching on dates, numbers, versions, negations and frontmatter";
  if (recorded === list.length) return "recorded with wiki_admin action:dispute";
  return "found by pattern matching on dates, numbers, versions, negations and frontmatter, or recorded with wiki_admin action:dispute";
}

/**
 * `wiki_admin action:reconcile`. Without `winner`: show both claims and where each page
 * says its claim comes from. With `winner`: write a reconciliation page that records the
 * agent's decision. The tool never picks a side, never edits the two pages, and reports
 * the outcome as inferred so the decision stays auditable.
 */
function reconcilePages(
  wiki: Wiki,
  args: Record<string, unknown>,
): { written: boolean; response: Record<string, unknown> } {
  const need = (name: string): string => {
    const v = args[name];
    if (typeof v !== "string" || v.trim() === "") throw new Error(`wiki_admin reconcile: "${name}" is required`);
    return v.trim();
  };
  const load = (name: string): WikiPage => {
    const page = wiki.read(need(name));
    if (!page) throw new Error(`wiki_admin reconcile: no such page "${args[name]}". Give the path relative to wiki/, as the worklist or lint names it.`);
    return { ...page, path: page.path.replace(/\\/g, "/") };
  };
  const a = load("page_a");
  const b = load("page_b");
  if (a.path === b.path) throw new Error("wiki_admin reconcile: page_a and page_b are the same page");

  const between = <T extends { pageA: string; pageB: string }>(list: T[]) =>
    list.filter((c) => (c.pageA === a.path && c.pageB === b.path) || (c.pageA === b.path && c.pageB === a.path));
  // Detection over these two pages only: a pair is found whatever the rest of the wiki holds.
  const state = wiki.contradictionState(undefined, { between: [a.path, b.path] });
  const open = between(state.active);
  const settled = between(state.reconciled);
  const sideOf = (c: { pageA: string; excerptA: string; excerptB: string }, page: WikiPage) =>
    reconcileSide(page, c.pageA === page.path ? c.excerptA : c.excerptB);
  const provenance = [a, b].flatMap((p) => [
    { wikiPage: `wiki/${p.path}` },
    ...p.sources.filter((src) => src.startsWith("raw/")).map((src) => ({ raw: src })),
  ]);
  const alreadyReconciled = settled.map((c) => ({ claim: c.claim, resolution: c.resolution }));

  if (open.length === 0) {
    return {
      written: false,
      response: {
        page_a: a.path,
        page_b: b.path,
        contradictions: [],
        already_reconciled: alreadyReconciled,
        evidence: absentDeterministic(
          settled.length > 0
            ? `No open contradiction between ${a.path} and ${b.path}; ${settled.length} already reconciled.`
            : `Detection finds no contradiction between ${a.path} and ${b.path}.`,
          [{ wikiPage: `wiki/${a.path}` }, { wikiPage: `wiki/${b.path}` }],
        ),
      },
    };
  }

  const contradictions = open.map((c) => ({
    claim: c.claim,
    severity: c.severity,
    a: sideOf(c, a),
    b: sideOf(c, b),
  }));

  const winnerArg = args.winner;
  if (typeof winnerArg !== "string" || winnerArg.trim() === "") {
    return {
      written: false,
      response: {
        page_a: a.path,
        page_b: b.path,
        contradictions,
        already_reconciled: alreadyReconciled,
        next: "Compare the sources of both pages, then call reconcile again with `winner` set to the page whose claim holds, and a `note` saying why.",
        evidence: {
          confidence: "weak",
          basis: "inferred",
          abstain: false,
          rationale:
            `${open.length} open contradiction(s) between ${a.path} and ${b.path}, ${howFound(open)}. ` +
            `Which page is right is not decided here.`,
          provenance,
        } satisfies EvidenceEnvelope,
      },
    };
  }

  const winnerPage = wiki.read(winnerArg.trim());
  const winnerPath = winnerPage?.path.replace(/\\/g, "/");
  if (winnerPath !== a.path && winnerPath !== b.path) {
    throw new Error(`wiki_admin reconcile: winner must be page_a or page_b, got "${winnerArg}"`);
  }
  const winner = winnerPath === a.path ? a : b;
  const loser = winner === a ? b : a;
  const note = typeof args.note === "string" ? args.note.trim() : "";
  const slugOf = (p: WikiPage | string) => (typeof p === "string" ? p : p.path).replace(/\.md$/, "");
  const [first, second] = [a, b].sort((x, y) => x.path.localeCompare(y.path));
  const pair = [first!.path, second!.path];
  // The readable part of the name can be the same for different pairs (a/b.md and a-b.md
  // both flatten to "a-b"), so the name also carries a hash of the exact pair.
  const pairHash = createHash("sha256").update(pair.join("\u0000")).digest("hex").slice(0, 8);
  const flat = (p: WikiPage) => slugOf(p).replace(/\//g, "-");
  const resolutionPath = `reconciliation-${flat(first!)}-vs-${flat(second!)}-${pairHash}.md`;

  // Decisions an earlier reconciliation of this pair recorded are carried over whole:
  // each claim keeps its own winner, quoted evidence and reason.
  type Decision = {
    claim: string;
    /** What the claim is about, when it names a thing: one label can stand for claims about
     *  two ("requires java ?" for Service A and for Service B); the decision settles one. */
    subject?: string;
    winner: string;
    superseded: string;
    kept_excerpt: string;
    superseded_excerpt: string;
    note: string;
    decided_at: string;
  };
  const earlier = wiki.read(resolutionPath);
  let earlierDecisions: Decision[] = [];
  if (earlier) {
    const earlierPair = Array.isArray(earlier.frontmatter.reconciles)
      ? (earlier.frontmatter.reconciles as unknown[]).map(String)
      : [];
    if (earlierPair.length !== 2 || earlierPair[0] !== pair[0] || earlierPair[1] !== pair[1]) {
      throw new Error(
        `wiki_admin reconcile: ${resolutionPath}, where this decision would be written, already exists and is about other pages; it was left alone. Rename or move that page, then reconcile again.`,
      );
    }
    if (Array.isArray(earlier.frontmatter.decisions)) {
      earlierDecisions = (earlier.frontmatter.decisions as Array<Record<string, unknown>>)
        .filter((d) => d && typeof d.claim === "string")
        .map((d) => ({
          claim: String(d.claim),
          ...(typeof d.subject === "string" && d.subject !== "" ? { subject: d.subject } : {}),
          winner: String(d.winner ?? ""),
          superseded: String(d.superseded ?? ""),
          kept_excerpt: String(d.kept_excerpt ?? ""),
          superseded_excerpt: String(d.superseded_excerpt ?? ""),
          note: String(d.note ?? ""),
          decided_at: String(d.decided_at ?? ""),
        }));
    }
  }
  const excerptOf = (c: (typeof open)[number], page: WikiPage) => (c.pageA === page.path ? c.excerptA : c.excerptB);
  const decidedAt = new Date().toISOString();
  const newDecisions: Decision[] = open.map((c) => ({
    claim: c.claim,
    ...(c.subject ? { subject: c.subject } : {}),
    winner: winner.path,
    superseded: loser.path,
    kept_excerpt: excerptOf(c, winner),
    superseded_excerpt: excerptOf(c, loser),
    note,
    decided_at: decidedAt,
  }));
  const decisionKey = (d: Decision) => `${d.claim}\u0000${d.subject ?? ""}`;
  const newClaims = new Set(newDecisions.map(decisionKey));
  const decisions = [...earlierDecisions.filter((d) => !newClaims.has(decisionKey(d))), ...newDecisions];
  const sourcesLine = (p: WikiPage) => (p.sources.length > 0 ? p.sources.join(", ") : "none listed");

  const frontmatter = {
    title: `Reconciliation: ${first!.title} vs ${second!.title}`,
    type: "synthesis",
    synthesis: true,
    reconciles: pair,
    reconciled_claims: [...new Set(decisions.map((d) => d.claim))],
    decisions,
    derived_from: pair,
    sources: [...new Set([...a.sources, ...b.sources])],
    tags: ["reconciliation"],
  };
  const body = [
    `# Reconciliation: ${first!.title} vs ${second!.title}`,
    "",
    `[[${slugOf(first!)}]] and [[${slugOf(second!)}]] disagree. This page records, claim by claim, which side was kept. ` +
      `Each decision is a judgement by the agent that made it, not a fact from a source: both claims and their sources are kept below so it can be checked.`,
    "",
    "## Decisions",
    "",
    ...decisions.flatMap((d) => [
      `### ${d.claim}${d.subject ? ` (${d.subject})` : ""}`,
      "",
      `- Kept — [[${slugOf(d.winner)}]]: "${d.kept_excerpt}"`,
      `- Superseded — [[${slugOf(d.superseded)}]]: "${d.superseded_excerpt}"`,
      `- Reason: ${d.note || "none given"}`,
      ...(d.decided_at ? [`- Decided: ${d.decided_at.slice(0, 10)}`] : []),
      "",
    ]),
    "## Sources",
    "",
    `- [[${slugOf(first!)}]]: ${sourcesLine(first!)}`,
    `- [[${slugOf(second!)}]]: ${sourcesLine(second!)}`,
    "",
  ].join("\n");
  wiki.write(resolutionPath, matter.stringify(body, frontmatter), "reconcile");
  const index = wiki.refreshContradictionIndex();

  return {
    written: true,
    response: {
      ok: true,
      resolution_page: resolutionPath,
      winner: winner.path,
      superseded: loser.path,
      reconciled_claims: open.map((c) => c.claim),
      contradictions,
      still_disputed: Object.keys(index.pages).length,
      evidence: {
        confidence: "weak",
        basis: "inferred",
        abstain: false,
        rationale:
          `${winner.path} was kept over ${loser.path} by the caller's judgement` +
          (note ? ` ("${note}")` : " (no reason given)") +
          `. Neither page was edited; both claims and their sources are in ${resolutionPath}.`,
        provenance: [{ wikiPage: `wiki/${resolutionPath}` }, ...provenance],
      } satisfies EvidenceEnvelope,
    },
  };
}

function isDecisionPage(page: WikiPage | null): boolean {
  return page !== null && (isReconciliationPage(page) || isDisputePage(page));
}

/** Most conflicts a wiki_write result lists; the rest are counted. */
const MAX_WRITE_CONFLICTS = 20;

/**
 * The `possible_conflicts` of a wiki_write result: each statement of the written page that
 * a related page states differently, or that a recorded dispute names, with both excerpts.
 * Errors (far apart) first.
 */
function possibleConflicts(pagePath: string, found: Contradiction[]): Record<string, unknown> {
  const self = pageKey(pagePath);
  const rank = (c: Contradiction) => (c.severity === "error" ? 0 : 1);
  const listed = [...found].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_WRITE_CONFLICTS).map((c) => {
    const mine = c.pageA === self;
    return {
      page: mine ? c.pageB : c.pageA,
      claim: c.claim,
      ...(c.kind ? { kind: c.kind } : {}),
      ...(c.subject ? { subject: c.subject } : {}),
      excerpt: mine ? c.excerptA : c.excerptB,
      counter_excerpt: mine ? c.excerptB : c.excerptA,
      severity: c.severity,
    };
  });
  const others = new Set(found.map((c) => (c.pageA === self ? c.pageB : c.pageA))).size;
  return {
    possible_conflicts: listed,
    ...(found.length > listed.length ? { possible_conflicts_total: found.length } : {}),
    next: `The page was written. It disagrees with ${others} other page(s) on ${found.length} point(s). ` +
      "Check each against its sources: correct the page that is wrong, or record which one is right with wiki_admin action:reconcile (page_a, page_b, winner, note).",
  };
}

/**
 * The source-check part of a wiki_write result (src/source-check.ts): what the page states
 * otherwise than a raw file it cites, and the figures none of them contains. Its `next`
 * sentence is added to the one possible_conflicts may have set.
 */
function addSourceFindings(result: Record<string, unknown>, entry: SourceCheckEntry): void {
  const steps: string[] = [];
  if (entry.mismatches.length > 0) {
    result.source_mismatches = entry.mismatches.slice(0, MAX_WRITE_CONFLICTS).map((m) => ({
      claim: m.claim,
      kind: m.kind,
      page_says: m.pageSays,
      source: m.source,
      source_says: m.sourceSays,
    }));
    if (entry.mismatches.length > MAX_WRITE_CONFLICTS) result.source_mismatches_total = entry.mismatches.length;
    steps.push(`It states ${entry.mismatches.length} thing(s) otherwise than a source it cites: read the source and correct the page, or cite the source its value comes from.`);
  }
  if (entry.notInSources.length > 0) {
    result.not_in_sources = entry.notInSources.slice(0, MAX_WRITE_CONFLICTS).map((n) => ({ kind: n.kind, value: n.value, page_says: n.pageSays }));
    if (entry.notInSources.length > MAX_WRITE_CONFLICTS) result.not_in_sources_total = entry.notInSources.length;
    steps.push(`${entry.notInSources.length} value(s) it states are in none of its sources: cite where each comes from, or correct it.`);
  }
  if (steps.length === 0) return;
  const before = typeof result.next === "string" ? result.next : "The page was written.";
  result.next = `${before} ${steps.join(" ")}`;
}

export interface HandleToolOpts {
  /** When true, wiki_write/wiki_delete skip rebuildIndex (batch rebuilds once at end). */
  skipRebuild?: boolean;
  /** When true, code_parse skips aggregate + graph rebuild (batch rebuilds once at end). */
  skipGraphRebuild?: boolean;
  /** A batch's map of the wiki's pages, read at its first write and kept current by its
   *  wiki_write and wiki_delete operations, so that each write's conflict check does not
   *  read the whole wiki again. `current` is null until read, and after an operation that
   *  may change pages some other way. */
  batchPages?: { current: Map<string, WikiPage> | null };
}

/** The wiki's pages after `changed` was written or deleted: the batch's map brought up to
 *  date for that one page, or a fresh read. */
function pagesAfterChange(wiki: Wiki, changed: string, shared?: { current: Map<string, WikiPage> | null }): Map<string, WikiPage> {
  if (!shared) return wiki.buildPageCache();
  if (!shared.current) return (shared.current = wiki.buildPageCache());
  const key = pageKey(changed);
  const page = key.endsWith(".md") && !isSystemPage(key) ? wiki.read(key) : null;
  if (page) shared.current.set(key, page);
  else shared.current.delete(key);
  return shared.current;
}

/**
 * Build a knowledge_gap suggestion when a search returns no results.
 * Derives suggested_page, suggested_title, type, and tags from the query
 * using the same heuristics as wiki_write auto-classification.
 *
 * @param forceType  When the caller searched with a type filter, use that type
 *                   instead of the classify() guess (avoids inconsistency).
 */
function buildKnowledgeGap(query: string, wiki: Wiki, forceType?: string): Record<string, unknown> {
  const classification = wiki.classify(query);
  const type = forceType ?? classification.type;
  // Title-case each word of the query
  const suggestedTitle = query
    .split(/\s+/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
  // Slug: lowercase ASCII, collapse spaces to hyphens, max 50 chars.
  // Falls back to a hex digest of the query for non-ASCII (CJK etc.) text.
  let slug = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 50)
    .replace(/-$/, "");
  if (!slug) {
    // Non-ASCII query (e.g. CJK) — use a short hash to avoid "concept-.md"
    let h = 0;
    for (let i = 0; i < query.length; i++) h = (Math.imul(31, h) + query.charCodeAt(i)) | 0;
    slug = (h >>> 0).toString(16).slice(0, 8);
  }
  const suggestedPage = `${type}-${slug}.md`;
  return {
    query,
    suggested_page: suggestedPage,
    suggested_title: suggestedTitle,
    suggested_type: type,
    suggested_tags: classification.tags,
    hint: `No pages found for "${query}". Use wiki_write to create "${suggestedPage}".`,
  };
}

/** Shared page-content reader used by wiki_search (read_top_n mode) and wiki_search_read. */
function readPagesContent(
  wiki: Wiki,
  paths: string[],
  sectionFilter: string | undefined,
  perPageLimit: number,
  includeToc: boolean,
): Array<Record<string, unknown>> {
  const pages: Array<Record<string, unknown>> = [];
  for (const pagePath of paths) {
    try {
      const page = wiki.read(pagePath);
      if (!page) throw new Error(pageNotFound(pagePath));
      const fullPath = join(wiki.config.wikiDir, page.path);
      const raw = readFileSync(fullPath, "utf-8");

      if (sectionFilter) {
        const sections = splitSections(raw);
        const target = findSectionByHeading(sections, sectionFilter);
        if (!target) {
          pages.push({
            path: pagePath,
            content: null,
            error: `Section "${sectionFilter}" not found`,
            toc: buildToc(sections) || null,
          });
          continue;
        }
        const targetIdx = sections.indexOf(target);
        let hasSubsections = false;
        const parts = [target.content];
        for (let i = targetIdx + 1; i < sections.length; i++) {
          const s = sections[i]!;
          if (s.level <= target.level && s.heading !== "") break;
          if (s.heading !== "") hasSubsections = true;
          parts.push(s.content);
        }
        const sectionText = parts.join("\n");
        const sectionLines = sectionText.split("\n");
        const truncated = sectionLines.length > perPageLimit;
        pages.push({
          path: pagePath,
          content: truncated ? sectionLines.slice(0, perPageLimit).join("\n") : sectionText,
          truncated,
          ...(truncated ? { total_lines: sectionLines.length } : {}),
          ...(truncated && hasSubsections ? { has_subsections: true } : {}),
          ...(truncated && includeToc ? { toc: buildToc(sections) } : {}),
        });
      } else {
        const lines = raw.split("\n");
        const truncated = lines.length > perPageLimit;
        pages.push({
          path: pagePath,
          content: truncated ? lines.slice(0, perPageLimit).join("\n") : raw,
          truncated,
          ...(truncated ? { total_lines: lines.length } : {}),
          ...(truncated && includeToc ? { toc: buildToc(splitSections(raw)) } : {}),
        });
      }
    } catch (err) {
      pages.push({
        path: pagePath,
        content: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return pages;
}

/**
 * Best-effort regeneration of `wiki/evidence-report.md`. Called from
 * `runPostRebuildEvidence` below, which both the inline and batched
 * rebuild paths invoke. The rebuild never fails on evidence
 * bookkeeping, but the flag is operator-requested — both callers
 * surface success or failure into their visible response so `ok:true`
 * never implies the regen happened when it didn't.
 */
function regenerateEvidenceReport(
  wiki: Wiki,
): { ok: true; writtenTo: string } | { ok: false; error: string } {
  try {
    const er = runEvidenceReport(wiki, { write: true });
    // `write: true` always sets `writtenTo`; the null-check is here only
    // because the public signature keeps `writtenTo?: string` rather than
    // paying for overloads to narrow it for a single caller.
    if (!er.writtenTo) {
      return { ok: false, error: "runEvidenceReport(write:true) returned no writtenTo path" };
    }
    return { ok: true, writtenTo: er.writtenTo };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function regenerateOkfReport(
  wiki: Wiki,
): { ok: true; writtenTo: string } | { ok: false; error: string } {
  try {
    const result = runOkfPackageReport(wiki, { write: true });
    if (!result.writtenTo) {
      return { ok: false, error: "runOkfPackageReport(write:true) returned no writtenTo path" };
    }
    return { ok: true, writtenTo: result.writtenTo };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Single source of truth for the post-rebuild evidence / OKF bookkeeping that
 * the full rebuild (fullRebuild) and a batch's end-of-batch index rebuild
 * execute: (1) one-shot migration of pre-existing pages, (2) weekly
 * digest line into wiki/log.md, (3) optional opt-in evidence-report regen,
 * (4) optional OKF package report regen.
 *
 * Returns:
 *   - `parts`: message fragments for the inline handler to append to its
 *     ok-message. The batch handler does not surface these and may
 *     discard them — current behavior is to omit migration / digest
 *     messages from batch responses (they remain in log.md).
 *   - `evidence`: the regen result when `regenerateReport` was true,
 *     `null` otherwise. Both call sites consume this to surface failure
 *     into their visible response shape.
 *   - `okf`: the regen result when `regenerateOkfReport` was true,
 *     `null` otherwise.
 */
function runPostRebuildEvidence(
  wiki: Wiki,
  opts: { regenerateReport: boolean; regenerateOkfReport: boolean },
): {
  parts: string[];
  evidence: { ok: true; writtenTo: string } | { ok: false; error: string } | null;
  okf: { ok: true; writtenTo: string } | { ok: false; error: string } | null;
} {
  const parts: string[] = [];

  let migration: ReturnType<typeof migrateExistingPagesForEvidence> | null = null;
  try {
    const pluginIds = workspacePlugins(wiki).list().map((p) => p.id);
    migration = migrateExistingPagesForEvidence(wiki, pluginIds);
  } catch { /* never fails the rebuild */ }
  if (migration && !migration.alreadyMigrated && migration.totalPages > 0) {
    parts.push(
      `Evidence migration: ${migration.totalPages} pages — ` +
        `${migration.grounded} grounded, ` +
        `${migration.syntheses + migration.preExistingSynthesis} synthesis, ` +
        `${migration.legacy} legacy-unsupported`,
    );
  }

  try {
    const week = summarizeLastWeek(wiki.config.workspace);
    if (week.totalWrites > 0 || week.unsupportedTransitions > 0) {
      const ratioStr =
        week.wouldRejectRatio === null
          ? ""
          : ` — ${(week.wouldRejectRatio * 100).toFixed(1)}% blocked-or-would-block under Phase 2b`;
      wiki.log(
        "evidence",
        "log.md",
        `Last 7 days: ${week.unsupportedWrites} unsupported `
          + `+ ${week.rejectedWrites} rejected `
          + `/ ${week.totalWrites} wiki_write(s) `
          + `(${week.unsupportedTransitions} new unsupported pages)`
          + `${ratioStr}.`,
      );
    }
  } catch { /* never fails the rebuild */ }

  const evidence = opts.regenerateReport ? regenerateEvidenceReport(wiki) : null;
  const okf = opts.regenerateOkfReport ? regenerateOkfReport(wiki) : null;
  return { parts, evidence, okf };
}

/**
 * The full rebuild: what wiki_rebuild runs, and what a batch runs for its rebuild ops.
 * Graph pages come first, so the index and timeline built after them include them; then
 * the contradiction and source-drift indexes that search reads to downgrade its evidence,
 * the vector index, and the evidence bookkeeping. Both callers use this one function, so
 * a rebuild inside a batch leaves the wiki as a standalone rebuild does.
 */
async function fullRebuild(
  wiki: Wiki,
  opts: { regenerateReport: boolean; regenerateOkfReport: boolean },
): Promise<{ message: string; bookkeeping: ReturnType<typeof runPostRebuildEvidence> }> {
  const graphs = rebuildDeferredGraphs(wiki);
  const pageCache = wiki.buildPageCache();
  wiki.rebuildIndex(pageCache);
  // Yield to the event loop so the MCP transport can answer client pings between rebuilds.
  await new Promise((r) => setImmediate(r));
  wiki.rebuildTimeline(pageCache);
  if (wiki.config.lint.checkContradictions) wiki.refreshContradictionIndex(pageCache);
  wiki.refreshSourceDriftIndex(pageCache);
  if (wiki.config.lint.checkSources) await wiki.prepareSourceTexts(pageCache.values(), { prune: true });
  wiki.refreshSourceCheckIndex(pageCache);
  const vectorStats = wiki.config.search.hybrid ? await wiki.rebuildVectorIndex().catch(() => undefined) : undefined;

  const parts: string[] = ["Index and timeline rebuilt"];
  if (graphs.length > 0) {
    parts.push(`Knowledge graph: ${graphs.map((g) => `${g.id.toUpperCase()} ${g.nodes} nodes, ${g.edges} edges`).join("; ")}`);
  }
  if (vectorStats?.unavailable) {
    parts.push(`Vector index not rebuilt: ${vectorStats.unavailable}`);
  } else if (vectorStats) {
    parts.push(`Vector index: ${vectorStats.pagesProcessed} pages embedded${vectorStats.errors > 0 ? `, ${vectorStats.errors} errors` : ""}`);
  }
  const bookkeeping = runPostRebuildEvidence(wiki, opts);
  parts.push(...bookkeeping.parts);
  if (bookkeeping.evidence) {
    parts.push(bookkeeping.evidence.ok
      ? `Evidence report written to ${bookkeeping.evidence.writtenTo}`
      : `Evidence report regeneration failed: ${bookkeeping.evidence.error}`);
  }
  if (bookkeeping.okf) {
    parts.push(bookkeeping.okf.ok
      ? `OKF report written to ${bookkeeping.okf.writtenTo}`
      : `OKF report regeneration failed: ${bookkeeping.okf.error}`);
  }
  return { message: parts.join(". ") + ".", bookkeeping };
}

export async function handleTool(
  wiki: Wiki,
  name: string,
  args: Record<string, unknown>,
  opts?: HandleToolOpts,
): Promise<string | ContentBlock[]> {
  const plugins = await loadWorkspacePlugins(wiki);
  if (name.startsWith("code_") && plugins.size === 0) throw new Error(noPluginsEnabled(wiki.config));
  switch (name) {
    // ═══ RAW LAYER ═══

    case "raw_add": {
      const result = wiki.rawAdd(args.filename as string, {
        content: args.content as string | undefined,
        sourcePath: args.source_path as string | undefined,
        sourceUrl: args.source_url as string | undefined,
        description: args.description as string | undefined,
        tags: args.tags as string[] | undefined,
        autoVersion: args.auto_version as boolean | undefined,
        pattern: args.pattern as string | undefined,
      });
      // Directory import returns array — no inline image for batch imports
      if (Array.isArray(result)) {
        return JSON.stringify({ ok: true, imported: result.length, documents: result }, null, 2);
      }
      // A new version of a file that pages already cite: say which pages now rest on the
      // older one, so the caller does not have to go looking.
      const affected = pagesCitingEarlierVersion(wiki, result.path);
      // For single image files, include image content block so agent can describe it; `file`
      // says where it is, for a caller that gets no image block.
      const imgBlock = tryImageBlock(join(wiki.config.rawDir, result.path), result.mimeType ?? "");
      const text = JSON.stringify({
        ok: true,
        document: result,
        ...(imgBlock ? { file: rawFilePath(wiki, result.path) } : {}),
        ...(affected.length > 0
          ? {
              affected_pages: affected,
              next: `${affected.length} page(s) cite an earlier version of this file. Check them against raw/${result.path} and rewrite; wiki_admin action:worklist lists everything that is due.`,
            }
          : {}),
      }, null, 2);
      return imgBlock ? [{ type: "text", text }, imgBlock] : text;
    }

    case "raw_list": {
      const docs = wiki.rawList();
      return JSON.stringify({ documents: docs, count: docs.length }, null, 2);
    }

    case "raw_coverage": {
      const sortArg = args.sort;
      if (sortArg !== undefined && sortArg !== "newest" && sortArg !== "oldest" && sortArg !== "largest") {
        throw new Error(`Invalid sort: ${String(sortArg)}. Must be 'newest', 'oldest', or 'largest'.`);
      }
      const report = wiki.rawCoverage({
        limit: args.limit as number | undefined,
        sort: sortArg as "newest" | "oldest" | "largest" | undefined,
        tag: args.tag as string | undefined,
      });
      // Coverage is computed by SHA-256 comparison between raw/ and wiki/
      // frontmatter `sources:` — round-trippable, no inference.
      const evidence = strongDeterministic(
        `Coverage ${report.coveredRaw}/${report.totalRaw} `
          + `(${(report.coverageRatio * 100).toFixed(1)}%) computed via SHA-256 over raw/.`,
      );
      return JSON.stringify({ ...report, evidence }, null, 2);
    }

    case "raw_versions": {
      const result = wiki.rawVersions(args.filename as string);
      return JSON.stringify({ versions: result.versions, latest: result.latest, count: result.versions.length }, null, 2);
    }

    case "raw_read": {
      const filename = args.filename as string;
      const result = await wiki.rawRead(filename, {
        pages: args.pages as string | undefined,
        sheet: args.sheet as string | undefined,
        offset: args.offset as number | undefined,
        limit: args.limit as number | undefined,
      });
      if (!result) throw new Error(`raw/${String(args.filename).replace(/^raw\//, "")} does not exist. Give the name relative to raw/, as raw_ingest returned it or a page's sources name it.`);
      // Round-trippable file read: strong + deterministic across every shape
      // (text, paginated text, binary metadata, image with content block).
      const evidence = strongDeterministic(
        `Read raw/${filename} (${result.binary ? "binary" : "text"}).`,
        [{ raw: filename }],
      );
      if (result.binary) {
        if (result.imageData) {
          // Return text first (consistent with raw_add/raw_fetch), then image block
          return [
            // `file`: where the image is, for a caller that gets no image block (the CLI)
            // and opens the file with a reader of its own.
            { type: "text", text: JSON.stringify({ meta: result.meta, binary: true, file: rawFilePath(wiki, result.meta?.path ?? filename), evidence }, null, 2) },
            { type: "image", data: result.imageData.data, mimeType: result.imageData.mimeType },
          ];
        }
        return JSON.stringify({
          meta: result.meta,
          binary: true,
          file: rawFilePath(wiki, result.meta?.path ?? filename),
          note: result.note ?? `Binary file (${result.meta?.mimeType ?? "unknown type"}, ${result.meta?.size != null ? result.meta.size + " bytes" : "unknown size"}). Content cannot be read as text. Use the file path directly if you need to process it.`,
          evidence,
        }, null, 2);
      }
      const content = result.content!;
      // Paginated responses (sheet/offset/pages specified) skip the 10K truncation
      const isPaginated = result.paginationMeta !== undefined;
      const finalContent = isPaginated
        ? content
        : content.length > 10000
          ? content.slice(0, 10000) + "\n\n... (truncated, " + content.length + " chars total)"
          : content;
      return JSON.stringify({
        meta: result.meta,
        binary: false,
        content: finalContent,
        ...(result.paginationMeta ? { pagination: result.paginationMeta } : {}),
        evidence,
      }, null, 2);
    }

    // raw_verify removed — use wiki_lint instead (includes SHA-256 checks)

    case "raw_fetch": {
      const doc = await wiki.rawFetch(args.url as string, {
        filename: args.filename as string | undefined,
        description: args.description as string | undefined,
        tags: args.tags as string[] | undefined,
      });
      // For image files, include image content block so agent can describe it; `file` says
      // where it is, for a caller that gets no image block.
      const imgBlock = tryImageBlock(join(wiki.config.rawDir, doc.path), doc.mimeType ?? "");
      const text = JSON.stringify({ ok: true, document: doc, ...(imgBlock ? { file: rawFilePath(wiki, doc.path) } : {}) }, null, 2);
      return imgBlock ? [{ type: "text", text }, imgBlock] : text;
    }

    // ═══ ATLASSIAN ═══

    case "raw_import_confluence": {
      const result = await wiki.confluenceImport(args.url as string, {
        recursive: args.recursive as boolean | undefined,
        depth: args.depth as number | undefined,
        authEnv: args.auth_env as string | undefined,
      });
      return JSON.stringify({
        ok: true,
        pages: result.pages,
        files: result.files,
        tree: result.tree,
        ...newVersionsReport(wiki, result.newVersions),
      }, null, 2);
    }

    case "raw_refresh": {
      const paths = Array.isArray(args.paths) ? (args.paths as unknown[]).filter((p): p is string => typeof p === "string") : undefined;
      const result = await wiki.rawRefresh(paths);
      const affected = pagesCitingEarlierVersions(wiki, result.updated.map((u) => u.path));
      const out: Record<string, unknown> = {
        ok: true,
        checked: result.checked.length,
        updated: result.updated.map((u) => ({ path: `raw/${u.path}`, supersedes: `raw/${u.previous}` })),
        unchanged: result.unchanged.length,
      };
      if (result.failed.length > 0) out.failed = result.failed.map((f) => ({ path: `raw/${f.path}`, error: f.error }));
      if (affected.length > 0) out.affected_pages = affected;
      out.next = result.checked.length === 0 && result.failed.length === 0
        ? "No raw file was fetched from a URL, Confluence or Jira: there is nothing to fetch again."
        : affected.length > 0
          ? `${affected.length} page(s) were written from a version that changed upstream. Check them against the new version and rewrite; wiki_admin action:worklist lists everything that is due.`
          : result.updated.length > 0
            ? "No page cites the files that changed."
            : result.failed.length > 0
              ? "Nothing that could be fetched changed. See failed for the rest."
              : "Nothing changed upstream.";
      return JSON.stringify(out, null, 2);
    }

    case "raw_import_jira": {
      const result = await wiki.jiraImport(args.url as string, {
        includeComments: args.include_comments as boolean | undefined,
        includeAttachments: args.include_attachments as boolean | undefined,
        includeLinks: args.include_links as boolean | undefined,
        linkDepth: args.link_depth as number | undefined,
        authEnv: args.auth_env as string | undefined,
      });
      return JSON.stringify({
        ok: true,
        issueKey: result.issueKey,
        summary: result.summary,
        files: result.files,
        linkedIssues: result.linkedIssues,
        importedCount: result.importedCount,
        ...newVersionsReport(wiki, result.newVersions),
      }, null, 2);
    }

    // ═══ WIKI LAYER ═══

    case "wiki_read": {
      // ── Multi-page read ──────────────────────────────────────
      const multiPaths = args.pages as string[] | undefined;
      if (multiPaths && multiPaths.length > 0) {
        const readOnePage = (pagePath: string) => {
          const p = wiki.read(pagePath);
          if (!p) return { page: pagePath, not_found: true };
          const fullPath = join(wiki.config.wikiDir, p.path);
          let raw: string;
          try { raw = readFileSync(fullPath, "utf-8"); } catch { return { page: pagePath, not_found: true }; }
          const lines = raw.split("\n");
          const total = lines.length;
          const DEFAULT_LIMIT = 200;
          const MAX_LIMIT = 500;
          const offset2 = Math.max(0, Math.floor((args.offset as number) ?? 0));
          const limit2 = Math.min(MAX_LIMIT, Math.max(1, Math.floor((args.limit as number) ?? DEFAULT_LIMIT)));
          const slice = lines.slice(offset2, offset2 + limit2);
          const truncated = offset2 + limit2 < total;
          if (!truncated && offset2 === 0) return { page: pagePath, content: raw };
          const toc = buildToc(splitSections(raw));
          return { page: pagePath, content: slice.join("\n"), offset: offset2, lines_returned: slice.length, total_lines: total, truncated, next_offset: truncated ? offset2 + limit2 : null, toc: toc || null };
        };
        const pages2 = multiPaths.map(readOnePage);
        return JSON.stringify({ pages: pages2, count: pages2.length }, null, 2);
      }

      // ── Single-page read (original behaviour) ───────────────
      if (!args.page) throw new Error("wiki_read requires 'page' or 'pages'");
      const page = wiki.read(args.page as string);
      if (!page) throw new Error(pageNotFound(String(args.page)));
      const fullPath = join(wiki.config.wikiDir, page.path);
      let raw: string;
      try {
        raw = readFileSync(fullPath, "utf-8");
      } catch {
        throw new Error(pageNotFound(String(args.page)));
      }

      // ── Section-based read ──────────────────────────────────
      if (args.section) {
        const sections = splitSections(raw);
        const target = findSectionByHeading(sections, args.section as string);
        if (!target) {
          const toc = buildToc(sections);
          throw new Error(
            `Section "${args.section}" not found in ${args.page}.\nAvailable sections:\n${toc}`
          );
        }
        // Include sub-sections (higher heading level) that follow immediately
        const targetIdx = sections.indexOf(target);
        const parts = [target.content];
        for (let i = targetIdx + 1; i < sections.length; i++) {
          const s = sections[i]!;
          if (s.level <= target.level && s.heading !== "") break;
          parts.push(s.content);
        }
        const content = parts.join("\n");
        return JSON.stringify({
          section: target.heading,
          content,
          total_lines: content.split("\n").length,
        }, null, 2);
      }

      // ── Line-based read (fallback / small pages) ────────────
      const lines = raw.split("\n");
      const total = lines.length;
      const DEFAULT_LIMIT = 200;
      const MAX_LIMIT = 500;
      const offset = Math.max(0, Math.floor((args.offset as number) ?? 0));
      const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor((args.limit as number) ?? DEFAULT_LIMIT)));
      const slice = lines.slice(offset, offset + limit);
      const truncated = offset + limit < total;
      if (!truncated && offset === 0) {
        // Small page — return as plain text for backwards compatibility
        return raw;
      }
      // Large page — include TOC so agent can navigate by section
      const toc = buildToc(splitSections(raw));
      return JSON.stringify({
        content: slice.join("\n"),
        offset,
        lines_returned: slice.length,
        total_lines: total,
        truncated,
        next_offset: truncated ? offset + limit : null,
        toc: toc || null,
      }, null, 2);
    }

    case "wiki_write": {
      // Auto-classify if type/tags are missing
      const enrichedContent = wiki.autoClassifyContent(args.content as string);
      // Auto-link: inject [[slug|text]] for mentioned page titles in body
      const { content: linkedContent, linksAdded } = wiki.config.autoLink.enabled
        ? wiki.autoLink(enrichedContent, args.page as string)
        : { content: enrichedContent, linksAdded: 0 };
      // Auto-route to matching topic subdirectory
      const resolvedPage = wiki.resolvePagePath(args.page as string, linkedContent);
      const checkConflicts = wiki.config.lint.checkContradictions;
      // A page whose frontmatter cannot be read is not a decision page; the write replaces it.
      let wasDecision = false;
      if (checkConflicts) {
        try { wasDecision = isDecisionPage(wiki.read(resolvedPage)); } catch { /* unreadable: overwritten below */ }
      }
      const writtenContent = wiki.write(
        resolvedPage,
        linkedContent,
        args.source as string | undefined,
        typeof args.actor === "string" && args.actor.trim() !== "" ? { actor: args.actor.trim() } : undefined,
      );
      // One read of the wiki serves the index rebuild and the conflict check; a batch keeps
      // one page map for all its writes.
      const pageCache = checkConflicts ? pagesAfterChange(wiki, resolvedPage, opts?.batchPages) : undefined;
      // Auto-rebuild indexes (skipped when called from batch — batch rebuilds once at end)
      if (!opts?.skipRebuild) wiki.rebuildIndex(pageCache);
      // What the page now contradicts; the contradiction index follows, so search sees it.
      const conflicts = pageCache ? wiki.contradictionsAfterChange(resolvedPage, { pages: pageCache, wasDecision }) : [];
      // Update vector embedding if hybrid search is enabled
      if (wiki.config.search.hybrid) {
        await wiki.updatePageVector(resolvedPage).catch(() => { /* non-fatal */ });
      }
      const classification = wiki.classify(linkedContent);
      const writeResult: Record<string, unknown> = {
        ok: true,
        page: resolvedPage,
        routed: resolvedPage !== args.page,
        autoClassified: { type: classification.type, tags: classification.tags, confidence: classification.confidence },
        autoLinked: linksAdded,
      };
      if (conflicts.length > 0) Object.assign(writeResult, possibleConflicts(resolvedPage, conflicts));
      // What the page now says against its own sources; the source-check index follows, so
      // search sees it.
      if (wiki.config.lint.checkSources) {
        try {
          const written = wiki.read(resolvedPage);
          if (written) {
            await wiki.prepareSourceTexts([written]);
            const checked = wiki.checkPageSources(resolvedPage, written);
            wiki.recordSourceCheck(resolvedPage, checked);
            if (checked) addSourceFindings(writeResult, checked);
          }
        } catch { /* the check never fails a write */ }
      }
      if (args.return_content) {
        // Return the content actually written to disk (includes injected timestamps)
        writeResult.content = writtenContent;
      }
      return JSON.stringify(writeResult);
    }

    case "wiki_delete": {
      // A page whose frontmatter cannot be read is not a decision page; it is deleted all the same.
      let wasDecision = false;
      if (!isSystemPage(args.page as string)) {
        try { wasDecision = isDecisionPage(wiki.read(args.page as string)); } catch { /* unreadable */ }
      }
      const existed = wiki.delete(args.page as string);
      if (existed && !opts?.skipRebuild) wiki.rebuildIndex();
      // A deleted page no longer disputes anything; search must stop citing it.
      if (existed && wiki.config.lint.checkContradictions) {
        const pages = opts?.batchPages?.current ? pagesAfterChange(wiki, args.page as string, opts.batchPages) : undefined;
        wiki.contradictionsAfterChange(args.page as string, { pages, wasDecision });
      }
      if (existed) {
        try { wiki.recordSourceCheck(args.page as string, null); } catch { /* unreadable index: rebuilt by lint */ }
      }
      // Remove vector embedding if hybrid search is enabled
      if (existed && wiki.config.search.hybrid) {
        wiki.removePageVector(args.page as string);
      }
      return JSON.stringify({ ok: existed, page: args.page });
    }

    case "wiki_list": {
      const pages = wiki.list(
        args.type as string | undefined,
        args.tag as string | undefined
      );
      return JSON.stringify({ pages, count: pages.length }, null, 2);
    }

    case "wiki_graph": {
      const pages: WikiPage[] = [];
      for (const pagePath of wiki.listAllPages()) {
        const page = wiki.read(pagePath);
        if (page) pages.push(page);
      }
      const graph = computeWikiGraph(pages, isSystemPage);
      return JSON.stringify(runWikiGraphQuery(graph, args), null, 2);
    }

    case "wiki_search": {
      const searchQuery = args.query as string;
      const searchLimit = (args.limit as number) ?? 10;
      const filterType = args.type as string | undefined;
      const filterTags = args.tags as string[] | undefined;
      // Fetch extra candidates so post-filter doesn't starve results
      // ... and so that ranking by currency can bring up a current page that relevance
      // alone put just below the cut (see CURRENCY_HEADROOM).
      const fetchLimit = ((filterType || filterTags?.length) ? searchLimit * 3 : searchLimit) + CURRENCY_HEADROOM;
      const rawResults = wiki.config.search.hybrid
        ? await wiki.searchHybrid(searchQuery, fetchLimit)
        : wiki.search(searchQuery, fetchLimit);
      // Apply type / tags filters (post-ranking — BM25 scores are unaffected)
      const candidates = (filterType || filterTags?.length)
        ? rawResults.filter(r => {
            const p = wiki.read(r.path);
            if (!p) return false;
            if (filterType && p.type !== filterType) return false;
            if (filterTags?.length && !filterTags.some(t => p.tags.includes(t))) return false;
            return true;
          })
        : rawResults;
      const results = rankSearchResults(wiki, candidates).slice(0, searchLimit);
      const envelope = withIndexDowngrades(wiki, results, buildSearchEnvelope(results, searchQuery, (e) =>
        appendSearchEvent(wiki.config.workspace, e),
      ), readMinTrust(args.min_trust));

      // Knowledge gap: guide the agent when the search finds nothing
      if (results.length === 0) {
        return JSON.stringify({
          results: [],
          count: 0,
          knowledge_gap: buildKnowledgeGap(searchQuery, wiki, filterType),
          evidence: envelope,
        }, null, 2);
      }
      // Combined search+read mode (read_top_n) — supersedes include_content when both are set
      if (args.read_top_n != null) {
        const readTopN = Math.min(Math.max(1, Math.floor(args.read_top_n as number)), 10);
        const sectionFilter = args.section as string | undefined;
        const perPageLimit = Math.min(500, Math.max(1, Math.floor((args.per_page_limit as number) ?? 200)));
        const includeToc = (args.include_toc as boolean) ?? false;

        // Deduplicate — preserve score order, first occurrence wins
        const seen = new Set<string>();
        const uniquePaths: string[] = [];
        for (const r of results) {
          if (!seen.has(r.path)) {
            seen.add(r.path);
            uniquePaths.push(r.path);
          }
        }

        const toRead = uniquePaths.slice(0, readTopN);
        const nextReads = uniquePaths.slice(readTopN);
        const pages = readPagesContent(wiki, toRead, sectionFilter, perPageLimit, includeToc);

        // Downgrade envelope based on the top read page's metadata.
        const topPage = toRead.length > 0 ? wiki.read(toRead[0]!) : null;
        const readEnvelope = topPage
          ? downgradeForReadPage(envelope, {
              sources: topPage.sources,
              synthesis: topPage.frontmatter.synthesis === true,
              legacyUnsupported: topPage.frontmatter.legacyUnsupported === true,
              lastEditISO: topPage.updated,
            })
          : envelope;

        return JSON.stringify({
          results,
          count: results.length,
          pages,
          pagesRead: pages.length,
          nextReads,
          evidence: readEnvelope,
        }, null, 2);
      }

      if (!args.include_content) {
        return JSON.stringify({ results, count: results.length, evidence: envelope }, null, 2);
      }
      // Inline page content — eliminates follow-up wiki_read calls
      const inlineBudget = args.inline_budget != null ? (args.inline_budget as number) : Infinity;
      let budgetRemaining = inlineBudget;
      const enriched = results.map((r) => {
        try {
          const fullPath = join(wiki.config.wikiDir, r.path);
          const raw = readFileSync(fullPath, "utf-8");
          if (r.section) {
            // Return the matched section only, capped at 200 lines
            const sections = splitSections(raw);
            const target = findSectionByHeading(sections, r.section);
            if (target) {
              const targetIdx = sections.indexOf(target);
              let hasSubsections = false;
              const parts = [target.content];
              for (let i = targetIdx + 1; i < sections.length; i++) {
                const s = sections[i]!;
                if (s.level <= target.level && s.heading !== "") break;
                if (s.heading !== "") hasSubsections = true;
                parts.push(s.content);
              }
              const sectionText = parts.join("\n");
              const sectionLines = sectionText.split("\n");
              const sectionTruncated = sectionLines.length > 200;
              const content = sectionTruncated ? sectionLines.slice(0, 200).join("\n") : sectionText;
              if (content.length > budgetRemaining) {
                return { ...r, budget_exceeded: true };
              }
              budgetRemaining -= content.length;
              return {
                ...r,
                content,
                ...(sectionTruncated ? { truncated: true, total_lines: sectionLines.length } : {}),
                ...(sectionTruncated && hasSubsections ? { has_subsections: true } : {}),
              };
            }
          }
          // No section match — return first 200 lines
          const lines = raw.split("\n");
          const truncated = lines.length > 200;
          const content = truncated ? lines.slice(0, 200).join("\n") : raw;
          if (content.length > budgetRemaining) {
            return { ...r, budget_exceeded: true };
          }
          budgetRemaining -= content.length;
          return {
            ...r,
            content,
            ...(truncated ? { truncated: true, total_lines: lines.length } : {}),
          };
        } catch {
          return { ...r, content: null };
        }
      });
      return JSON.stringify({ results: enriched, count: enriched.length, evidence: envelope }, null, 2);
    }

    case "wiki_search_read": {
      const query = args.query as string;
      const limit = (args.limit as number) ?? 10;
      const readTopN = Math.min(Math.max(1, Math.floor((args.readTopN as number) ?? 3)), 10);
      const sectionFilter = args.section as string | undefined;
      const perPageLimit = Math.min(500, Math.max(1, Math.floor((args.perPageLimit as number) ?? 200)));
      const includeToc = (args.includeToc as boolean) ?? false;

      // Step 1: Search
      const candidates = wiki.config.search.hybrid
        ? await wiki.searchHybrid(query, limit + CURRENCY_HEADROOM)
        : wiki.search(query, limit + CURRENCY_HEADROOM);
      const results = rankSearchResults(wiki, candidates).slice(0, limit);

      const envelope = withIndexDowngrades(wiki, results, buildSearchEnvelope(results, query, (e) =>
        appendSearchEvent(wiki.config.workspace, e),
      ), readMinTrust(args.min_trust));

      // Knowledge gap: guide the agent when the search finds nothing
      if (results.length === 0) {
        return JSON.stringify({
          results: [],
          pages: [],
          nextReads: [],
          count: 0,
          pagesRead: 0,
          knowledge_gap: buildKnowledgeGap(query, wiki),
          evidence: envelope,
        }, null, 2);
      }

      // Deduplicate — preserve score order, first occurrence wins
      const seen = new Set<string>();
      const uniquePaths: string[] = [];
      for (const r of results) {
        if (!seen.has(r.path)) {
          seen.add(r.path);
          uniquePaths.push(r.path);
        }
      }

      const toRead = uniquePaths.slice(0, readTopN);
      const nextReads = uniquePaths.slice(readTopN);
      const pages = readPagesContent(wiki, toRead, sectionFilter, perPageLimit, includeToc);

      // Downgrade envelope based on the top read page's metadata.
      const topPage = toRead.length > 0 ? wiki.read(toRead[0]!) : null;
      const readEnvelope = topPage
        ? downgradeForReadPage(envelope, {
            sources: topPage.sources,
            synthesis: topPage.frontmatter.synthesis === true,
            legacyUnsupported: topPage.frontmatter.legacyUnsupported === true,
            lastEditISO: topPage.updated,
          })
        : envelope;

      return JSON.stringify({
        results,
        count: results.length,
        pages,
        pagesRead: pages.length,
        nextReads,
        evidence: readEnvelope,
      }, null, 2);
    }

    case "wiki_lint": {
      const applyFixes = (args.apply_fixes as boolean) ?? false;
      // The source check reads documents from the text kept for them; keep what is missing.
      if (wiki.config.lint.checkSources) await wiki.prepareSourceTexts(wiki.buildPageCache().values());
      const report = wiki.lint(applyFixes);
      // Roll evidence telemetry logs to their rotation policy (10 MB / 30 days).
      // Best-effort — never fails the lint call.
      try {
        rotateEventLog(wiki.config.workspace);
      } catch { /* ignore */ }
      try {
        rotateSearchLog(wiki.config.workspace);
      } catch { /* ignore */ }
      // Contradictions come twice (the list and one issue each) and can run to thousands:
      // list the first few and say where the rest are.
      const total = report.contradictions.length;
      if (total > MAX_LINT_CONTRADICTIONS_LISTED) {
        let kept = 0;
        const issues = report.issues.filter((i) =>
          i.category !== "contradiction" || i.otherPage === undefined || kept++ < MAX_LINT_CONTRADICTIONS_LISTED);
        return JSON.stringify({
          ...report,
          issues,
          contradictions: report.contradictions.slice(0, MAX_LINT_CONTRADICTIONS_LISTED),
          contradictionsTotal: total,
          contradictionsOmitted: total - MAX_LINT_CONTRADICTIONS_LISTED,
          contradictionsHint: `Showing ${MAX_LINT_CONTRADICTIONS_LISTED} of ${total} contradictions. ` +
            `wiki_admin action:"worklist" kind:"reconcile" lists them by priority, with a limit you choose.`,
        }, null, 2);
      }
      return JSON.stringify(report, null, 2);
    }

    case "wiki_worklist": {
      const kind = args.kind as string | undefined;
      if (kind !== undefined && !(WORKLIST_KINDS as readonly string[]).includes(kind)) {
        throw new Error(`wiki_admin worklist: unknown kind "${kind}". Expected: ${WORKLIST_KINDS.join(" | ")}`);
      }
      const list = buildWorklist(wiki, { limit: args.limit as number | undefined, kind: kind as WorklistKind | undefined });
      const s = list.summary;
      const evidence = strongDeterministic(
        `Worklist from the current state of wiki/ and raw/: ${s.rewrite} to rewrite, ${s.reconcile} to reconcile, ${s.review} to review, ${s.parse ? `${s.parse} to parse, ` : ""}${s.ingest} to ingest.`,
      );
      return JSON.stringify({ ...list, evidence }, null, 2);
    }

    case "wiki_status": {
      const st = buildStatus(wiki);
      const evidence = strongDeterministic(
        `${st.pages.total} page(s), ${pagesWithoutSources(st.pages)} without sources; ${st.raw.total} raw file(s), ${st.raw.uncited} not cited; ` +
          `${st.due.total} item(s) due; lint ${st.lastLint ? `last ran ${st.lastLint.at}` : "has not run"}.`,
      );
      return JSON.stringify({ ...st, evidence }, null, 2);
    }

    case "wiki_verify": {
      const page = args.page;
      const by = args.by;
      if (typeof page !== "string" || page.trim() === "") throw new Error('wiki_admin verify: "page" is required');
      if (typeof by !== "string" || by.trim() === "") throw new Error('wiki_admin verify: "by" is required, e.g. human:ana');
      const result = wiki.verify(page.trim(), by.trim());
      return JSON.stringify({ ok: true, page: result.page, verified: result.event, trust_tier: result.trust.tier }, null, 2);
    }

    case "wiki_export": {
      const format = (args.format as string | undefined) ?? "okf";
      if (format !== "okf") throw new Error(`wiki_admin export: unknown format "${format}". Expected: okf`);
      const out = args.out;
      if (typeof out !== "string" || out.trim() === "") throw new Error('wiki_admin export: "out" is required');
      const report = exportOkfBundle(wiki, out, { overwrite: args.overwrite === true });
      if (report.ok) {
        wiki.log("export", "—", `Exported OKF bundle "${report.bundle.title}": ${report.bundle.concepts} concepts, ${report.written.length} files`);
      }
      return JSON.stringify(report, null, 2);
    }

    case "wiki_import": {
      const format = (args.format as string | undefined) ?? "okf";
      if (format !== "okf") throw new Error(`wiki_admin import: unknown format "${format}". Expected: okf`);
      const source = args.path;
      if (typeof source !== "string" || source.trim() === "") throw new Error('wiki_admin import: "path" is required');
      const importOpts = { overwrite: args.overwrite === true, generatedPaths: pluginGeneratedWikiPaths(wiki) };
      let report = importOkfBundle(wiki, source, { ...importOpts, dryRun: true });
      if (report.ok && args.dry_run !== true) {
        // The one-shot legacy migration tags every page it finds without sources. Let it
        // settle the pages that are here now, so the rebuild after the import does not
        // take the imported files for legacy pages and rewrite them.
        try {
          migrateExistingPagesForEvidence(wiki, workspacePlugins(wiki).list().map((p) => p.id));
        } catch { /* the rebuild below reports migration problems */ }
        report = importOkfBundle(wiki, source, importOpts);
      }
      if (report.ok && !report.dryRun) {
        wiki.log("import", "—", `Imported OKF bundle${report.bundle.title ? ` "${report.bundle.title}"` : ""}: ${report.bundle.concepts} concepts, ${report.imported.length} files`);
        if (!opts?.skipRebuild) await handleTool(wiki, "wiki_rebuild", {}, opts);
      }
      return JSON.stringify(report, null, 2);
    }

    case "wiki_reconcile": {
      const result = reconcilePages(wiki, args);
      if (result.written && !opts?.skipRebuild) wiki.rebuildIndex();
      return JSON.stringify(result.response, null, 2);
    }

    case "wiki_dispute": {
      const result = args.withdraw === true ? withdrawDispute(wiki, args) : recordDispute(wiki, args);
      if (!opts?.skipRebuild) wiki.rebuildIndex();
      return JSON.stringify(result, null, 2);
    }

    case "wiki_dispute_candidates": {
      return JSON.stringify(disputeCandidates(wiki, args), null, 2);
    }

    case "wiki_evidence_report": {
      const write = (args.write as boolean) ?? false;
      const result = runEvidenceReport(wiki, { write });
      return JSON.stringify({
        report: result.report,
        markdown: result.markdown,
        writtenTo: result.writtenTo,
      }, null, 2);
    }

    // wiki_log removed — use wiki_read("log.md") instead

    case "wiki_init": {
      const path = (args.path as string) ?? ".";
      const ws = args.workspace as string | undefined;
      Wiki.init(path, ws);
      return JSON.stringify({
        ok: true,
        configRoot: path,
        workspace: ws ?? path,
        message: ws
          ? `Knowledge base initialized. Config at ${path}, data at ${ws}`
          : `Knowledge base initialized at ${path} with wiki/, raw/, schemas/`,
      });
    }

    case "wiki_config": {
      const cfg = wiki.config;
      const schemas = wiki.schemas();
      const searchInfo: Record<string, unknown> = { ...cfg.search };
      if (cfg.search.hybrid) {
        searchInfo.vectorCount = wiki.getVectorCount();
        searchInfo.embeddings = await embeddingStatus();
      }
      return JSON.stringify({
        configRoot: cfg.configRoot,
        workspace: cfg.workspace,
        wikiDir: cfg.wikiDir,
        rawDir: cfg.rawDir,
        schemasDir: cfg.schemasDir,
        lint: cfg.lint,
        search: searchInfo,
        separateWorkspace: cfg.configRoot !== cfg.workspace,
        schemas: schemas.map(s => s.name),
      }, null, 2);
    }

    case "wiki_format_check": {
      return JSON.stringify(buildOkfPackageReport(wiki), null, 2);
    }

    // wiki_schemas removed — merged into wiki_config

    case "wiki_rebuild": {
      const { message, bookkeeping } = await fullRebuild(wiki, {
        regenerateReport: (args.evidence_report as boolean) ?? false,
        regenerateOkfReport: (args.okf_report as boolean) ?? false,
      });
      // On regen failure, a structured field next to ok:true, so callers can detect the
      // partial success without reading the message. A batch puts the same field on its
      // deferred rebuild entries.
      const response: Record<string, unknown> = { ok: true, message };
      if (bookkeeping.evidence && !bookkeeping.evidence.ok) {
        response.evidenceReport = { ok: false, error: bookkeeping.evidence.error };
      }
      if (bookkeeping.okf && !bookkeeping.okf.ok) {
        response.okfReport = { ok: false, error: bookkeeping.okf.error };
      }
      return JSON.stringify(response);
    }

    // wiki_classify removed — wiki_write auto-classifies
    // wiki_synthesize removed — agent can wiki_read multiple pages

    case "code_parse": {
      const filePath = args.path as string;
      const plugin = workspacePlugins(wiki).forFile(filePath);
      if (!plugin) throw new Error(noPluginFor(wiki.config, workspacePlugins(wiki), filePath));
      const rawResult = await wiki.rawRead(filePath);
      if (!rawResult || rawResult.content === null) {
        throw new Error(`raw/${filePath} does not exist or is not a text file. Add the source with raw_ingest first; the code tools read it from raw/.`);
      }

      // All dispatch goes through the plugin interface
      const ast = plugin.parse(rawResult.content, filePath);
      const normalized = plugin.normalize(ast);
      const summary = summarizeModel(normalized);
      const wikiPages = plugin.generateWikiPages(normalized, filePath, ast);

      // Persist parsed artifacts
      const stem = parsedArtifactStem(plugin, filePath);
      const lang = plugin.id;
      // Which content of the file this is the parsed form of, as the pages citing it seal it:
      // the worklist and code_query compare it with the file as it is now.
      const parsedFrom = { sourceSha256: wiki.sourceSeals([`raw/${filePath}`])[`raw/${filePath}`] };
      wiki.rawAddParsedArtifact(`parsed/${lang}/${stem}.ast.json`, JSON.stringify(ast, null, 2), parsedFrom);
      wiki.rawAddParsedArtifact(`parsed/${lang}/${stem}.normalized.json`, JSON.stringify(normalized, null, 2), parsedFrom);
      wiki.rawAddParsedArtifact(`parsed/${lang}/${stem}.summary.json`, JSON.stringify(summary, null, 2), parsedFrom);

      // Language-specific model (richer than normalized — e.g. COBOL PIC clauses)
      if (plugin.extractLanguageModel) {
        const langModel = plugin.extractLanguageModel(ast);
        wiki.rawAddParsedArtifact(`parsed/${lang}/${stem}.model.json`, JSON.stringify(langModel, null, 2), parsedFrom);
      }

      // Write wiki pages, unless a newer version of the file is parsed already: then the
      // pages are that version's, and this pass only refreshes the parsed form.
      const writtenPages: string[] = [];
      const newer = newerParsedVersion(wiki, plugin, filePath);
      if (!newer) {
        for (const page of wikiPages) {
          wiki.write(page.path, page.content, `raw/${filePath}`);
          writtenPages.push(page.path);
        }
      }

      // Rebuild aggregate pages (e.g. call graph) from all parsed models
      // Skipped when called from batch — batch rebuilds once at end.
      if (plugin.rebuildAggregatePages && !opts?.skipGraphRebuild) {
        const parsedDir = join(wiki.config.rawDir, "parsed", lang);
        const aggPages = plugin.rebuildAggregatePages(parsedDir);
        for (const page of aggPages) {
          wiki.write(page.path, page.content);
          writtenPages.push(page.path);
        }
      }

      // Optional variable trace
      const traceVar = args.trace_variable as string | undefined;
      let variableTrace;
      if (traceVar && plugin.traceVariable) {
        variableTrace = plugin.traceVariable(ast, traceVar);
      }

      const artifacts = [
        `raw/parsed/${lang}/${stem}.ast.json`,
        `raw/parsed/${lang}/${stem}.normalized.json`,
        `raw/parsed/${lang}/${stem}.summary.json`,
      ];
      if (plugin.extractLanguageModel) {
        artifacts.push(`raw/parsed/${lang}/${stem}.model.json`);
      }

      // Build knowledge graph from all parsed models
      // Skipped when called from batch — batch rebuilds once at end.
      let graphSummary: Record<string, unknown> | undefined;
      if (plugin.buildKnowledgeGraph && !opts?.skipGraphRebuild) {
        const parsedDir = join(wiki.config.rawDir, "parsed", lang);
        const graphResult = plugin.buildKnowledgeGraph(parsedDir, graphInputsFor(wiki, plugin));
        if (graphResult) {
          wiki.rawAddParsedArtifact(
            `parsed/${lang}/knowledge-graph.json`,
            JSON.stringify(graphResult.serialized, null, 2),
          );
          artifacts.push(`raw/parsed/${lang}/knowledge-graph.json`);
          for (const page of graphResult.wikiPages) {
            wiki.write(page.path, page.content);
            writtenPages.push(page.path);
          }
          const ser = graphResult.serialized as {
            nodes?: unknown[];
            edges?: unknown[];
            diagnostics?: unknown[];
          };
          graphSummary = {
            nodes: ser.nodes?.length ?? 0,
            edges: ser.edges?.length ?? 0,
            diagnostics: ser.diagnostics?.length ?? 0,
          };
        }
        // Graphs that read this one (JCL reads COBOL) are rebuilt with it.
        for (const page of rebuildGraphsReading(wiki, lang)) {
          if (!writtenPages.includes(page)) writtenPages.push(page);
        }
      }
      if (plugin.buildDerivedArtifacts && !opts?.skipGraphRebuild) {
        const parsedDir = join(wiki.config.rawDir, "parsed", lang);
        const derived = plugin.buildDerivedArtifacts(parsedDir, { config: wiki.config });
        if (derived) {
          artifacts.push(...applyDerivedArtifacts(wiki, lang, derived));
          for (const page of derived.wikiPages) {
            writtenPages.push(page.path);
          }
        }
      }

      // Parse is round-trippable — every artifact is derived from the source
      // file by the plugin's `parse` + `normalize`. Strong + deterministic
      // regardless of how many wiki pages or graph artifacts get rebuilt.
      const evidence = strongDeterministic(
        `Parsed ${filePath} via plugin "${plugin.id}": `
          + `${normalized.units.length} unit(s), ${normalized.procedures.length} procedure(s), `
          + `${normalized.symbols.length} symbol(s), ${normalized.relations.length} relation(s).`,
        [{ raw: filePath }],
      );
      const output: Record<string, unknown> = {
        summary,
        normalizedModel: {
          units: normalized.units.length,
          procedures: normalized.procedures.length,
          symbols: normalized.symbols.length,
          relations: normalized.relations.length,
        },
        artifacts,
        // A page the file's own pass wrote can be written again by the graph (a JCL job page): list it once.
        wikiPages: [...new Set(writtenPages)],
        evidence,
      };
      if (newer) {
        output.newerVersion = newer;
        output.note = `raw/${newer} is a newer version of raw/${filePath} and is parsed already: its pages describe the system, `
          + `so ${filePath}'s parsed form was refreshed and its own pages were not written. Graphs and lineage use ${newer}.`;
      }
      if (variableTrace) {
        output.variableTrace = variableTrace;
      }
      if (graphSummary) {
        output.knowledgeGraph = graphSummary;
      }
      return JSON.stringify(output, null, 2);
    }

    case "code_trace_variable": {
      const filePath = args.path as string;
      const varName = args.variable as string;
      if (!filePath) throw new Error("code_trace_variable requires 'path'");
      if (!varName) throw new Error("code_trace_variable requires 'variable'");
      const plugin = workspacePlugins(wiki).forFile(filePath);
      if (!plugin) throw new Error(noPluginFor(wiki.config, workspacePlugins(wiki), filePath));
      if (!plugin.traceVariable) {
        throw new Error(`Plugin "${plugin.id}" does not support variable tracing`);
      }
      const rawResult = await wiki.rawRead(filePath);
      if (!rawResult || rawResult.content === null) {
        throw new Error(`raw/${filePath} does not exist or is not a text file. Add the source with raw_ingest first; the code tools read it from raw/.`);
      }
      const ast = plugin.parse(rawResult.content, filePath);
      const refs = plugin.traceVariable(ast, varName);
      // Trace is intra-file structural lookup — strong when references found,
      // absent + abstain when nothing matches the requested name.
      const traceEnvelope = refs.length > 0
        ? strongDeterministic(
            `${refs.length} reference(s) to \`${varName}\` in ${filePath}.`,
            [{ raw: filePath }],
          )
        : absentDeterministic(
            `No references to \`${varName}\` found in ${filePath}.`,
            [{ raw: filePath }],
          );
      // Read off the file as it is; only a newer version can make it out of date.
      return JSON.stringify(
        current(
          { variable: varName, file: filePath, evidence: traceEnvelope, references: refs },
          fileFreshness(wiki, filePath, { live: true }),
        ),
        null,
        2,
      );
    }

    case "code_impact": {
      // No language: every parsed language's graph, merged (COBOL programs → JCL steps and jobs).
      const language = (args.language as string | undefined)?.trim().toLowerCase() || undefined;
      const requestedNode = args.node_id as string;
      if (!requestedNode) throw new Error("code_impact requires 'node_id'");
      const kind = normalizeImpactKind(args.kind as string | undefined);
      const maxDepth = Math.min(50, Math.max(1, Math.floor((args.max_depth as number | undefined) ?? 10)));
      const graph = await loadCompiledGraph(wiki, language);
      const sourceNode = resolveImpactNode(graph, requestedNode, kind);
      const response = buildImpactResponse(graph, sourceNode, maxDepth);
      // The plugins whose graphs were merged: a file of a plugin that builds no graph is not in it.
      const read = language
        ? graphPlugins(wiki, language)
        : workspacePlugins(wiki).list().filter((p) => p.buildKnowledgeGraph).map((p) => p.id);
      return JSON.stringify(current(response, graphFreshness(wiki, read, response)), null, 2);
    }

    case "code_procedure_flow": {
      const filePath = args.path as string;
      if (!filePath) throw new Error("code_procedure_flow requires 'path'");
      const procedure = args.procedure as string | undefined;
      const procedureKind = normalizeProcedureKind(args.procedure_kind as string | undefined);
      const maxDepth = Math.min(50, Math.max(1, Math.floor((args.max_depth as number | undefined) ?? 10)));
      const model = await loadParsedNormalizedModel(wiki, filePath);
      const response = buildProcedureFlowResponse(model, { path: filePath, procedure, procedureKind, maxDepth });
      // Flow is read directly off the normalized model (deterministic). Empty
      // procedures sets means the file genuinely has no PROCEDURE DIVISION
      // bodies — absent + abstain so callers don't act on a vacuous response.
      const summary = response.summary as { sections: number; paragraphs: number; performRelations: number };
      const hasContent = summary.sections + summary.paragraphs > 0;
      const evidence = hasContent
        ? strongDeterministic(
            `Procedure flow for ${filePath}: ${summary.sections} section(s), `
              + `${summary.paragraphs} paragraph(s), ${summary.performRelations} PERFORM relation(s).`,
            [{ raw: filePath }],
          )
        : absentDeterministic(
            `${filePath} has no sections or paragraphs in the parsed model.`,
            [{ raw: filePath }],
          );
      return JSON.stringify(
        current({ ...response, evidence: withParseErrors(evidence, model, filePath) }, fileFreshness(wiki, filePath)),
        null,
        2,
      );
    }

    case "code_field_lineage":
      return JSON.stringify(await runPluginQuery(wiki, "field_lineage", args), null, 2);

    case "code_dataflow_edges": {
      const filePath = args.path as string;
      if (!filePath) throw new Error("code_dataflow_edges requires 'path'");
      const fromField = (args.from as string | undefined)?.toUpperCase();
      const toField = (args.to as string | undefined)?.toUpperCase();
      const startField = (args.field as string | undefined)?.toUpperCase();
      const transitive = (args.transitive as boolean | undefined) ?? false;
      const direction = (args.direction as string | undefined) ?? "downstream";
      const maxDepth = Math.min(50, Math.max(1, Math.floor((args.max_depth as number | undefined) ?? 10)));
      const model = await loadParsedNormalizedModel(wiki, filePath);
      const allEdges = model.relations.filter((r) => r.type === "dataflow" || r.type === "call-param");

      const formatEdge = (r: (typeof allEdges)[0]) => ({
        from: r.from,
        to: r.to,
        via: r.metadata?.via,
        line: r.loc.line,
        procedure: r.metadata?.procedure,
        section: r.metadata?.section,
      });

      if (transitive && startField) {
        const visited = new Set<string>([startField]);
        let frontier = [startField];
        const levels: Array<{ depth: number; fields: string[]; edges: ReturnType<typeof formatEdge>[] }> = [];

        for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
          const levelEdges: typeof allEdges = [];
          const nextFields: string[] = [];

          for (const field of frontier) {
            if (direction === "downstream" || direction === "both") {
              for (const e of allEdges.filter((e) => e.from === field)) {
                if (!visited.has(e.to)) {
                  visited.add(e.to);
                  nextFields.push(e.to);
                  levelEdges.push(e);
                }
              }
            }
            if (direction === "upstream" || direction === "both") {
              for (const e of allEdges.filter((e) => e.to === field)) {
                if (!visited.has(e.from)) {
                  visited.add(e.from);
                  nextFields.push(e.from);
                  levelEdges.push(e);
                }
              }
            }
          }

          if (levelEdges.length > 0) {
            levels.push({ depth, fields: nextFields, edges: levelEdges.map(formatEdge) });
          }
          frontier = nextFields;
        }

        const allVisited = [...visited].filter((f) => f !== startField);
        const totalEdges = levels.reduce((s, l) => s + l.edges.length, 0);
        // Edges come directly from the parsed model's relations[] —
        // deterministic. Empty result means the field has no `dataflow` /
        // `call-param` neighbors in the requested direction → absent + abstain.
        const evidence = totalEdges > 0
          ? strongDeterministic(
              `Transitive ${direction} dataflow from \`${startField}\` in ${filePath}: `
                + `${allVisited.length} reachable field(s), ${totalEdges} edge(s).`,
              [{ raw: filePath }],
            )
          : absentDeterministic(
              `No ${direction} dataflow edges from \`${startField}\` in ${filePath}.`,
              [{ raw: filePath }],
            );
        return JSON.stringify(current({
          file: filePath,
          field: startField,
          direction,
          transitive: true,
          total_fields: allVisited.length,
          total_edges: totalEdges,
          levels,
          evidence: withParseErrors(evidence, model, filePath),
        }, fileFreshness(wiki, filePath)), null, 2);
      }

      let edges = allEdges;
      if (fromField) edges = edges.filter((r) => r.from === fromField);
      if (toField) edges = edges.filter((r) => r.to === toField);
      const filterDesc = [fromField && `from=\`${fromField}\``, toField && `to=\`${toField}\``]
        .filter(Boolean)
        .join(", ") || "no field filter";
      const evidence = edges.length > 0
        ? strongDeterministic(
            `${edges.length} dataflow edge(s) in ${filePath} (${filterDesc}).`,
            [{ raw: filePath }],
          )
        : absentDeterministic(
            `No dataflow edges match ${filterDesc} in ${filePath}.`,
            [{ raw: filePath }],
          );
      return JSON.stringify(current({
        file: filePath,
        total: edges.length,
        edges: edges.map(formatEdge),
        evidence: withParseErrors(evidence, model, filePath),
      }, fileFreshness(wiki, filePath)), null, 2);
    }

    // ═══ KNOWLEDGE INGESTION ═══

    case "knowledge_ingest_batch": {
      const sourcePath = resolve(args.source_path as string);
      const pattern = args.pattern as string | undefined;
      const maxFiles = Math.min(Math.max(1, Math.floor((args.maxFiles as number) ?? 100)), 1000);
      const topic = sanitizeTopic((args.topic as string) ?? "general");
      const packLinesLimit = Math.max(50, Math.floor((args.packLines as number) ?? 500));
      const chunkLinesLimit = Math.min(Math.max(10, Math.floor((args.chunkLines as number) ?? 100)), packLinesLimit);
      const continueOnError = (args.continueOnError as boolean) ?? true;

      // Step 0: Validate source_path against allowed source directories
      const allowed = wiki.config.allowedSourceDirs.some(
        dir => sourcePath.startsWith(resolve(dir) + "/") || sourcePath === resolve(dir)
      );
      if (!allowed) {
        throw new Error(
          `source_path "${args.source_path}" is outside the folders files may be copied from ` +
          `(${wiki.config.allowedSourceDirs.join(", ")}). Copy the files into one of them, ` +
          `or add their folder to security.allowed_source_dirs in .agent-wiki.yaml.`
        );
      }

      // Step 1: Scan
      let filePaths: string[];
      const srcStat = statSync(sourcePath);
      if (srcStat.isDirectory()) {
        filePaths = walkSourceDir(sourcePath);
        if (pattern) {
          filePaths = filePaths.filter(f => matchSimpleGlob(f, pattern));
        }
      } else {
        filePaths = [basename(sourcePath)];
      }
      filePaths = filePaths.slice(0, maxFiles);

      const matched = filePaths.length;
      let imported = 0, skipped = 0, extracted = 0, totalChunks = 0;
      const errors: Array<{ file: string; stage: string; error: string }> = [];

      // Extractable document formats
      const EXTRACTABLE = new Set([".pdf", ".docx", ".xlsx", ".pptx", ".html", ".htm"]);
      const TEXT_LIKE = (mime: string) =>
        mime.startsWith("text/") || mime === "application/json" || mime === "application/xml"
        || mime === "application/sql" || mime === "application/x-yaml";

      // Clean stale packs from previous runs of this topic (safePath prevents escape)
      const packsDir = safePath(wiki.config.rawDir, join("digest-packs", topic));
      if (existsSync(packsDir)) {
        for (const f of readdirSync(packsDir)) {
          if (f.startsWith("pack-") && f.endsWith(".md")) {
            const p = join(packsDir, f);
            rmSync(p, { force: true });
            const meta = p + ".meta.yaml";
            if (existsSync(meta)) rmSync(meta, { force: true });
          }
        }
      }

      // Streaming packer — flushes packs as chunks arrive, bounded memory
      const packs: Array<{ path: string; chunks: number; sources: string[] }> = [];
      let packNum = 1;
      let currentPackLines = 0;
      let currentPackChunks: ExtractionSegment[] = [];

      const flushPack = () => {
        if (currentPackChunks.length === 0) return;
        const packSources = [...new Set(currentPackChunks.map(c => `raw/${c.source.file}`))];

        let md = "---\n";
        md += `title: "Digest Pack ${String(packNum).padStart(3, "0")}"\n`;
        md += `topic: "${topic}"\n`;
        md += `sources: ${JSON.stringify(packSources)}\n`;
        md += `totalChunks: ${currentPackChunks.length}\n`;
        md += "---\n\n";

        for (const chunk of currentPackChunks) {
          let header = `## raw/${chunk.source.file}`;
          if (chunk.source.page !== undefined) header += ` [Page ${chunk.source.page}]`;
          if (chunk.source.sheet) header += ` [Sheet: ${chunk.source.sheet}]`;
          if (chunk.source.slide !== undefined) header += ` [Slide ${chunk.source.slide}]`;
          md += `${header}\n\n${chunk.text}\n\n`;
        }

        const packPath = `digest-packs/${topic}/pack-${String(packNum).padStart(3, "0")}.md`;
        wiki.rawAddParsedArtifact(packPath, md.trimEnd(), {
          mimeType: "text/markdown",
          description: `Digest pack ${packNum} for topic "${topic}"`,
        });

        packs.push({ path: packPath, chunks: currentPackChunks.length, sources: packSources });
        packNum++;
        currentPackChunks = [];
        currentPackLines = 0;
      };

      const addChunkToPack = (chunk: ExtractionSegment) => {
        const lines = chunk.text.split("\n").length;
        if (currentPackLines + lines > packLinesLimit && currentPackChunks.length > 0) {
          flushPack();
        }
        currentPackChunks.push(chunk);
        currentPackLines += lines;
        totalChunks++;
      };

      // Step 2-3: Import + Extract + Stream into packs
      for (const relPath of filePaths) {
        const rawFilename = `${topic}/${relPath}`;
        const fullSourcePath = srcStat.isDirectory()
          ? join(sourcePath, relPath)
          : sourcePath;

        // Import to raw/
        try {
          wiki.rawAdd(rawFilename, { sourcePath: fullSourcePath });
          imported++;
        } catch (e: any) {
          if (e.message.includes("already exists")) {
            skipped++;
          } else if (continueOnError) {
            errors.push({ file: relPath, stage: "import", error: e.message });
            continue;
          } else {
            throw e;
          }
        }

        // Extract + chunk + stream into packs
        const ext = extname(relPath).toLowerCase();
        const rawFullPath = join(wiki.config.rawDir, rawFilename);
        try {
          let segments: ExtractionSegment[];
          if (EXTRACTABLE.has(ext)) {
            const result = await extractDocument(rawFullPath);
            segments = result.segments;
          } else {
            const mime = guessMime(relPath);
            if (TEXT_LIKE(mime)) {
              const content = readFileSync(rawFullPath, "utf-8");
              // Semantic chunking: split by headings first so each chunk is a
              // coherent logical unit. Falls back to a single segment for files
              // with no headings (e.g. plain CSV, config files).
              const mdSections = splitSections(content);
              const nonEmpty = mdSections.filter(s => s.content.trim().length > 0);
              segments = nonEmpty.length > 1
                ? nonEmpty.map(s => ({ text: s.content, source: { file: rawFilename } }))
                : [{ text: content, source: { file: rawFilename } }];
            } else {
              continue; // Binary file — skip extraction
            }
          }

          // Normalize file path in source coordinates
          for (const seg of segments) {
            seg.source.file = rawFilename;
          }

          // Chunk and stream directly into packs (bounded memory)
          const chunked = chunkSegments(segments, chunkLinesLimit);
          for (const chunk of chunked) {
            addChunkToPack(chunk);
          }
          extracted++;
        } catch (e: any) {
          if (continueOnError) {
            errors.push({ file: relPath, stage: "extract", error: e.message });
          } else {
            throw e;
          }
        }
      }

      flushPack(); // flush remaining

      const nextRecommendedReads = packs.slice(0, 5).map(p => `raw/${p.path}`);

      return JSON.stringify({
        ok: true,
        matched,
        imported,
        skipped,
        extracted,
        chunks: totalChunks,
        packs: packs.length,
        failed: errors.length,
        ...(errors.length > 0 ? { errors: errors.slice(0, 10) } : {}),
        packPaths: packs.map(p => `raw/${p.path}`),
        nextRecommendedReads,
      }, null, 2);
    }

    case "knowledge_digest_write": {
      const MAX_DIGEST_PAGES = 100;
      const items = args.pages as Array<{
        page: string; title: string; body: string;
        type?: string; tags?: string[]; topic?: string;
        sources?: string[]; sourcePacks?: string[];
      }>;
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error("pages must be a non-empty array");
      }
      if (items.length > MAX_DIGEST_PAGES) {
        throw new Error(`Too many pages: ${items.length} exceeds limit of ${MAX_DIGEST_PAGES}`);
      }

      const results: Array<Record<string, unknown>> = [];
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const pageLabel = (item && typeof item === "object" && typeof item.page === "string")
          ? item.page : `(item ${idx})`;
        try {
          // Validate required fields
          if (!item || typeof item !== "object" || typeof item.page !== "string"
              || typeof item.title !== "string" || typeof item.body !== "string") {
            throw new Error("Each page must have string page, title, and body fields");
          }

          const topicField = item.topic ? sanitizeTopic(item.topic) : undefined;

          // Build frontmatter + body using gray-matter for safe YAML serialization
          const fm: Record<string, unknown> = { title: item.title };
          if (item.type) fm.type = item.type;
          if (item.tags && item.tags.length > 0) fm.tags = item.tags;
          if (topicField) fm.topic = topicField;
          if (item.sources && item.sources.length > 0) fm.sources = item.sources;
          if (item.sourcePacks && item.sourcePacks.length > 0) fm.source_packs = item.sourcePacks;
          const content = matter.stringify("\n" + item.body, fm);

          // Auto-classify if type/tags missing
          const enrichedContent = wiki.autoClassifyContent(content);
          // Auto-route to topic subdirectory
          const resolvedPage = wiki.resolvePagePath(item.page, enrichedContent);
          wiki.write(resolvedPage, enrichedContent, item.sourcePacks?.[0] ?? item.sources?.[0]);
          const classification = wiki.classify(enrichedContent);

          results.push({
            ok: true,
            page: resolvedPage,
            routed: resolvedPage !== item.page,
            autoClassified: { type: classification.type, tags: classification.tags, confidence: classification.confidence },
          });
        } catch (err) {
          results.push({ ok: false, page: pageLabel, error: err instanceof Error ? err.message : String(err) });
        }
      }

      // Rebuild index once after all writes
      wiki.rebuildIndex();

      return JSON.stringify({
        results,
        count: results.length,
        written: results.filter(r => r.ok).length,
      }, null, 2);
    }

    // ═══ BATCH ═══

    case "batch": {
      const MAX_BATCH_OPS = 50;
      const ops = args.operations as Array<{ tool: string; args?: Record<string, unknown> }>;
      if (!Array.isArray(ops) || ops.length === 0) {
        throw new Error("operations must be a non-empty array");
      }
      if (ops.length > MAX_BATCH_OPS) {
        throw new Error(`Batch too large: ${ops.length} operations exceeds limit of ${MAX_BATCH_OPS}`);
      }

      // Tools whose per-call rebuildIndex should be deferred to end of batch
      const REBUILD_TOOLS = new Set(["wiki_write", "wiki_delete"]);
      // Tools whose per-call graph/aggregate rebuild should be deferred
      const GRAPH_REBUILD_TOOLS = new Set(["code_parse"]);
      // Tools that leave wiki pages as they are; any other tool may change them, and the
      // page map the batch's writes share is read again after it.
      const PAGE_READ_ONLY_TOOLS = new Set(["wiki_read", "wiki_search", "wiki_list", "wiki_graph", "raw_read", "raw_list", "raw_coverage"]);
      const batchPages: { current: Map<string, WikiPage> | null } = { current: null };
      let needsRebuild = false;
      let needsTimeline = false;
      let needsGraphRebuild = false;
      // wiki_rebuild / wiki_admin action:rebuild ops are held and merged into one full rebuild
      // (fullRebuild, the one a standalone rebuild runs). It runs before the first later op that
      // reads the wiki, so that op sees what it would see outside a batch, or at the end. Writes,
      // deletes and parses can run before it: the rebuild covers what they change.
      const RUNS_BEFORE_PENDING_REBUILD = new Set([...REBUILD_TOOLS, ...GRAPH_REBUILD_TOOLS]);
      let pendingRebuild: {
        entries: Array<Record<string, unknown>>;
        // Opt-in report flags from any merged op, and the entries that asked for each, so a
        // regen failure is reported on them in place: one op, one result, same shape.
        evidenceReport: Array<Record<string, unknown>>;
        okfReport: Array<Record<string, unknown>>;
      } | null = null;
      const runPendingRebuild = async (): Promise<void> => {
        if (!pendingRebuild) return;
        const pending = pendingRebuild;
        pendingRebuild = null;
        let rebuilt: Awaited<ReturnType<typeof fullRebuild>>;
        try {
          rebuilt = await fullRebuild(wiki, {
            regenerateReport: pending.evidenceReport.length > 0,
            regenerateOkfReport: pending.okfReport.length > 0,
          });
        } catch (err) {
          // Reported on the rebuild ops, like any failed op; the rest of the batch goes on.
          const error = err instanceof Error ? err.message : String(err);
          for (const entry of pending.entries) {
            delete entry.result;
            entry.error = error;
          }
          return;
        }
        const { message, bookkeeping } = rebuilt;
        for (const entry of pending.entries) entry.result = { ...(entry.result as Record<string, unknown>), message };
        if (bookkeeping.evidence && !bookkeeping.evidence.ok) {
          for (const entry of pending.evidenceReport) {
            entry.result = { ...(entry.result as Record<string, unknown>), evidenceReport: { ok: false, error: bookkeeping.evidence.error } };
          }
        }
        if (bookkeeping.okf && !bookkeeping.okf.ok) {
          for (const entry of pending.okfReport) {
            entry.result = { ...(entry.result as Record<string, unknown>), okfReport: { ok: false, error: bookkeeping.okf.error } };
          }
        }
        // The full rebuild covered every change before it.
        needsRebuild = false;
        needsTimeline = false;
        needsGraphRebuild = false;
        batchPages.current = null;
      };

      const results: Array<Record<string, unknown>> = [];
      for (const op of ops) {
        if (op.tool === "batch") {
          results.push({ tool: op.tool, error: "Cannot nest batch operations" });
          continue;
        }
        const isRebuild = op.tool === "wiki_rebuild" ||
          (op.tool === "wiki_admin" && (op.args?.action === "rebuild"));
        if (isRebuild) {
          const entry: Record<string, unknown> = {
            tool: op.tool,
            result: { ok: true, deferred: "merged with the batch's other rebuilds; run once, before the next operation that reads the wiki or at the end" },
          };
          results.push(entry);
          pendingRebuild ??= { entries: [], evidenceReport: [], okfReport: [] };
          pendingRebuild.entries.push(entry);
          // The in-handler `(args.X as boolean) ?? false` convention, so the same input
          // behaves the same at every wiki_admin entry point.
          if ((op.args?.evidence_report as boolean) ?? false) pendingRebuild.evidenceReport.push(entry);
          if ((op.args?.okf_report as boolean) ?? false) pendingRebuild.okfReport.push(entry);
          continue;
        }
        if (!RUNS_BEFORE_PENDING_REBUILD.has(op.tool)) await runPendingRebuild();
        try {
          if (needsGraphRebuild && (
            op.tool === "code_impact" ||
            (op.tool === "code_query" && codeQueryConsumesCompiledArtifacts(wiki, op.args ?? {}))
          )) {
            rebuildDeferredGraphs(wiki);
            needsGraphRebuild = false;
          }

          const opOpts: HandleToolOpts = {};
          if (REBUILD_TOOLS.has(op.tool)) opOpts.skipRebuild = true;
          if (GRAPH_REBUILD_TOOLS.has(op.tool)) opOpts.skipGraphRebuild = true;
          if (REBUILD_TOOLS.has(op.tool)) opOpts.batchPages = batchPages;
          else if (!PAGE_READ_ONLY_TOOLS.has(op.tool)) batchPages.current = null;
          const result = await handleTool(wiki, op.tool, op.args ?? {}, opOpts);

          if (REBUILD_TOOLS.has(op.tool)) {
            // Check if the operation actually changed something worth rebuilding for
            if (op.tool === "wiki_write") {
              needsRebuild = true;
            } else if (op.tool === "wiki_delete") {
              const parsed = JSON.parse(typeof result === "string" ? result : "{}");
              if (parsed.ok) needsRebuild = true;
            }
          }
          if (GRAPH_REBUILD_TOOLS.has(op.tool)) {
            needsGraphRebuild = true;
            needsRebuild = true; // graph pages are wiki pages
            needsTimeline = true; // graph pages have timestamps → must appear in timeline
          }

          if (typeof result === "string") {
            try {
              results.push({ tool: op.tool, result: JSON.parse(result) });
            } catch {
              results.push({ tool: op.tool, result });
            }
          } else {
            // ContentBlock[] — preserve full blocks including inline images
            results.push({ tool: op.tool, result });
          }
        } catch (err) {
          results.push({ tool: op.tool, error: err instanceof Error ? err.message : String(err) });
        }
      }

      // A rebuild op with nothing that reads the wiki after it runs here, once.
      await runPendingRebuild();

      // Writes and parses with no rebuild op after them: rebuild the graphs once for all
      // plugins that parsed files, then the index (and the timeline, for graph pages).
      if (needsGraphRebuild) {
        rebuildDeferredGraphs(wiki);
      }

      if (needsRebuild) {
        const pageCache = wiki.buildPageCache();
        wiki.rebuildIndex(pageCache);
        // Yield to the event loop so the MCP transport can answer client
        // pings between the two rebuilds (slow filesystems such as
        // OneDrive-synced workspaces).
        await new Promise((r) => setImmediate(r));
        if (needsTimeline) wiki.rebuildTimeline(pageCache);
        // Migration + weekly log, as after a full rebuild (log.md, .agent-wiki/ marker).
        runPostRebuildEvidence(wiki, { regenerateReport: false, regenerateOkfReport: false });
      }

      return JSON.stringify({ results, count: results.length }, null, 2);
    }

    // ═══ CONSOLIDATED PUBLIC TOOLS (delegate to legacy handlers) ═══

    case "raw_ingest": {
      const mode = args.mode as string | undefined;
      switch (mode) {
        case "add": return handleTool(wiki, "raw_add", args, opts);
        case "fetch": return handleTool(wiki, "raw_fetch", args, opts);
        case "import_confluence": return handleTool(wiki, "raw_import_confluence", args, opts);
        case "import_jira": return handleTool(wiki, "raw_import_jira", args, opts);
        case "refresh": return handleTool(wiki, "raw_refresh", args, opts);
        default: throw new Error(`Unknown raw_ingest mode: "${mode}". Expected: add | fetch | import_confluence | import_jira | refresh`);
      }
    }

    case "wiki_admin": {
      const action = args.action as string | undefined;
      switch (action) {
        case "init": return handleTool(wiki, "wiki_init", args, opts);
        case "config": return handleTool(wiki, "wiki_config", args, opts);
        case "format-check": return handleTool(wiki, "wiki_format_check", args, opts);
        case "rebuild": return handleTool(wiki, "wiki_rebuild", args, opts);
        case "lint": return handleTool(wiki, "wiki_lint", args, opts);
        case "evidence-report": return handleTool(wiki, "wiki_evidence_report", args, opts);
        case "reconcile": return handleTool(wiki, "wiki_reconcile", args, opts);
        case "dispute": return handleTool(wiki, "wiki_dispute", args, opts);
        case "dispute-candidates": return handleTool(wiki, "wiki_dispute_candidates", args, opts);
        case "import": return handleTool(wiki, "wiki_import", args, opts);
        case "export": return handleTool(wiki, "wiki_export", args, opts);
        case "verify": return handleTool(wiki, "wiki_verify", args, opts);
        case "worklist": return handleTool(wiki, "wiki_worklist", args, opts);
        case "status": return handleTool(wiki, "wiki_status", args, opts);
        default: throw new Error(`Unknown wiki_admin action: "${action}". Expected: init | config | format-check | rebuild | lint | evidence-report | reconcile | dispute | dispute-candidates | import | export | verify | worklist | status`);
      }
    }

    case "code_query": {
      const queryType = args.query_type as string | undefined;
      switch (queryType) {
        case "trace_variable": return handleTool(wiki, "code_trace_variable", args, opts);
        case "impact": return handleTool(wiki, "code_impact", args, opts);
        case "procedure_flow": return handleTool(wiki, "code_procedure_flow", args, opts);
        case "dataflow_edges": return handleTool(wiki, "code_dataflow_edges", args, opts);
        default: return JSON.stringify(await runPluginQuery(wiki, queryType, args), null, 2);
      }
    }

    case "knowledge_ingest": {
      const mode = args.mode as string | undefined;
      switch (mode) {
        case "batch": return handleTool(wiki, "knowledge_ingest_batch", args, opts);
        case "digest_write": return handleTool(wiki, "knowledge_digest_write", args, opts);
        default: throw new Error(`Unknown knowledge_ingest mode: "${mode}". Expected: batch | digest_write`);
      }
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ── Entry point for stdio transport ───────────────────────────

export async function runServer(wikiPath?: string, workspace?: string): Promise<void> {
  const server = createServer(wikiPath, workspace);
  const transport = new StdioServerTransport();

  // Handle transport/process errors gracefully instead of crashing
  process.on("SIGPIPE", () => {
    // Client disconnected — ignore, let transport handle cleanup
  });
  process.stdin.on("error", () => { /* stdin closed */ });
  process.stdout.on("error", () => { /* stdout closed */ });

  server.onerror = (err) => {
    console.error(`[agent-wiki] MCP error: ${err instanceof Error ? err.message : String(err)}`);
  };

  server.onclose = () => {
    process.exit(0);
  };

  await server.connect(transport);
}
