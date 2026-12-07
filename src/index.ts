/**
 * agent-wiki — Agent-driven knowledge base.
 *
 * Architecture (Karpathy LLM Wiki pattern):
 *
 *   raw/     — Immutable sources. Write-once, never modified. SHA-256 verified.
 *   wiki/    — Mutable knowledge. System pages, entity pages, synthesis pages.
 *   schemas/ — Entity templates.
 *
 * No LLM dependency. Your agent IS the LLM.
 * This package provides:
 *   - Raw document management (immutable, integrity-checked)
 *   - Wiki CRUD with auto-timestamping
 *   - Keyword search with relevance scoring
 *   - Lint with contradiction detection and integrity checks
 *   - Knowledge synthesis preparation
 *   - MCP server interface
 *
 * Usage as MCP server:
 *   npx @agent-wiki/mcp
 *
 * Usage as library:
 *   import { Wiki } from "@agent-wiki/mcp";
 *   const wiki = new Wiki("/path/to/kb");
 *   wiki.rawAdd("paper.md", { content: "...", sourceUrl: "..." });
 *   wiki.write("concept-gil.md", content);
 *   const results = wiki.search("python");
 *   const report = wiki.lint();  // contradiction detection included
 */

export { Wiki } from "./wiki.js";
export type {
  WikiPage,
  RawDocument,
  LintIssue,
  LintReport,
  Contradiction,
  TimelineEntry,
  WikiConfig,
} from "./wiki.js";
export { createServer, runServer } from "./server.js";
export { registerPlugin, PluginSet } from "./code-analysis.js";
export type { CodeAnalysisPlugin, CodeQuery, CodeQueryContext, NormalizedCodeModel } from "./code-analysis.js";
export { BUNDLED_PLUGINS } from "./plugins.js";
export type { BundledPlugin } from "./plugins.js";
export { computeWikiGraph, runWikiGraphQuery } from "./wiki-graph.js";
export { checkOkfBundle, importOkfBundle } from "./okf-import.js";
export { exportOkfBundle } from "./okf-export.js";
export { buildWorklist } from "./worklist.js";
export type { Worklist, WorklistItem, WorklistKind } from "./worklist.js";
export { rankByCurrency } from "./search-currency.js";
export type { PageCurrency } from "./search-currency.js";
export type { OkfExportOptions, OkfExportReport } from "./okf-export.js";
export type { OkfBundleCheck, OkfFinding, OkfImportOptions, OkfImportReport } from "./okf-import.js";
export type { WikiGraph, WikiGraphEdge, WikiGraphNode, WikiGraphPage, WikiGraphQueryResult } from "./wiki-graph.js";
export { RequestQueue } from "./queue.js";
export { SearchEngine, searchIndex, buildIndex } from "./search.js";
export type { SearchResult, SearchIndex, SearchDoc } from "./search.js";
export type {
  AtlassianConfig,
  ConfluenceImportResult,
  JiraImportResult,
  ConfluencePageNode,
} from "./atlassian.js";
export {
  parseConfluenceUrl,
  parseJiraUrl,
  confluenceImport,
  jiraImport,
  slugify,
  resolveAuth,
  validateHost,
} from "./atlassian.js";
