# agent-wiki tools

<!-- Generated from the tool definitions (src/server.ts) by `agent-wiki tools --markdown`.
     Do not edit: change the definitions, then run `npm run gen:tools`. -->

Every tool, with its arguments. Call one with `agent-wiki call <tool> '<json>'`; the arguments are one JSON object, which can also come from a file (`--args-file <path>`) or from stdin (`-`). `agent-wiki tools` lists the tools of the installed version, and `agent-wiki help <tool>` shows one.

| Tool | What it does |
|---|---|
| [`raw_ingest`](#raw_ingest) | Ingest raw source documents into the knowledge base. |
| [`raw_versions`](#raw_versions) | List all versions of a raw file, sorted by version number, with the latest version marked. |
| [`raw_list`](#raw_list) | List all raw source documents with metadata (path, source URL, download time, hash, size). |
| [`raw_coverage`](#raw_coverage) | Report which raw/ files are not yet referenced by any wiki page. |
| [`raw_read`](#raw_read) | Read a raw source document's content and metadata. |
| [`wiki_read`](#wiki_read) | Read one or more wiki pages. |
| [`wiki_write`](#wiki_write) | Create or update a wiki page. |
| [`wiki_delete`](#wiki_delete) | Delete a wiki page. |
| [`wiki_list`](#wiki_list) | List all wiki pages, optionally filtered by entity type or tag. |
| [`wiki_graph`](#wiki_graph) | Query the [[wikilink]] graph between wiki pages. |
| [`wiki_search`](#wiki_search) | Full-text keyword search across all wiki pages. |
| [`wiki_admin`](#wiki_admin) | Wiki administration and maintenance. |
| [`batch`](#batch) | Execute multiple tool calls in a single request. |
| [`knowledge_ingest`](#knowledge_ingest) | Knowledge ingestion pipeline. |
| [`code_parse`](#code_parse) | Parse a source file from raw/ into structured code knowledge (AST, normalized model, summary). |
| [`code_query`](#code_query) | Query parsed code knowledge. |

## Tools

### raw_ingest

Ingest raw source documents into the knowledge base. Select `mode` to control the ingestion method:
- `add`: Add a local file or content string (immutable, SHA-256 verified). Supports directory imports. Single images (<10MB) returned inline — you MUST immediately call wiki_write to describe them.
- `fetch`: Download a file from a URL into raw/ (arXiv abstract URLs auto-converted to PDF). Single images returned inline — you MUST immediately call wiki_write to describe them.
- `import_confluence`: Recursively import Confluence pages with attachments and hierarchy. Supports both Cloud (`*.atlassian.net/wiki/...`) and Server / Data Center (`{host}/spaces/...`). Defaults to reading the CONFLUENCE_API_TOKEN env var; pass `auth_env` to point at any other variable. Token format accepted: `email:api-token` (Cloud Basic), `Bearer <pat>` (explicit), or a bare PAT (Bearer prefix added automatically).
- `import_jira`: Import a Jira issue with comments, attachments, and linked issues. Supports both Cloud and Server / Data Center; auto-falls-back to REST API v2 on older Server / DC. Defaults to reading the JIRA_API_TOKEN env var; pass `auth_env` to point at any other variable. Token format accepted: `email:api-token` (Cloud Basic), `Bearer <pat>` (explicit), or a bare PAT (Bearer prefix added automatically).
- `refresh`: Fetch raw files again from where they came from (a URL, a Confluence page, a Jira issue): all of them, or those in `paths`. What changed upstream is added as the next version of the file, and the pages written from the earlier version are listed as due for a rewrite; what did not change adds nothing. Importing a page or issue again does the same.

| Argument | Type | Required | Description |
|---|---|---|---|
| `mode` | `add` \| `fetch` \| `import_confluence` \| `import_jira` \| `refresh` | yes | Ingestion mode: add (local file/content), fetch (URL download), import_confluence (Confluence pages), import_jira (Jira issues), refresh (fetch raw files again) |
| `filename` | string |  | [add] Filename in raw/ (e.g. 'paper.pdf'). For directory imports, becomes subdirectory prefix (e.g. 'my-docs'). |
| `content` | string |  | [add] File content as string. Either content or source_path is required. |
| `source_path` | string |  | [add] Absolute path to local file or directory to copy into raw/. If directory, all files imported recursively. Either content or source_path is required. |
| `source_url` | string |  | [add/fetch] Original URL where the document was downloaded from |
| `description` | string |  | [add/fetch] Brief description of what this source contains |
| `tags` | string[] |  | [add/fetch] Tags for categorization |
| `auto_version` | boolean |  | [add] If true and file already exists, create a versioned copy (e.g. report_v2.xlsx) instead of failing. Default: false. |
| `pattern` | string |  | [add] File pattern filter for directory imports (e.g. '*.html', '*.{html,css}'). Ignored for single files. |
| `url` | string |  | [fetch] URL to download from. arXiv abs URLs auto-converted to PDF links. [import_confluence] Confluence page URL. [import_jira] Jira issue URL. |
| `recursive` | boolean |  | [import_confluence] Import child pages recursively (default: false) |
| `depth` | number |  | [import_confluence] Max recursion depth (-1 = unlimited, default: 50 when recursive=true) |
| `auth_env` | string |  | [import_confluence] Auth env var name (default: CONFLUENCE_API_TOKEN). [import_jira] Auth env var name (default: JIRA_API_TOKEN) |
| `include_comments` | boolean |  | [import_jira] Include issue comments (default: true) |
| `include_attachments` | boolean |  | [import_jira] Download attachments (default: true) |
| `include_links` | boolean |  | [import_jira] Import linked issues (default: true) |
| `link_depth` | number |  | [import_jira] Levels of linked issues to follow (default: 1) |
| `paths` | string[] |  | [refresh] Raw files to fetch again, e.g. ['raw/pricing.html'] (any version of each). Default: every file fetched from a URL, Confluence or Jira. |

```bash
agent-wiki call raw_ingest '{"mode":"add"}'
```

### raw_versions

List all versions of a raw file, sorted by version number, with the latest version marked. Given a base filename (e.g. 'report.xlsx'), returns all matching versions (report.xlsx as v1, report_v2.xlsx, report_v3.xlsx, etc.) with metadata and a 'latest' field pointing to the newest file.

| Argument | Type | Required | Description |
|---|---|---|---|
| `filename` | string | yes | Base filename to list versions of (e.g. 'report.xlsx') |

```bash
agent-wiki call raw_versions '{"filename":"..."}'
```

### raw_list

List all raw source documents with metadata (path, source URL, download time, hash, size).

No arguments.

```bash
agent-wiki call raw_list
```

### raw_coverage

Report which raw/ files are not yet referenced by any wiki page. Answers 'what should I compile next?' — returns uncovered files sorted by recency/size, plus overall coverage ratio. Matches frontmatter 'sources' and inline 'raw/...' body references. Parsed artifacts (raw/parsed/) are excluded.

| Argument | Type | Required | Description |
|---|---|---|---|
| `limit` | number |  | Max uncovered entries to return. Default: 50. |
| `sort` | `newest` \| `oldest` \| `largest` |  | Sort order for uncovered entries. Default: 'newest'. |
| `tag` | string |  | Only consider raw files with this tag. |

```bash
agent-wiki call raw_coverage
```

### raw_read

Read a raw source document's content and metadata. Raw files are immutable — this is read-only. Text/SVG files return content as string; document files (PDF, DOCX, XLSX, PPTX) have text extracted automatically; an image is returned inline (<10MB) where the client shows images; other binary files return metadata only. A binary result has `file`, the absolute path of the file: over the CLI, open an image from there.

Pagination by format:
- PDF: use 'pages' for page ranges (e.g. '1-5')
- PPTX: use 'pages' for slide ranges (e.g. '1-10')
- XLSX: use 'sheet' to read a specific sheet; response always includes 'sheet_names'
- DOCX / text: use 'offset' + 'limit' for line-based pagination (default limit: 200)

For large documents, paginate rather than reading all at once.

| Argument | Type | Required | Description |
|---|---|---|---|
| `filename` | string | yes | Filename relative to raw/ (e.g. 'article-yolo.md') |
| `pages` | string |  | Page/slide range (e.g. '1-5', '3', '1-3,7-10'). Applies to PDF and PPTX. Omit to read all. |
| `sheet` | string |  | Sheet name for XLSX files. Omit to read all sheets (response always includes sheet_names list). |
| `offset` | number |  | Line offset for paginating text/DOCX files. Default: 0. |
| `limit` | number |  | Max lines to return for text/DOCX pagination. Default: 200, max: 500. |

```bash
agent-wiki call raw_read '{"filename":"..."}'
```

### wiki_read

Read one or more wiki pages. Single page: pass `page`. Multiple pages: pass `pages` array — reads all in one request, saving N-1 round trips. RECOMMENDED WORKFLOW: (1) call without 'section' to get the TOC for large pages, (2) use wiki_search 'section' field to jump directly to the relevant heading, (3) call with 'section' to read only that part. Large pages without 'section' are truncated at 200 lines — check 'truncated' and 'toc' in the response.

| Argument | Type | Required | Description |
|---|---|---|---|
| `page` | string |  | Page path relative to wiki/ (e.g. 'concept-gil.md'). Use for single-page reads. |
| `pages` | string[] |  | Array of page paths for multi-page reads. Returns an array of results in one request. |
| `section` | string |  | Heading to read (e.g. '## Installation'). Case-insensitive partial match. Returns that section and its sub-sections only. Use the 'section' field from wiki_search results to navigate directly. |
| `offset` | number |  | First line to return, 0-indexed (default: 0). Fallback for line-based paging when section navigation is insufficient. |
| `limit` | number |  | Max lines to return (default: 200, max: 500). |

```bash
agent-wiki call wiki_read
```

### wiki_write

Create or update a wiki page. Content should include YAML frontmatter (title, type, tags, sources) and Markdown body. Timestamps (created/updated) are auto-managed. Auto-routes root-level pages to matching topic subdirectories (via frontmatter `topic` field or tag matching). Auto-links: scans body for mentions of existing page titles and injects [[slug|text]] links automatically (skips code blocks, existing links, URLs). Wiki pages are MUTABLE — they represent compiled knowledge that improves over time. Set `return_content: true` to include the final written content in the response — eliminates the follow-up wiki_read call in write-then-reference workflows. When the page states a date, number, required version, negation or frontmatter value that a related page (shared tag or link) states differently, or a recorded dispute names it, the response lists them in `possible_conflicts` with both excerpts. The page is also compared with the raw files it cites: what it states otherwise than a source is listed in `source_mismatches`, and a year, measured number or required version that none of its sources contains in `not_in_sources`. The write is never refused for either.

| Argument | Type | Required | Description |
|---|---|---|---|
| `page` | string | yes | Page path relative to wiki/ |
| `content` | string | yes | Full page content including YAML frontmatter and Markdown body |
| `source` | string |  | Provenance — why this write is happening |
| `actor` | string |  | Who is writing, as an OKF actor: <producer>/<version> for an agent (e.g. my-agent/gpt-5), human:<id> for a person. Recorded in the page's generated.by when the content changes. Default: agent-wiki/<version>. |
| `return_content` | boolean |  | If true, include the final written content in the response. Eliminates a follow-up wiki_read call. Default: false. |

```bash
agent-wiki call wiki_write '{"page":"...","content":"..."}'
```

### wiki_delete

Delete a wiki page. Cannot delete system pages (index.md, log.md, timeline.md).

| Argument | Type | Required | Description |
|---|---|---|---|
| `page` | string | yes | Page path relative to wiki/ |

```bash
agent-wiki call wiki_delete '{"page":"..."}'
```

### wiki_list

List all wiki pages, optionally filtered by entity type or tag.

| Argument | Type | Required | Description |
|---|---|---|---|
| `type` | string |  | Filter by entity type (person, concept, event, artifact, code, comparison, summary, how-to, note, synthesis) |
| `tag` | string |  | Filter by tag |

```bash
agent-wiki call wiki_list
```

### wiki_graph

Query the [[wikilink]] graph between wiki pages. Select `query_type`:
- `backlinks`: pages that link to `page`, each with the line the link sits on.
- `neighbors`: pages within `depth` hops of `page`, following links in both directions.
- `orphans`: pages that no other page links to.
- `broken_links`: [[links]] whose target is no page, and bare links whose name several pages share.
- `shortest_path`: the shortest chain of links between `from` and `to`, depth-capped.
Read-only; the graph is rebuilt from the pages on every call. Each response carries an evidence envelope: a direct link is strong, a path or neighbourhood over 2+ hops is weak (a chain of links does not show the ends are related), and an empty result or a search that hit the depth cap abstains.

| Argument | Type | Required | Description |
|---|---|---|---|
| `query_type` | `backlinks` \| `neighbors` \| `orphans` \| `broken_links` \| `shortest_path` | yes | Query type: backlinks, neighbors, orphans, broken_links, or shortest_path |
| `page` | string |  | [backlinks, neighbors] Page path or slug, e.g. 'concept-gil', 'concept-gil.md' or 'topic/foo' |
| `depth` | number |  | [neighbors] How many hops to follow (default 1, max 3) |
| `from` | string |  | [shortest_path] Page path or slug to start from |
| `to` | string |  | [shortest_path] Page path or slug to reach |
| `max_depth` | number |  | [shortest_path] Longest path to look for, in hops (default 6, max 10). When the cap stops the search the response abstains. |
| `directed` | boolean |  | [shortest_path] true: follow links only from a page to the pages it links to. Default false: follow links both ways. |
| `include_system` | boolean |  | [neighbors, shortest_path] Also walk through system pages (index.md, log.md, timeline.md, */index.md). Default false: they link to almost every page and would connect everything. |
| `limit` | number |  | [backlinks, neighbors, orphans, broken_links] Maximum rows returned (default 100, max 500); `truncated` says when more exist |

```bash
agent-wiki call wiki_graph '{"query_type":"backlinks"}'
```

### wiki_search

Full-text keyword search across all wiki pages. Returns paths, scores, and snippets sorted by relevance. Uses BM25 by default; switches to hybrid BM25+vector re-ranking when `search.hybrid: true` is set in .agent-wiki.yaml (requires wiki_admin action:rebuild to build the vector index first). Set include_content=true for simple inline content (with optional inline_budget cap). Set read_top_n to additionally read the top N unique matching pages (deduplicated) — enables combined search+read in one call; returns a `pages` array with full content and `nextReads` for unread matches. Use `type` or `tags` to narrow results without a separate wiki_list call. When no results are found, returns a `knowledge_gap` field with a suggested page slug, title, type, and tags — use it to decide what to create with wiki_write.

| Argument | Type | Required | Description |
|---|---|---|---|
| `query` | string | yes | Search query (keywords) |
| `limit` | number |  | Max results (default: 10) |
| `type` | string |  | Filter results to a specific entity type (person, concept, event, artifact, code, comparison, summary, how-to, note, synthesis). Applied after BM25 ranking. |
| `tags` | string[] |  | Filter results to pages that have at least one of these tags. Applied after BM25 ranking. |
| `include_content` | boolean |  | If true, include page content inline in results. When a section matched, returns that section; otherwise returns first 200 lines. Saves a follow-up batch read. Default: false. |
| `inline_budget` | number |  | Max total characters of inlined content across all results (only with include_content=true). Greedy — top-scoring results get content first; lower-scoring ones fall back to snippet-only when budget is exhausted. Omit for no limit. |
| `min_trust` | `machine-confirmed` \| `human-reviewed` |  | The OKF trust tier the answer needs (default: unset, trust does not affect confidence). When the top cited page is below it, evidence.confidence drops from strong to weak and the rationale says which tier the page has. Reviews are recorded with wiki_admin action:verify. |
| `read_top_n` | number |  | How many unique top-scoring pages to read in full (default: unset). When set, activates combined search+read mode: deduplicates search hits, reads up to N unique pages, and returns a `pages` array alongside `results`. Max: 10. |
| `section` | string |  | Section heading filter applied to all page reads when read_top_n is set (e.g. '## Installation'). Case-insensitive partial match. |
| `per_page_limit` | number |  | Max lines per page when read_top_n is set (default: 200, max: 500). Pages exceeding this are truncated with metadata. |
| `include_toc` | boolean |  | Include table of contents for truncated pages when read_top_n is set (default: false). |

```bash
agent-wiki call wiki_search '{"query":"..."}'
```

### wiki_admin

Wiki administration and maintenance. Select `action` to control behavior:
- `init`: Initialize a new knowledge base — creates wiki/, raw/, schemas/ directories and default templates.
- `config`: Show current workspace configuration: directories, lint settings, search settings, entity templates.
- `format-check`: Validate the agent-wiki package manifest (`agent-wiki.yaml`), package inventory, and conformance findings against package profile v0.1. This is agent-wiki's own format, not upstream Open Knowledge Format conformance.
- `rebuild`: Rebuild index.md, timeline.md, code knowledge graphs, and optionally the vector index (when search.hybrid is enabled). Set evidence_report=true to also regenerate the evidence report and persist it to wiki/evidence-report.md as part of the rebuild. Set okf_report=true to persist evidence/okf-report.json.
- `lint`: Run comprehensive health checks: contradictions, orphan pages, broken links, raw file integrity (SHA-256), synthesis page integrity. Set apply_fixes=true to auto-repair fixable issues.
- `evidence-report`: Aggregate evidence-first telemetry into a corpus-level Markdown report (source coverage, lineage diagnostics, 4-week write trend, Phase 2b readiness gates). Set write=true to also persist the report to wiki/evidence-report.md.
- `reconcile`: Settle a contradiction between two pages. With `page_a` and `page_b` only, returns both claims with each page's sources so you can judge. Add `winner` (one of the two pages) to write a reconciliation page that records the decision and marks the other claim superseded; search then stops flagging that claim. Nothing is decided for you, neither page is edited, and the result is always `inferred`.
- `dispute`: Record that two pages disagree when lint does not see it ("keeps its index in Postgres" against "keeps its index in S3"). Give `page_a`, `page_b`, `excerpt_a` and `excerpt_b` (each copied word for word from its page), `by` (an OKF actor) and optionally `claim` and `note`. It then counts like a detected contradiction: search lowers confidence, the worklist lists it, `reconcile` settles it. It closes by itself when either passage changes; `withdraw: true` withdraws one recorded by mistake.
- `dispute-candidates`: Pairs of passages from related pages that are likely to be about the same thing, for you to judge: lint finds only the disagreements its patterns know. Each pair has both passages in full, its `id`, and the words they share; best first, `limit` pairs (default 10), optionally only those with `page`. Nothing is judged for you. If a pair disagrees, record it with `dispute`; if not, pass its id in `no_conflict` with `by`, and it is not proposed again until one of its passages changes.
- `worklist`: What needs attention, most urgent first: pages to rewrite because a cited source changed, pairs of pages to reconcile, reviews that lapsed, code files to parse (with a language plugin on), raw files no page cites. Each item says why and what to do. Filter with `kind`, cap with `limit`.
- `status`: The state of the workspace in one answer: pages and how many cite sources, raw files and how many are cited, what is due by kind, when lint last ran, the version. Start here in an unfamiliar workspace.
- `verify`: Record that `by` (an OKF actor such as human:ana) checked `page` against its sources.
- `export`: Write the wiki as an OKF v0.3 bundle to `out`.
- `import`: Import an Open Knowledge Format (OKF) v0.3 bundle from `path` (a directory or a .zip) into wiki/. The bundle is checked first and refused, with the rule it breaks, when it is not conformant; nothing is converted. Refuses to replace existing files unless `overwrite` is true. Set `dry_run` to check and list what would be copied without writing.

| Argument | Type | Required | Description |
|---|---|---|---|
| `action` | `init` \| `config` \| `format-check` \| `rebuild` \| `lint` \| `evidence-report` \| `reconcile` \| `dispute` \| `dispute-candidates` \| `import` \| `export` \| `verify` \| `worklist` \| `status` | yes | Administration action to perform |
| `path` | string |  | [init] Config root — where .agent-wiki.yaml is created (default: current directory). [import] Directory or .zip archive that holds the OKF bundle, on the machine the server runs on. |
| `workspace` | string |  | [init] Separate workspace directory for wiki/, raw/, schemas/. If omitted, data goes in path. |
| `apply_fixes` | boolean |  | [lint] If true, automatically fix auto-fixable issues (missing frontmatter → inject title/type/tags). Default: false. |
| `write` | boolean |  | [evidence-report] If true, persist the report to wiki/evidence-report.md in addition to returning it. Default: false. |
| `evidence_report` | boolean |  | [rebuild] If true, also regenerate the evidence report and persist it to wiki/evidence-report.md as part of the rebuild. Useful for keeping the dashboard fresh without a separate evidence-report call. Default: false. |
| `okf_report` | boolean |  | [rebuild] If true, regenerate the agent-wiki package inventory/conformance report and persist it to evidence/okf-report.json. Default: false. |
| `format` | `okf` |  | [import, export] Bundle format. Only okf (Open Knowledge Format v0.3) is supported. Default: okf. |
| `out` | string |  | [export] Directory on the server's machine to write the bundle to. Must be empty or not exist, unless overwrite is set. |
| `overwrite` | boolean |  | [import] Replace files that already exist in wiki/. [export] Replace an earlier export in the output directory. Default: false, the operation is refused instead. |
| `dry_run` | boolean |  | [import] Check the bundle and report what would be imported without writing anything. Default: false. |
| `kind` | `rewrite` \| `reconcile` \| `review` \| `parse` \| `ingest` |  | [worklist] Only items of this kind. Default: all, most urgent first. |
| `limit` | number |  | [worklist] Max items to return. Default: 50. [dispute-candidates] Max pairs to return. Default: 10, at most 50. |
| `page` | string |  | [verify] The page that was reviewed, relative to wiki/. [dispute-candidates] Only pairs with this page. |
| `by` | string |  | [verify, dispute, dispute-candidates] Who confirmed the page against its sources, who records the dispute, or who judged the pairs in no_conflict, as an OKF actor: human:<id> for a person, process:<id> for an automated check, <producer>/<version> for an agent. Only human: gives the human-reviewed tier. |
| `page_a` | string |  | [reconcile, dispute] First page of the contradicting pair, relative to wiki/ |
| `page_b` | string |  | [reconcile, dispute] Second page of the contradicting pair, relative to wiki/ |
| `excerpt_a` | string |  | [dispute] The passage of page_a that the other page contradicts, copied word for word |
| `excerpt_b` | string |  | [dispute] The passage of page_b that contradicts it, copied word for word |
| `claim` | string |  | [dispute] A short label for what is disputed, e.g. "owner". Default: "recorded dispute". One dispute per pair and claim; recording the same again replaces it. |
| `withdraw` | boolean |  | [dispute] Withdraw the dispute between page_a and page_b about claim, when it was recorded by mistake. The dispute page stays, marked withdrawn. |
| `winner` | string |  | [reconcile] Which of the two pages holds the claim you judge correct. Omit to only see both claims and their sources. |
| `note` | string |  | [reconcile, dispute, dispute-candidates] Why that page wins, recorded in the reconciliation page; why the pages disagree, recorded in the dispute page; or why the pairs in no_conflict do not. |
| `no_conflict` | string[] |  | [dispute-candidates] Ids of pairs you judged not to disagree, as a previous call returned them; needs by. They are not proposed again until one of their passages changes. |
| `max_chars` | number |  | [dispute-candidates] Longest passage returned, in characters; a longer one is cut at a sentence and marked truncated. Default: 1000. |

```bash
agent-wiki call wiki_admin '{"action":"init"}'
```

### batch

Execute multiple tool calls in a single request. Reduces tool-call count for LLM subscriptions that bill per-request (e.g. GitHub Copilot). Supports ANY combination of tools — e.g. read 5 wiki pages, write 3 pages, add 2 raw files, search, all in one call. Writes rebuild the wiki index once at the end, not per write; rebuild ops are merged and run before the next op that reads, so a search after one sees it. Each operation is independent — one failure does not abort the batch. Nested batch calls are not allowed.

| Argument | Type | Required | Description |
|---|---|---|---|
| `operations` | object[] | yes | Array of operations to execute sequentially |

```bash
agent-wiki call batch '{"operations":[...]}'
```

### knowledge_ingest

Knowledge ingestion pipeline. Select `mode` to control behavior:
- `batch`: Batch import, extract, chunk, and pack source documents into digest packs. Scans a directory (or single file), imports to raw/, extracts text with structural provenance (per-page PDF, per-sheet XLSX, per-slide PPTX), chunks into fixed-line segments, then packs into markdown digest packs under raw/digest-packs/{topic}/. Files already in raw/ are skipped.
- `digest_write`: Write LLM-generated digest summaries to wiki with structured provenance. Creates or updates one or more wiki pages from digested content, linking back to source raw files and digest packs. Index is rebuilt once at the end. Each page gets auto-classified, auto-routed, and timestamped.

| Argument | Type | Required | Description |
|---|---|---|---|
| `mode` | `batch` \| `digest_write` | yes | Ingestion mode: batch (import and pack source documents) or digest_write (write LLM summaries to wiki) |
| `source_path` | string |  | [batch] Absolute path to a directory or single file to ingest |
| `pattern` | string |  | [batch] Glob filter when source_path is a directory (e.g. '*.pdf', '*.{xlsx,docx}') |
| `maxFiles` | number |  | [batch] Maximum files to process (default: 100, max: 1000) |
| `topic` | string |  | [batch] Topic name for organizing digest packs (default: 'general') |
| `chunkLines` | number |  | [batch] Maximum lines per chunk (default: 100) |
| `packLines` | number |  | [batch] Maximum lines per digest pack (default: 500) |
| `continueOnError` | boolean |  | [batch] Continue processing on individual file errors (default: true) |
| `pages` | object[] |  | [digest_write] Array of wiki pages to write |

```bash
agent-wiki call knowledge_ingest '{"mode":"batch"}'
```

## Code tools

These come with a language plugin. A knowledge base lists them only when it turns one on: `plugins: [cobol, jcl]` in `.agent-wiki.yaml`, or `AGENT_WIKI_PLUGINS=cobol,jcl`.

### code_parse

Parse a source file from raw/ into structured code knowledge (AST, normalized model, summary). This workspace's language plugins read COBOL (.cbl, .cob, .cpy) and JCL (.jcl, .proc, .prc). Persists artifacts under raw/parsed/<language>/ and writes wiki pages for what it parses. Optionally traces all references to a variable.

| Argument | Type | Required | Description |
|---|---|---|---|
| `path` | string | yes | Path to source file in raw/ (e.g. 'PAYROLL.cbl') |
| `trace_variable` | string |  | Optional: variable name to trace (e.g. 'WS-TOTAL-SALARY') |

```bash
agent-wiki call code_parse '{"path":"..."}'
```

### code_query

Query parsed code knowledge. Select `query_type` to control behavior:
- `trace_variable`: Trace all references to a variable in a parsed source file — shows where it is read, written, or passed, grouped by section/paragraph.
- `impact`: Query the compiled knowledge graph for downstream impact — returns affected programs, copybooks, or datasets grouped by dependency depth, with evidence and uncertainty markers.
- `procedure_flow`: Query parsed procedure/section PERFORM flow for one source file — returns section-level and paragraph-level flow, optionally focused on one procedure.
- `dataflow_edges`: Query field-level dataflow edges — MOVE/COMPUTE/ADD assignment, EXEC SQL host-variable, and CALL USING parameter edges. Filter by `from`/`to`, or set `field`+`transitive: true` to follow chains across the full graph.
- `field_lineage`: Query compiled field-lineage artifacts — returns deterministic and inferred matches for one field, optionally narrowed to a copybook or qualified name.

| Argument | Type | Required | Description |
|---|---|---|---|
| `query_type` | `trace_variable` \| `impact` \| `procedure_flow` \| `dataflow_edges` \| `field_lineage` | yes | Query type: trace_variable, impact, procedure_flow, dataflow_edges, field_lineage |
| `path` | string |  | [trace_variable/procedure_flow/dataflow_edges] Path to source file in raw/ (e.g. 'PAYROLL.cbl') |
| `variable` | string |  | [trace_variable] Variable name to trace (e.g. 'WS-TOTAL-SALARY') |
| `node_id` | string |  | [impact] Canonical node ID or logical name (e.g. 'copybook:DATE-UTILS' or 'DATE-UTILS') |
| `kind` | string |  | [impact] Optional node kind: program, copybook, dataset, job, or step |
| `max_depth` | number |  | [impact/dataflow_edges] Maximum traversal depth (default: 10) |
| `language` | string |  | [impact/field_lineage] Language plugin whose compiled artifacts to read: 'cobol' or 'jcl'. Impact without it reads every parsed language's graph together, so a program's impact reaches the steps and jobs that run it; a plugin's own query type is answered by the plugin that has it |
| `procedure` | string |  | [procedure_flow] Optional procedure/section/paragraph name to focus traversal from (e.g. 'A100-INIT') |
| `procedure_kind` | string |  | [procedure_flow] Optional procedure kind filter: section or paragraph |
| `from` | string |  | [dataflow_edges] Filter: only edges whose source field matches (e.g. 'EMP-SALARY') |
| `to` | string |  | [dataflow_edges] Filter: only edges whose target field matches (e.g. 'WS-TOTAL-SALARY') |
| `field` | string |  | [dataflow_edges] Starting field for transitive traversal (requires transitive: true) |
| `transitive` | boolean |  | [dataflow_edges] Follow edges transitively from `field` (default: false) |
| `direction` | `downstream` \| `upstream` \| `both` |  | [dataflow_edges] Traversal direction when transitive: true — downstream (default), upstream, or both |
| `field_name` | string |  | [field_lineage] Field name to query (e.g. 'CUSTOMER-ID') |
| `qualified_name` | string |  | [field_lineage] Optional qualified field path (e.g. 'CUSTOMER-REC.CUSTOMER-ID') |
| `copybook` | string |  | [field_lineage] Optional copybook canonical id or logical name (e.g. 'copybook:CUSTOMER-A' or 'CUSTOMER-A') |

```bash
agent-wiki call code_query '{"query_type":"trace_variable"}'
```
