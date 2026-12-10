# Agent Wiki — Tool Parameter Reference

What each tool takes and returns, with examples. This file is written by hand. For the arguments as the installed
version has them, see `tools.md` next to it, which is generated from the tool definitions, or run `agent-wiki help <tool>`.

Legacy tool names (raw_add, raw_fetch, raw_import_confluence, raw_import_jira, wiki_search_read, wiki_init, wiki_config, wiki_rebuild, wiki_lint, code_trace_variable, code_impact, knowledge_ingest_batch, knowledge_digest_write) remain supported for backward compatibility but are no longer listed in the public MCP tool surface.

---

## RAW LAYER

### raw_ingest

Ingest raw source documents. Select `mode` to control the ingestion method.

```json
{
  "mode": "(required) string — add | fetch | import_confluence | import_jira | refresh",

  "filename":   "[add] string — Filename in raw/ (e.g. 'paper.pdf'). For directory imports, becomes subdirectory prefix.",
  "content":    "[add] string — File content as string. Either content or source_path is required.",
  "source_path":"[add] string — Absolute path to local file or directory to copy into raw/.",
  "source_url": "[add/fetch] string — Original URL where the document was downloaded from",
  "description":"[add/fetch] string — Brief description",
  "tags":       "[add/fetch] string array — Tags for categorization",
  "auto_version":"[add] boolean — Create versioned copy if file exists (e.g. report_v2.xlsx). Default: false",
  "pattern":    "[add] string — Glob filter for directory imports (e.g. '*.html'). Ignored for single files.",

  "url":        "[fetch] string — URL to download. arXiv abs URLs auto-converted to PDF. [import_confluence] Confluence page URL. [import_jira] Jira issue URL.",
  "recursive":  "[import_confluence] boolean — Import child pages recursively (default: false)",
  "depth":      "[import_confluence] number — Max recursion depth (-1 = unlimited, default: 50 if recursive)",
  "auth_env":   "[import_confluence] string — Env var for auth (default: CONFLUENCE_API_TOKEN). [import_jira] Env var (default: JIRA_API_TOKEN)",
  "include_comments":    "[import_jira] boolean — Include comments (default: true)",
  "include_attachments": "[import_jira] boolean — Download attachments (default: true)",
  "include_links":       "[import_jira] boolean — Import linked issues (default: true)",
  "link_depth":          "[import_jira] number — Levels of linked issues to follow (default: 1)",
  "paths":               "[refresh] string[] — Raw files to fetch again, any version of each (default: every file fetched from a URL, Confluence or Jira)"
}
```

**mode: add** — `filename` required. Either `content` or `source_path` required.
Returns: `{ ok, document }` or `{ ok, imported, documents }` for directory.
Single image files (<10MB) returned inline — you MUST call wiki_write to describe them.

**mode: fetch** — `url` required.
Returns: `{ ok, document }`. Single images (<10MB) returned inline.

**mode: import_confluence** — `url` required. Requires `CONFLUENCE_API_TOKEN='email:api-token'`.
Returns: `{ ok, pages, files, tree }`, and `new_versions` (`[{ path, supersedes }]`) with `affected_pages` when a page imported before was edited since.

**mode: import_jira** — `url` required. Requires `JIRA_API_TOKEN='email:api-token'`.
Returns: `{ ok, issueKey, summary, files, linkedIssues, importedCount }`, and `new_versions` with `affected_pages` when an issue imported before changed since.

**mode: refresh** — fetch raw files again from their URL, Confluence page or Jira issue. What changed upstream becomes the next version of the file; what did not adds nothing.
Returns: `{ ok, checked, updated: [{ path, supersedes }], unchanged, failed?, affected_pages?, next }`. Rewrite the `affected_pages` against the new versions.

### raw_list

List all raw documents with metadata. No parameters.

```bash
agent-wiki call raw_list
```

Returns: `{ documents: [...], count: N }`

### raw_read

Read a raw document's content and metadata.

```json
{
  "filename": "(required) string — Path relative to raw/ (e.g. 'article.md')",
  "pages":  "string — Page/slide range (e.g. '1-5', '3', '1-3,7-10'). PDF and PPTX only.",
  "sheet":  "string — Sheet name for XLSX files (e.g. 'Revenue'). Omit to read all sheets.",
  "offset": "number — Line offset for DOCX/text pagination. Default: 0.",
  "limit":  "number — Max lines for DOCX/text pagination. Default: 200, max: 500."
}
```

**Default behavior (no pagination params):**
- Text/SVG: full content, truncated at 10K chars
- PDF/DOCX/XLSX/PPTX: auto-extracted text, truncated at 10K chars
- Images (<10MB): returned inline (no truncation)
- Other binary: metadata only

**With pagination params** — bypasses 10K truncation, returns full requested range:

| Format | Param | Response extras |
|--------|-------|----------------|
| PDF    | `pages="1-10"` | `pagination.total_pages` |
| PPTX   | `pages="1-20"` | `pagination.total_slides` |
| XLSX   | `sheet="Name"` | `pagination.sheet_names`, `total_sheets` |
| DOCX/text | `offset=0, limit=200` | `pagination.total_lines`, `truncated`, `next_offset` |

For XLSX: read without `sheet` first to get `sheet_names`, then target each sheet by name.
For DOCX/text: use `next_offset` from the response to paginate through the full document.

### raw_versions

List all versions of a raw file.

```json
{
  "filename": "(required) string — Base filename (e.g. 'report.xlsx')"
}
```

Returns: `{ versions: [...], latest: "filename", count: N }`

### raw_coverage

Report which raw/ files are not yet covered by any wiki page.

```json
{
  "limit": "number — Max uncovered entries (default: 50)",
  "sort":  "string — newest | oldest | largest (default: newest)",
  "tag":   "string — Only consider files with this tag"
}
```

Returns: `{ uncovered: [...], covered: N, total: N, coverageRatio: N }`

---

## WIKI LAYER

### wiki_read

Read a wiki page (frontmatter + markdown body).

```json
{
  "page": "string — Path relative to wiki/ (use for single-page reads)",
  "pages": "string array — Paths for multi-page reads (returns array of results)",
  "section": "string — Heading to read (e.g. '## Installation'). Case-insensitive partial match.",
  "offset": "number — First line to return (default: 0). For line-based pagination.",
  "limit":  "number — Max lines (default: 200, max: 500)."
}
```

Either `page` or `pages` is required. Large pages (>200 lines) return paginated JSON with `toc`.

### wiki_write

Create or update a wiki page. Auto-classifies type/tags if missing. Auto-routes to topic subdirectories. The root `log.md` cannot be written: agent-wiki only appends to it.

```json
{
  "page": "(required) string — Path relative to wiki/",
  "content": "(required) string — Full content with YAML frontmatter + Markdown body",
  "source": "string — Provenance note (why this write happened)",
  "actor":  "string — Who is writing, as an OKF actor (my-agent/model-name, human:ana). Recorded in generated.by when the content changes. Default: agent-wiki/<version>.",
  "return_content": "boolean — Include final written content in response. Default: false."
}
```

Returns: `{ ok, page, routed, autoClassified: { type, tags, confidence }, autoLinked, content?, possible_conflicts?, source_mismatches?, not_in_sources?, next? }`

`possible_conflicts`: related pages that state something otherwise. `source_mismatches`: `[{ claim, kind, page_says, source, source_says }]`, what the page states otherwise than a raw file it cites; read the source again and correct the page. `not_in_sources`: `[{ kind, value, page_says }]`, years, measured numbers and required versions none of its sources contains, listed only when every source could be read and the page is not a synthesis; cite where each comes from, or correct it. The write is never refused for any of them.

Content format:
```markdown
---
title: Page Title
type: concept
tags: [tag1, tag2]
sources: [raw/source-file.pdf]
---

# Page Title

Markdown body here...
```

Valid types: person, concept, event, artifact, code, comparison, summary, how-to, note, synthesis

### wiki_delete

Delete a wiki page.

```json
{
  "page": "(required) string — Path relative to wiki/"
}
```

Cannot delete system pages: index.md, log.md, timeline.md, evidence-report.md, */index.md

### wiki_list

List wiki pages with optional filters.

```json
{
  "type": "string — Filter by entity type (person|concept|event|artifact|code|comparison|summary|how-to|note|synthesis)",
  "tag": "string — Filter by tag"
}
```

Returns: `{ pages: [...], count: N }`

### wiki_graph

Query the `[[wikilink]]` graph between wiki pages. Read-only.

```json
{
  "query_type": "(required) string — backlinks | neighbors | orphans | broken_links | shortest_path",
  "page": "string — [backlinks, neighbors] page path or slug",
  "depth": "number — [neighbors] hops to follow (default 1, max 3)",
  "from": "string — [shortest_path] page to start from",
  "to": "string — [shortest_path] page to reach",
  "max_depth": "number — [shortest_path] longest path in hops (default 6, max 10)",
  "directed": "boolean — [shortest_path] follow links only forwards (default false: both ways)",
  "include_system": "boolean — [neighbors, shortest_path] also walk through index.md, log.md, timeline.md, */index.md (default false)",
  "limit": "number — [backlinks, neighbors, orphans, broken_links] max rows (default 100, max 500)"
}
```

Returns, by `query_type`:
- `backlinks`: `{ page, count, backlinks: [{ page, title, link, snippet }], truncated, evidence }`
- `neighbors`: `{ page, depth, count, neighbors: [{ page, title, hops, direction, via }], truncated, evidence }`
- `orphans`: `{ count, orphans: [{ page, title, outDegree }], truncated, evidence }`
- `broken_links`: `{ count, broken_links: [{ page, link, snippet }], ambiguous_count, ambiguous_links: [{ page, link, snippet, candidates }], truncated, evidence }`
- `shortest_path`: `{ from, to, found, hops, path: [{ page, title }], links: [{ from, to, link, snippet }], evidence }`; when not found, `depth_cap_reached` says whether `max_depth` stopped the search

`evidence`: a direct link is `strong`; 2+ hops is `weak` / `inferred`; nothing found, or the depth cap hit, sets `abstain: true`.

### wiki_search

Full-text BM25 keyword search. Optionally reads top results in one call.

```json
{
  "query":   "(required) string — Search keywords",
  "limit":   "number — Max results (default: 10)",
  "type":    "string — Filter by entity type",
  "tags":    "string array — Filter by tags (any match)",
  "include_content": "boolean — Inline page content in results. Default: false.",
  "inline_budget":   "number — Max total chars of inlined content (with include_content). Omit for no limit.",
  "min_trust":    "string — machine-confirmed | human-reviewed. When the top cited page is below this trust tier, confidence drops from strong to weak.",
  "read_top_n":   "number — Read top N unique matching pages (max: 10). Activates combined search+read mode.",
  "section":      "string — Section heading filter applied to read pages (with read_top_n).",
  "per_page_limit":"number — Max lines per read page (default: 200, max: 500) (with read_top_n).",
  "include_toc":  "boolean — Include TOC for truncated pages (default: false) (with read_top_n)."
}
```

**Without `read_top_n`:** Returns `{ results: [{ path, score, snippet, section? }], count: N }`.
When `include_content=true`, each result also includes `content`.

**With `read_top_n`:** Returns `{ results, count, pages: [{ path, content, ... }], pagesRead, nextReads }`.
`pages` contains full content for top N unique matching pages (deduplicated).
`nextReads` lists remaining unique page paths for follow-up reads.

**When no results found:** Returns `knowledge_gap` with `suggested_page`, `suggested_title`, `suggested_type`, `suggested_tags`.

### wiki_admin

Wiki administration and maintenance.

```json
{
  "action": "(required) string — init | config | rebuild | lint | reconcile | import | export | verify | worklist",
  "path":       "[init] string — Config root where .agent-wiki.yaml is created (default: '.')",
  "workspace":  "[init] string — Separate data directory for wiki/, raw/, schemas/",
  "apply_fixes":"[lint] boolean — Auto-fix fixable issues (missing frontmatter). Default: false.",
  "page_a":     "[reconcile] string — First page of the contradicting pair",
  "page_b":     "[reconcile] string — Second page of the contradicting pair",
  "winner":     "[reconcile] string — page_a or page_b: the page whose claim you judge correct. Omit to only view both claims.",
  "note":       "[reconcile] string — Why that page wins; recorded in the reconciliation page",
  "format":     "[import, export] string — okf (Open Knowledge Format v0.3). Default: okf.",
  "kind":       "[worklist] string — rewrite | reconcile | review | parse | ingest. Default: all.",
  "limit":      "[worklist] number — Max items. Default: 50.",
  "page":       "[verify] string — The page that was reviewed, relative to wiki/",
  "by":         "[verify] string — Who reviewed it: human:<id>, process:<id> or <producer>/<version>",
  "out":        "[export] string — Directory to write the bundle to; empty or not existing unless overwrite is set.",
  "overwrite":  "[import] boolean — Replace files that already exist in wiki/. [export] Replace an earlier export. Default: false.",
  "dry_run":    "[import] boolean — Check and report, write nothing. Default: false."
}
```

**action: init** — Initialize a new knowledge base. Creates wiki/, raw/, schemas/, .agent-wiki.yaml. Refused where .agent-wiki.yaml exists or wiki/ has files: it would replace the settings, index, log and timeline. A project's own .gitignore and schemas are kept.
Returns: `{ ok, configRoot, workspace, message }`

**action: config** — Show current workspace configuration.
Returns: `{ configRoot, workspace, wikiDir, rawDir, schemasDir, lint, search, separateWorkspace, schemas }`

**action: rebuild** — Rebuild index.md, timeline.md, code knowledge graphs, and optional vector index.
Returns: `{ ok, message }`

**action: lint** — Run comprehensive health checks: contradictions, orphan pages, broken links, SHA-256 integrity, synthesis integrity.
Returns: `{ pagesChecked, rawChecked, issues: [...], contradictions: [...], reconciledContradictions?, fixed, fixedPages }`

**action: reconcile** — Settle a contradiction between two pages. You decide; the tool records.
- Without `winner`: `{ page_a, page_b, contradictions: [{ claim, severity, a: { page, title, excerpt, sources }, b: {...} }], already_reconciled, next, evidence }`
- With `winner`: writes `reconciliation-<a>-vs-<b>-<hash>.md` (one decision record per claim; earlier decisions for the pair are kept) and returns `{ ok, resolution_page, winner, superseded, reconciled_claims, still_disputed, evidence }`

Neither page is edited. `evidence.basis` is always `inferred`. After reconciling, `wiki_search` stops flagging that claim as disputed.

**action: dispute** — Record that two pages disagree when lint does not see it. Give `page_a`, `page_b`, `excerpt_a` and `excerpt_b` (each copied word for word from its page), `by` (an OKF actor), and optionally `claim` and `note`. `withdraw: true` withdraws one recorded by mistake.
Returns: `{ ok, dispute_page, claim, pages, replaced, still_disputed, next }`

From then on the pair counts as a contradiction: lint reports it, search lowers confidence, the worklist lists it, `reconcile` settles it. It closes by itself when either passage changes.

**action: dispute-candidates** — Pairs of passages from related pages that are likely to be about the same thing, for you to judge. `limit` (default 10), `page` (only its pairs), `max_chars` (default 1000).
Returns: `{ candidates: [{ id, score, page_a, page_b, passage_a, passage_b, section_a?, section_b?, shared, related_by, truncated? }], total, judged_no_conflict, how }`

Read each pair. If the passages disagree, record it with `dispute`, copying the sentences as excerpts. If not, call again with `no_conflict: [ids]` and `by`: those pairs are not proposed again until one of their passages changes. The ids must come from the last answer; an unknown id refuses the call and records nothing.

**action: import** — Import an OKF v0.3 bundle from `path` (a directory or .zip on the server's machine) into wiki/. Run with `dry_run: true` first.

Returns: `{ ok, dryRun, bundle: { okf_version, title, conformant, concepts, other_markdown, assets }, imported: [...], skipped: [{ path, reason }], conflicts: [...], refused?, findings: [{ level, code, path, line?, message }] }`

`ok: false` with `refused` when the bundle is not conformant (see `findings` with `level: "error"`) or when files already exist and `overwrite` is not set. Nothing is written in either case.

**action: worklist** — What needs attention, most urgent first: pages to `rewrite` (a cited source changed, is gone or has a newer version, or the page states something otherwise than a source it cites), pairs to `reconcile`, pages to `review` (changed after their last review, past `stale_after`, or stating a value none of their sources contains), code files to `parse` (with a language plugin on: the latest version of the file is not parsed, or changed since it was), raw files to `ingest`.

Returns: `{ summary: { rewrite, reconcile, review, parse, ingest, total }, items: [{ kind, priority, page?, other_page?, raw?, reason, action, dependents? }], truncated }`

Call it at the start of a maintenance session and after adding raw files, and work from the top. Each item says what to do; doing it takes the item off the list.

**action: verify** — Record that `by` confirmed `page` against its sources. Appends a `verified` event; nothing else in the page changes.

Returns: `{ ok, page, verified: { by, at }, trust_tier }`

Call this only when a check really happened, and name the actor that did it: `human:<id>` only when a person told you they reviewed the page, `process:<id>` or your own `<producer>/<version>` for a check you ran yourself. A review counts until the page content changes; after a rewrite the page is `unverified` again.

**action: export** — Write the workspace to `out` as an OKF v0.3 bundle: wikilinks become Markdown links, `sources` become resource mappings, cited raw files are copied to `references/raw/`. The workspace is not changed.

Returns: `{ ok, out, bundle: { okf_version, title, conformant, concepts, other_markdown, assets, raw_files }, written: [...], skipped: [{ path, reason }], links_converted, links_unresolved: [{ page, link }], refused?, findings: [...] }`

`links_unresolved` are wikilinks with no page to point at; they are written as plain text. Fix them in the wiki and export again if they matter.

When `wiki_search` returns `evidence.confidence: "weak"` with a rationale starting `Disputed:`, a cited page conflicts with another page: read both, then reconcile.

When the rationale contains `Lifecycle:`, a cited page says of itself that it is not current: `status` is deprecated or draft, or its `stale_after` has passed. For a deprecated page, read the page named after "superseded by" instead. Top results may also carry `okf.trust_tier` (`unverified`, `machine-confirmed`, `human-reviewed`): prefer human-reviewed pages when two results disagree. `okf.review_lapsed: true` and a `Trust:` note in the rationale mean the page was reviewed before its last change: say so if you rely on it. Pass `min_trust` when the user needs reviewed knowledge. A result with `demoted` was ranked lower because the page is known not to be current (deprecated, past its `stale_after`, or its source has moved on); `relevance` is the score the match itself earned.

When the rationale contains `Source mismatch:`, a cited page states something otherwise than a raw file it cites, and the rationale quotes both. Answer from the source, not the page; then `raw_read` the source, correct the page and write it again.

When the rationale contains `Source drift:`, a cited page was written against a raw source that has since changed, disappeared or got a newer version. Read the current source (`raw_read`, `raw_versions`), correct the page, and write it again: `wiki_write` records the new SHA in `sources_sha` and the flag clears on the next `lint` or `rebuild`. Do not edit `sources_sha` by hand; it is replaced on every write.

---

## KNOWLEDGE INGESTION

### knowledge_ingest

Knowledge ingestion pipeline.

```json
{
  "mode": "(required) string — batch | digest_write",

  "source_path":    "[batch] string — (required) Absolute path to directory or file to ingest",
  "pattern":        "[batch] string — Glob filter for directory (e.g. '*.pdf', '*.{xlsx,docx}')",
  "maxFiles":       "[batch] number — Max files to process (default: 100, max: 1000)",
  "topic":          "[batch] string — Topic name for digest packs (default: 'general')",
  "chunkLines":     "[batch] number — Max lines per chunk (default: 100)",
  "packLines":      "[batch] number — Max lines per digest pack (default: 500)",
  "continueOnError":"[batch] boolean — Continue on individual file errors (default: true)",

  "pages": "[digest_write] array — (required) Wiki pages to write. Each: { page, title, body, type?, tags?, topic?, sources?, sourcePacks? }"
}
```

**mode: batch** — Imports files into raw/, extracts text, chunks, and packs into digest packs under raw/digest-packs/{topic}/.
Returns: `{ ok, matched, imported, skipped, extracted, chunks, packs, failed, packPaths, nextRecommendedReads }`

**mode: digest_write** — Writes LLM-generated digest summaries to wiki with provenance. Auto-classifies, auto-routes, auto-timestamps.
Returns: `{ results: [...], count, written }`

---

## CODE ANALYSIS

### code_parse

Parse source file into structured knowledge.

```json
{
  "path": "(required) string — Path in raw/ (e.g. 'PAYROLL.cbl')",
  "trace_variable": "string — Optional variable name to trace"
}
```

Supported: COBOL (.cbl, .cob, .cpy) and JCL (.jcl, .proc, .prc)

JCL: parse the jobs, the cataloged PROCs and the INCLUDE members; each job is read with all of them (symbols substituted, PROCs expanded, overrides applied). Pages: `jcl/jobs/<job>.md`, `jcl/procs/<proc>.md`, `jcl/batch-flow.md`. Parse the COBOL programs as well: job pages then link the programs, and a step's DD names are matched to the program's `SELECT ... ASSIGN TO`. Either order works; parsing one rebuilds what reads it.

Outputs:
- `raw/parsed/<lang>/<stem>.ast.json` — Language-specific AST
- `raw/parsed/<lang>/<stem>.normalized.json` — Language-agnostic model
- `raw/parsed/<lang>/<stem>.summary.json` — Summary
- `raw/parsed/<lang>/<stem>.model.json` — Language-specific model (if available)
- Auto-generated wiki pages

Returns: `{ summary, normalizedModel, artifacts, wikiPages, variableTrace? }`

### code_query

Query parsed code knowledge.

```json
{
  "query_type": "(required) string — trace_variable | impact | procedure_flow | field_lineage | dataflow_edges",

  "path":          "[trace_variable/procedure_flow/dataflow_edges] string — (required) Path in raw/ (e.g. 'PAYROLL.cbl')",
  "variable":      "[trace_variable] string — (required) Variable name (e.g. 'WS-TOTAL-SALARY')",

  "node_id":       "[impact] string — (required) Canonical node ID or logical name (e.g. 'copybook:DATE-UTILS')",
  "kind":          "[impact] string — Node kind: program | copybook | dataset | job | step",
  "max_depth":     "[impact/dataflow_edges] number — Max traversal depth (default: 10)",
  "language":      "[impact/field_lineage] string — cobol | jcl. Impact without it reads every parsed language together; field_lineage defaults to 'cobol'",

  "procedure":     "[procedure_flow] string — Optional procedure/section/paragraph name to focus traversal from",
  "procedure_kind":"[procedure_flow] string — Optional kind filter: section | paragraph",

  "field_name":    "[field_lineage] string — Field name to query (e.g. 'CUSTOMER-ID')",
  "qualified_name":"[field_lineage] string — Optional qualified field path (e.g. 'CUSTOMER-REC.CUSTOMER-ID')",
  "copybook":      "[field_lineage] string — Optional copybook canonical id or logical name",

  "from":          "[dataflow_edges] string — Filter: only edges whose source field matches",
  "to":            "[dataflow_edges] string — Filter: only edges whose target field matches",
  "field":         "[dataflow_edges] string — Starting field for transitive traversal (requires transitive: true)",
  "transitive":    "[dataflow_edges] boolean — Follow edges transitively from `field` (default: false)",
  "direction":     "[dataflow_edges] string — downstream | upstream | both (default: downstream)"
}
```

Every result carries `evidence`. When what it was read off is not the code as it is now (a file with a newer version not parsed, changed after it was parsed, or never parsed), `evidence` is at most `weak` and `freshness: { current: false, total, files: [{ raw, reason, action, rests_on }] }` names the files to `code_parse`; without `freshness` the result is current.

**query_type: trace_variable** — Traces all references to a variable in a parsed source file.
Returns: `{ variable, file, references: [...] }`

**query_type: impact** — Queries the compiled knowledge graph for downstream impact. Requires a compiled knowledge-graph artifact (run `code_parse` on COBOL or JCL files first). Without `language`, COBOL and JCL are read together: `copybook:X` → programs → steps (`step:JOB.STEP`, or `step:JOB.STEP.PROCSTEP` inside a PROC) → jobs (`job:JOB`); `dataset:PROD.MASTER` → the steps whose DD names it, their jobs, and the programs whose file is assigned to that DD. A temporary dataset is `dataset:&&NAME@JOB`.
Returns: `{ query, source, summary: { affectedNodes, depths, unresolvedNodes, lowerConfidencePaths, diagnostics, errorDiagnostics }, evidence, impactedByDepth: [...], diagnostics, freshness? }`. `strong` only when every edge is deterministic, every node resolved, no error was reported on them (a diagnostic counts when it names a node or lists it in `nodes`: a PROC that could not be expanded lists its job), and every code file is parsed as it is.

**query_type: procedure_flow** — Returns section/paragraph PERFORM flow for one source file.
Returns: `{ path, procedure?, flow: [...] }`

**query_type: field_lineage** — Queries compiled cross-file field lineage. Requires `field-lineage.json` artifact — built by parsing BOTH `.cbl`/`.cob` program files AND `.cpy` copybook files. Returns matches across **every lineage family** the artifact carries:

- `deterministic`: same parsed copybook reaches ≥2 programs via exact COPY.
- `inferredHighConfidence` / `inferredAmbiguous`: cross-copybook same-name fields with structural alignment evidence; ambiguous = ≥1 competing match.
- `inferredSemantic`: shape-keyed renames across copybooks (`CUSTOMER-ID` ↔ `CUST-ID`). `field_name` matches either side's leaf.
- `callBound.entries`: `CALL ... USING` caller↔callee field pairs. `field_name` matches caller or callee leaf; `qualified_name` matches caller or callee qualified path.
- `db2.entries`: DB2 writer→reader pairs on shared tables. `field_name` matches any writer/reader host-var name OR its resolved `dataItem.name`. `qualified_name` falls back to comparing the **leaf segment** against `dataItem.name` because DB2 host vars don't carry a full qualified path — the response includes a `notes` entry calling out this fallback.
- `db2.columnPairs`: DB2 cross-program column-level pairings (`writerHostVar → column → readerHostVar`). Matches when `field_name` equals either host-var name.

Returns: `{ query, summary: { deterministicMatches, inferredHighConfidenceMatches, inferredAmbiguousMatches, inferredSemanticMatches, callBoundMatches, db2Matches, db2ColumnPairMatches, familyAvailability: { copybook, callBound, db2 } }, evidence, deterministic: [...], inferredHighConfidence: [...], inferredAmbiguous: [...], inferredSemantic: [...], callBound: { entries: [...] }, db2: { entries: [...], columnPairs: [...] }, notes: [...] }`

`evidence` is the **strongest evidence across all families** (deterministic copybook OR CALL-boundary-deterministic OR DB2 → `strong`/`deterministic`; inferred high-confidence OR CALL-boundary-high OR semantic → `weak`/`inferred`; ambiguous-only or no match → `absent` + `abstain`).

`familyAvailability` flags whether each family branch is present in the artifact at all — useful for distinguishing "no artifact for this family" from "family available but query didn't match it".

`copybook` filter only narrows the copybook-family results; CALL boundary and DB2 entries don't have copybook anchoring and are returned irrespective of that filter (or skipped entirely when `copybook` is set).

**query_type: dataflow_edges** — Queries MOVE/COMPUTE/SQL/CALL dataflow edges for one source file. Pass `field + transitive: true` to follow chains. Requires `path`.
Returns (non-transitive): `{ file, total, edges: [...] }`
Returns (transitive): `{ file, field, direction, transitive, total_fields, total_edges, levels: [...] }`

---

## BATCH

### batch

Execute multiple tool calls in one request.

```json
{
  "operations": "(required) array — [{ tool: string, args?: object }, ...]"
}
```

Supports any combination of tools. Max 50 operations. wiki_rebuild / wiki_admin action:rebuild ops are merged and run once: before the next op that reads the wiki (a search right after the rebuild sees it), or at the end. It is the same full rebuild as a standalone call, contradiction and source-drift indexes included. Failures per-operation do not abort the batch.

Returns: `{ results: [{ tool, result? | error? }], count: N }`
