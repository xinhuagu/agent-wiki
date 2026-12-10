# MCP Tools Reference

agent-wiki exposes 15 public tools through the Model Context Protocol. Five of them cover most work; the reference for all of them follows. Two, `code_parse` and `code_query`, are listed only in a workspace that uses a language plugin (`plugins` in `.agent-wiki.yaml`, see [Configuration](configuration.md#plugins)).

## The five tools you need

| To | Call | |
|----|------|---|
| Put material in | `raw_ingest` | `{"mode":"add","filename":"runbook.md","source_path":"/path/to/runbook.md"}`, or `"mode":"fetch"` with a `url`. Files in `raw/` are never changed afterwards. |
| Read it | `raw_read` | `{"filename":"runbook.md"}`. PDF, DOCX, XLSX and PPTX come back as text; long documents page with `pages`, `sheet` or `offset`. |
| Write what it says | `wiki_write` | `{"page":"upload-size-limit.md","content":"---\ntitle: …\nsources: [raw/runbook.md]\n---\n…"}`. List the raw files in `sources`: the page is sealed against them. The result names any related page that says otherwise (`possible_conflicts`). |
| Ask | `wiki_search` | `{"query":"upload size limit","read_top_n":3}` returns the best pages with their text, and `evidence` says how far to trust the answer: `weak` when the pages disagree or a source has moved on, `abstain` when nothing matches. |
| See what is due | `wiki_admin` | `{"action":"worklist"}` lists, most urgent first, pages to rewrite because a source changed, pairs of pages to reconcile, reviews that lapsed, code files to parse, and raw files nobody has read. Each item says what to do. |

To see these on real content first, run `agent-wiki init demo --demo` and follow the [README](../README.md#try-it-in-two-minutes).

**Only these.** With `tools: core` in `.agent-wiki.yaml` (or `AGENT_WIKI_TOOLS=core` in the server's environment), the MCP server lists these five and `wiki_read`, and `wiki_admin` with six actions: `worklist`, `status`, `lint`, `verify`, `reconcile` and `dispute`. Fewer tools in the list means fewer wrong choices and a shorter prompt for the agent. A call to anything else is refused with a message that names the setting. The default, `tools: all`, lists everything below, and the `agent-wiki` CLI is never limited.

## Raw Layer — Immutable Sources

| Tool | Description |
|------|-------------|
| `raw_ingest` | Unified raw ingestion tool. Select `mode`: `add` (content/local file/directory), `fetch` (download from URL; private addresses, size and time are limited, see [Configuration](configuration.md#security)), `import_confluence`, `import_jira`, or `refresh` (fetch those again, see [Source drift](#source-drift)). Preserves immutable raw semantics with `.meta.yaml` sidecars. |
| `raw_list` | List all raw documents with metadata (path, source URL, hash, size) |
| `raw_coverage` | Report which raw files have not yet been referenced by any wiki page. Answers "what should I compile next?" Returns coverage ratio + an uncovered list (sortable by `newest`/`oldest`/`largest`, filterable by tag). Matches frontmatter `sources` and inline `raw/...` body references; excludes `raw/parsed/` artifacts. |
| `raw_read` | Read a raw document — text/SVG return content; PDF/DOCX/XLSX/PPTX extracted automatically; images returned inline (<10MB); other binary return metadata only. A binary result has `file`, the file's absolute path: over the CLI, which prints no image, open it from there. Supports pagination to bypass the 10K char default truncation: `pages` for PDF/PPTX ranges, `sheet` for a specific XLSX sheet, `offset`+`limit` for line-based reading of DOCX and text files. Paginated responses include metadata (`total_pages`, `sheet_names`, `total_lines`, etc.) for follow-up reads. |
| `raw_versions` | List all versions of a file with metadata, returns latest version |

## Wiki Layer — Compiled Knowledge

| Tool | Description |
|------|-------------|
| `wiki_read` | Read a page (frontmatter + Markdown). Pass `pages: [...]` to read multiple pages in one request — saves N-1 round trips vs individual reads. |
| `wiki_write` | Create or update a page (auto-timestamps, auto-classify, auto-route to nested dirs, auto-link). Triggers index rebuild. Pass `return_content: true` to get the final page content back — eliminates a follow-up `wiki_read`. Response includes `autoLinked` count, and `possible_conflicts` when the page disagrees with a related page ([Contradictions](#contradictions)). Refuses the root `log.md`, which agent-wiki only appends to. |
| `wiki_delete` | Delete a page. Refuses system pages, however the path is spelled. Triggers index rebuild — stale indexes and empty dirs are cleaned up. |
| `wiki_list` | List pages, filter by entity type or tag |
| `wiki_graph` | Query the `[[wikilink]]` graph between pages. Select `query_type`: `backlinks`, `neighbors`, `orphans`, `broken_links`, or `shortest_path`. Read-only; built from the pages on every call. See [`wiki_graph` query types](#wiki_graph-query-types). |
| `wiki_search` | Full-text search with BM25 scoring, synonym expansion, fuzzy matching, and CJK support. Use `type` or `tags` to filter without a separate `wiki_list` call. Optional hybrid BM25+vector mode: enable `search.hybrid: true` in `.agent-wiki.yaml`, then run `wiki_admin` with `action: "rebuild"` to embed all pages. Returns `knowledge_gap` when no results found — includes suggested page slug, title, type, and tags for `wiki_write`. |
| `wiki_admin` | Unified wiki maintenance tool. Select `action`: `init` (refuses a knowledge base that is there already), `config`, `format-check`, `rebuild`, `lint`, `evidence-report`, `reconcile`, `dispute`, `dispute-candidates`, `import`, `export`, `verify`, `worklist`, or `status`. `status` gives the state of the workspace in one answer: pages by what they rest on (as in the evidence report), raw files and how many are cited (as in `raw_coverage`), what is due by kind (as in the worklist), the last lint from the log, and the version; `format-check` validates the agent-wiki package manifest (`agent-wiki.yaml`), package inventory, and conformance findings; `rebuild` regenerates indexes/timeline and search vectors, and can persist `wiki/evidence-report.md` or `evidence/okf-report.json`; `lint` runs health checks and optional auto-fixes; `evidence-report` aggregates evidence-first telemetry into a corpus-level Markdown summary (see [Evidence-first surface](#evidence-first-surface) below). |

### `wiki_graph` query types

| Query Type | Arguments | Returns |
|------------|-----------|---------|
| `backlinks` | `page`, `limit?` | Pages that link to `page`, each with the link as written and the line it sits on. |
| `neighbors` | `page`, `depth?` (default 1, max 3), `include_system?`, `limit?` | Pages within `depth` hops, following links both ways, with hop count, direction and the page they were reached through. |
| `orphans` | `limit?` | Pages no other page links to. System pages are not reported, but a link from one counts (the same rule `wiki_admin` `lint` uses). |
| `broken_links` | `limit?` | `[[links]]` whose target is no page, plus bare links whose name several pages share (`ambiguous_links`, with the candidates). |
| `shortest_path` | `from`, `to`, `max_depth?` (default 6, max 10), `directed?`, `include_system?` | The shortest chain of links between two pages, with the link behind every step. |

`page`, `from` and `to` take a path or a slug: `concept-gil`, `concept-gil.md`, `topic/foo`, or a bare name when only one page has it.

`neighbors` and `shortest_path` leave system pages (`index.md`, `log.md`, `timeline.md`, `*/index.md`) out of the walk unless `include_system: true`: the generated index links to every page, so with it every pair of pages is two hops apart.

Link resolution follows `graph-viewer`: an exact path first, then a unique basename. Each page pair counts once and self-links are dropped.

## Code Analysis — Language Plugins

Listed only when the workspace uses a language plugin (`plugins: [cobol, jcl]`); without one, a call says which plugin reads the file and how to turn it on. The descriptions below are for the two plugins this version ships. See the [COBOL case study](case-studies/cobol-batch.md) for a walkthrough.

| Tool | Description |
|------|-------------|
| `code_parse` | Parse a source file from raw/ into structured code knowledge (AST, normalized model, summary). Generates wiki pages automatically. COBOL (.cbl, .cob, .cpy) — extracts CALL/PERFORM/COPY structure, data items including LINKAGE SECTION, FILE-CONTROL `SELECT ... ASSIGN`, EXEC SQL/CICS references, file access modes, and CALL USING positional arguments; each parse refreshes three cross-file lineage families (shared-copybook fields, CALL boundary flow, DB2 table flow) and the cross-file knowledge graph. JCL (.jcl, .proc, .prc) — jobs, steps, DD statements and datasets, with symbols substituted and PROCs and INCLUDE members expanded across the parsed files; each parse rebuilds the JCL graph and the job, PROC and batch-flow pages, and a COBOL parse rebuilds them too, since they link to the programs. Graphs and lineage are built from the newest parsed version of each file (`name_v2.ext` after `name.ext`), and parsing an older version again writes none of its pages (`newerVersion` in the result). Optionally traces a variable. |
| `code_query` | Unified code query tool. Select `query_type`: `trace_variable`, `impact`, `procedure_flow` or `dataflow_edges` for any plugin, and the query types a plugin adds (`field_lineage` with `cobol`). This is the main query surface over parsed and compiled code artifacts. |

### `code_query` query types

| Query Type | Description |
|------------|-------------|
| `trace_variable` | Trace all references to a variable across one parsed source file, grouped by section/paragraph. |
| `impact` | Query the compiled knowledge graph for downstream impact. Returns affected nodes grouped by dependency depth, with evidence and unresolved/lower-confidence markers. Without `language`, the COBOL and JCL graphs are read together: a copybook reaches the programs that copy it, the steps that run them (`step:JOB.STEP`) and their jobs (`job:JOB`); a dataset (`dataset:PROD.PAYROLL.MASTER`; a temporary one is `dataset:&&NAME@JOB`) reaches the steps whose DD names it, their jobs, and the programs whose `SELECT ... ASSIGN TO` matches that DD. `language: cobol` or `jcl` reads one graph. |
| `procedure_flow` | Query PERFORM flow inside one parsed source file. Returns section-level and paragraph-level flow, plus optional focused traversal from one procedure. |
| `field_lineage` | (`cobol` plugin) Query compiled field-lineage artifacts. Returns matches across **every lineage family** the artifact carries: deterministic shared-copybook reuse, inferred cross-copybook candidates (high-confidence / ambiguous / semantic-inferred), CALL boundary field flow (caller USING ↔ callee LINKAGE), and DB2 cross-program data flow (writer/reader pairs with host variables, plus column-level `writerHostVar → column → readerHostVar` pairings). The response surfaces per-family arrays + counters + a `familyAvailability` map distinguishing "no artifact for family" from "family available but no match". The top-level `evidence` envelope is computed across all families — a CALL boundary or DB2 deterministic match alone is enough to ship `strong`/`deterministic`. DB2 `qualified_name` matching falls back to comparing the leaf segment against `dataItem.name`; the response includes a `notes` entry calling out the limitation. |
| `dataflow_edges` | Query field-level dataflow edges from a parsed source file: `MOVE`/`COMPUTE`/`ADD` assignment, `EXEC SQL` host-variable, and `CALL USING` parameter edges. Filter with `from`/`to`, or set `field` + `transitive: true` to follow chains across the full graph (bounded by `max_depth`, default 10; `direction`: `downstream` / `upstream` / `both`). |

## Orchestration

| Tool | Description |
|------|-------------|
| `knowledge_ingest` | Unified knowledge ingestion tool. Select `mode`: `batch` (scan/chunk/source-pack ingest) or `digest_write` (materialize digest items into wiki pages). |
| `batch` | Execute multiple tool calls in one round trip. Writes and parses defer their index and graph rebuilds to the end. Rebuild ops (`wiki_admin action:rebuild`) are merged and run once, before the next op that reads the wiki or at the end, and do the same full rebuild a standalone call does, so search after it reports the same evidence. |

The code analysis system is plugin-based with a language-agnostic `NormalizedCodeModel`. See [`code-analysis-plugins.md`](code-analysis-plugins.md) for the full pipeline diagram and the `CodeAnalysisPlugin` interface used to add new languages.

```
raw/PAYROLL.cbl
  → code_parse
    → raw/parsed/cobol/PAYROLL.ast.json        (language-specific AST)
    → raw/parsed/cobol/PAYROLL.normalized.json  (language-agnostic model)
    → raw/parsed/cobol/PAYROLL.summary.json     (summary statistics)
    → raw/parsed/cobol/PAYROLL.model.json       (COBOL-specific model)
    → wiki/cobol/programs/payroll.md             (auto-generated wiki page)
    → wiki/cobol/call-graph.md                   (aggregate call graph)

raw/PAYJOB01.jcl
  → code_parse
    → raw/parsed/jcl/PAYJOB01.jcl.model.json     (statements, jobs, steps, DDs)
    → raw/parsed/jcl/knowledge-graph.json        (jobs, steps, programs, datasets)
    → wiki/jcl/jobs/payjob01.md                  (steps, programs, datasets, PROC expansion)
    → wiki/jcl/batch-flow.md                     (every job; datasets passed between jobs)
```

### Normalized Code Model

All language plugins emit a common `NormalizedCodeModel`:

| Field | Description |
|-------|-------------|
| `units` | Programs, classes, modules, copybooks |
| `procedures` | Functions, methods, paragraphs, sections |
| `symbols` | Variables, fields, constants, parameters |
| `relations` | Calls, performs, includes, imports |
| `diagnostics` | Warnings and errors from parsing |

### Removed Tools

These tools were consolidated into other tools and are no longer part of the default public MCP surface:

| Former Tool | Replacement |
|-------------|-------------|
| `raw_verify` | `wiki_admin` with `action: "lint"` — includes SHA-256 integrity checks |
| `wiki_log` | `wiki_read("log.md")` — read the log page directly |
| `wiki_classify` | `wiki_write` — auto-classifies internally when no type is specified |
| `wiki_synthesize` | Agent calls `wiki_read` on multiple pages directly |
| `wiki_schemas` | `wiki_admin` with `action: "config"` — returns entity templates alongside configuration |
| `wiki_rebuild_index` / `wiki_rebuild_timeline` | `wiki_admin` with `action: "rebuild"` — single tool rebuilds both |
| `raw_add` / `raw_fetch` / `raw_import_confluence` / `raw_import_jira` | `raw_ingest` with `mode` |
| `wiki_init` / `wiki_config` / `wiki_rebuild` / `wiki_lint` | `wiki_admin` with `action` |
| `code_trace_variable` / `code_impact` | `code_query` with `query_type` |
| `knowledge_ingest_batch` / `knowledge_digest_write` | `knowledge_ingest` with `mode` |

## Package Profile Checks

`wiki_admin` with `action: "format-check"` validates the agent-wiki package
profile. It checks `agent-wiki.yaml` at the package root, validates the
manifest against profile v0.1 rules, inventories raw/wiki/schema/index/evidence
surfaces, and emits conformance findings.

This is agent-wiki's own format (earlier called "OKF v0.1"; file and argument
names still carry `okf`). It does not check conformance with the upstream Open
Knowledge Format; see [`okf-compat-plan.md`](okf-compat-plan.md).

```bash
agent-wiki call wiki_admin '{"action":"format-check"}'
```

The response is a structured report with `ok`, `issues`, `manifestPath`,
`packageRoot`, `checked`, `inventory`, and `conformance` fields. Missing or
invalid manifests return `ok: false` with actionable issues; workspaces without
a manifest still run normally.

To persist the same package inventory/conformance report as a portable artifact:

```bash
agent-wiki call wiki_admin '{"action":"rebuild","okf_report":true}'
```

This writes `evidence/okf-report.json`. The report includes raw integrity and
coverage counts, wiki page classes, schema files, generated system pages,
optional cache presence, evidence report presence, and local telemetry-log
presence.

`agent-wiki.yaml` is the portable package manifest. `.agent-wiki.yaml` remains
runtime/operator config for workspace paths, security settings, search tuning,
and local plugin options.

## Directory Structure & Auto-Generated Indexes

Pages can be organized into nested directories. `wiki_admin` with `action: "rebuild"` (and every `wiki_write`/`wiki_delete`) automatically generates `index.md` at each directory level.

```
wiki/
  index.md              ← top-level hub (auto-generated)
  log.md                ← operation log (auto-generated)
  timeline.md           ← chronological view (auto-generated)
  note-misc.md
  lang/
    index.md            ← lists js/, python/ sub-topics (auto-generated)
    js/
      index.md          ← lists JS pages by type (auto-generated)
      concept-closures.md
      concept-promises.md
    python/
      index.md          ← lists Python pages by type (auto-generated)
      concept-decorators.md
```

### Reserved paths

All `*/index.md` paths are **system-reserved** for auto-generated directory indexes. They cannot be created or deleted through `wiki_write` / `wiki_delete`. They are fully managed by the rebuild process.

### Auto-routing

`wiki_write` automatically routes root-level pages to matching nested directories:

1. **Explicit `topic` field** — `topic: "js"` in frontmatter matches `lang/js/` (deepest match wins)
2. **Tag/title matching** — title words and tags are matched against existing directory names
3. **Deepest match wins** — `lang/js/` is preferred over `lang/` for a JS-related page

### Stale cleanup

When the last page in a subtree is deleted, `wiki_admin` with `action: "rebuild"` removes the stale `index.md` and cleans up empty parent directories automatically.

## Entity Types

| Type | Use Case | Example |
|------|----------|---------|
| `person` | People profiles | Researchers, engineers, historical figures |
| `concept` | Ideas and definitions | YOLO, attention mechanism, GIL |
| `event` | Things that happened | Conference talks, releases, incidents |
| `artifact` | Created things | Papers, tools, models, datasets |
| `code` | Code examples and snippets | Implementation patterns, code recipes |
| `comparison` | Side-by-side analysis | YOLOv8 vs YOLOv9, PyTorch vs TensorFlow |
| `summary` | Document summaries | Paper summaries, article digests |
| `how-to` | Procedures and guides | Setup guides, deployment steps |
| `note` | Freeform knowledge | Anything that doesn't fit other types |
| `synthesis` | Distilled knowledge | Insights from combining multiple pages |

## Page Format

```markdown
---
title: YOLO Object Detection
type: concept
tags: [yolo, detection, computer-vision]
sources: [paper-yolo-v1.pdf]
created: "2026-04-05T12:00:00.000Z"
updated: "2026-04-05T14:30:00.000Z"
---

# YOLO Object Detection

You Only Look Once — real-time object detection.

Related: [[comparison-detectors]], [[person-redmon]]
```

Synthesis pages track their derivation:

```markdown
---
title: Object Detection Overview
type: synthesis
derived_from: [concept-yolo.md, concept-ssd.md, concept-rcnn.md]
---
```

## Search

`wiki_search` uses a local BM25 engine — zero LLM dependency, deterministic, low-latency.

| Feature | Details |
|---------|---------|
| **Field-weighted BM25** | Five fields scored independently: title (4×), tags (3×), slug (3×), frontmatter (1.5×), body (1×) |
| **Inverted index** | Postings-based O(1) term lookup. Lazy build with incremental invalidation on write/delete. |
| **Synonym expansion** | Built-in abbreviation table (e.g. `llm` → large language model, `k8s` → kubernetes). Expanded terms scored at 0.4× weight. |
| **Prefix matching** | Partial terms match in title, tags, and slug fields (e.g. `deploy` matches `deployment`) |
| **Fuzzy matching** | Levenshtein edit distance — 1 for 4–7 char terms, 2 for 8+ chars. Latin only. |
| **CJK tokenization** | `Intl.Segmenter` word segmentation + 2/3-gram fallback for Chinese, Japanese, Korean text |
| **Exact phrase boost** | Full query phrase in title (+8), slug (+6), or body (+3) |
| **Postings union** | Only scores documents containing at least one query term — skips the rest of the corpus |
| **Pages written, not generated** | `index.md`, `log.md`, `timeline.md`, `evidence-report.md` and folder `index.md` files are not searched: they repeat or log what the pages say, and as hits they would crowd out the page that holds the answer. Read them with `wiki_read`. |

### Ranking by currency

Relevance ranking does not know that one of two matching pages was retired, or that the report it summarises has been replaced. After scoring, `wiki_search` therefore applies what is known about each page:

| What is known about the page | Effect on its score |
|------------------------------|---------------------|
| `status: deprecated` | × 0.5 |
| `stale_after` has passed or cannot be read | × 0.8 |
| a cited raw source has changed, is gone or has a newer version | × 0.85 |

A result that was lowered carries `demoted` with the reasons, and `relevance` with the score the match itself earned. A clearly better match still wins; a comparable one does not.

Then, between two results that are as good as tied (scores within 3%), the one whose content changed last comes first, and is marked `promoted`.

This is not an age decay. A page is not ranked lower for being old: an old page whose source has not changed is better evidence than a recent one whose source has. Only stated facts move a result, and age only decides a tie.

### Hybrid BM25+Vector Search

Hybrid mode re-ranks BM25 candidates using dense vector similarity, improving recall for semantic queries ("how does auth work?" rather than exact keywords).

**Setup** (one-time, ~90 MB model download):

1. Install an embedding package where agent-wiki is installed. It does not come with agent-wiki: it brings ONNX Runtime and sharp, several hundred MB, and hybrid search is off by default.

   | How you run agent-wiki | Install |
   |------------------------|---------|
   | In a project | `npm install @huggingface/transformers` |
   | Installed globally | `npm install -g @huggingface/transformers` |
   | With npx | Name both packages: `npx -y -p @agent-wiki/cli -p @huggingface/transformers agent-wiki serve ...` |

   `@xenova/transformers`, the older name of the same library, is used if it is the one installed.

2. Add to `.agent-wiki.yaml`:

```yaml
search:
  hybrid: true
```

3. Run `wiki_admin` with `action: "rebuild"` once to embed all existing pages. The sentence-transformer model (`Xenova/all-MiniLM-L6-v2`) is downloaded from HuggingFace Hub and cached locally.

To check: `wiki_config` shows `search.embeddings` as `{"available": true, "package": "@huggingface/transformers"}`, or the reason it is not available.

After setup, every `wiki_write` automatically embeds the new page — no manual steps needed.

**How it works:**

| Step | Description |
|------|-------------|
| BM25 pre-filter | Fetch 3× the requested result count using the BM25 index |
| Embed query | Compute a 384-dim dense vector for the query |
| Cosine re-rank | Score each candidate: `bm25_weight × norm_bm25 + vector_weight × cosine` |
| Return top-N | Final ranked list blends lexical and semantic signals |

**Configuration:**

| Key | Default | Description |
|-----|---------|-------------|
| `search.hybrid` | `false` | Enable hybrid mode |
| `search.model` | `Xenova/all-MiniLM-L6-v2` | Sentence-transformer model |
| `search.bm25_weight` | `0.6` | Weight for the normalized BM25 score |
| `search.vector_weight` | `0.4` | Weight for cosine similarity |

**Graceful degradation:** If no embedding package is installed or the model does not load, `wiki_search` falls back to pure BM25, so searches never fail, and the server says so once on stderr. A `wiki_admin` rebuild then reports `Vector index not rebuilt` with the reason and leaves the stored vectors as they are.

**Upgrading:** earlier versions installed `@xenova/transformers` with agent-wiki; this one does not. A wiki with `search.hybrid: true` searches with BM25 only until an embedding package is installed (step 1). The stored vectors stay valid: both packages load the same quantized model file.

**Vector index persistence:** Embeddings are cached in `wiki/.search-vectors.json`. The index is invalidated and rebuilt automatically if you change `search.model`.

## Evidence-first surface

Every retrieval / query / read tool returns an `evidence: EvidenceEnvelope` field alongside its existing payload. The envelope is purely additive — agents that don't know about it can ignore it; agents that do can branch on `confidence` (`strong` / `weak` / `absent`) and `abstain` without parsing tool-specific detail. Full contract and adoption history: [`evidence-envelope.md`](evidence-envelope.md).

### Tool responses that carry `evidence`

| Tool | Envelope shape |
|------|----------------|
| `raw_read` | `strong` + `deterministic`; `provenance: [{ raw }]`. Round-trippable file read. |
| `raw_coverage` | `strong` + `deterministic`; rationale carries the SHA-256-based covered/total ratio. |
| `code_parse` | `strong` + `deterministic`; rationale carries unit/procedure/symbol/relation counts. |
| `code_query trace_variable` | `strong` when references found, `absent` + `abstain` when none. |
| `code_query procedure_flow` | `strong` when the parsed model has sections/paragraphs, `absent` + `abstain` when empty. |
| `code_query field_lineage` | `strong` when ANY family produces a deterministic-tier match (copybook deterministic, CALL boundary deterministic, or DB2 entry). `weak` when only inferred matches exist across copybook high-confidence / CALL boundary high / semantic-inferred families. `absent` + `abstain` when only ambiguous matches or no match across all families. Mapped from COBOL lineage tiers via `cobolTierToEvidence`. |
| `code_query impact` | `strong` + `deterministic` only when every reachable edge is deterministic, every node resolved and no error reported on them (`summary.errorDiagnostics`: an error that names one of the nodes, or lists it in its `nodes`, such as a PROC that could not be expanded in a job the impact reaches); otherwise `weak`, `inferred` when an edge or node is the weak link. |
| `code_query dataflow_edges` | `strong` for non-empty edge lists; `absent` + `abstain` when the filter matches nothing. |
| `code_query`, any query type, not current | A result read off code that is not parsed as it is now drops `strong` to `weak`, and `freshness` names the files to parse (see [Code results that are not current](#code-results-that-are-not-current)). A model the parser reported errors in does the same for `procedure_flow` and `dataflow_edges`. |
| `wiki_graph` | A direct `[[link]]` (backlinks, 1-hop neighbors, 1-hop path) is `strong` + `deterministic`. A path or neighbourhood over 2+ hops is `weak` + `inferred`: every link is real, but a chain of links does not show the ends are related. Orphans, broken links and a `shortest_path` stopped by `max_depth` are `absent` + `unsupported` + `abstain`; an empty result the graph can vouch for (no backlinks, no path in a fully searched graph) is `absent` + `deterministic` + `abstain`. |
| `wiki_search`, `wiki_search_read`, drifted page | A cited page whose raw source changed, disappeared or got a newer version after the page was written drops `strong` to `weak` (see [Source drift](#source-drift)). |
| `wiki_search`, `wiki_search_read`, page at odds with its source | A cited page that states a figure, date, version or denial otherwise than a raw file it cites drops `strong` to `weak`, and the rationale quotes both (see [Source check](#source-check)). |
| `wiki_search`, `wiki_search_read`, not-current page | A cited page whose own frontmatter says `status` is not `stable`, or whose `stale_after` has passed or cannot be parsed, drops `strong` to `weak` (see [Reading OKF v0.3 pages](#reading-okf-v03-pages)). |
| `wiki_admin reconcile` | Always `inferred`, never `deterministic`: `weak` + `inferred` both when it shows the two claims and after a winner is recorded, with both pages and their `raw/` sources in `provenance`. `absent` + `abstain` when the pair has no open contradiction. |
| `wiki_search`, `wiki_search_read` | Built by `buildSearchEnvelope` from BM25 score relative to the corpus floor (2.0) and the top1/top2 ratio. `wiki_search_read` further downgrades by the top read page's metadata (no sources, `synthesis: true`, `legacyUnsupported`, staleness). A cited page with an open contradiction in the index drops `strong` to `weak`, and the rationale names the counter-claim page (see [Contradictions](#contradictions)). |

### Code results that are not current

A `code_query` result is read off parsed artifacts: one file's parsed model (`procedure_flow`, `dataflow_edges`), the file itself (`trace_variable`), or a graph built from every parsed file (`impact`, `field_lineage`). The parse is exact, but what it was given may not be the code as it is now. The result is then at most `weak`, the rationale says why, and the response carries

```json
"freshness": {
  "current": false,
  "total": 2,
  "files": [
    { "raw": "ORDERS_v2.cbl", "rests_on": true,
      "reason": "raw/ORDERS_v2.cbl is a newer version of raw/ORDERS.cbl, the version parsed: the graph describes the earlier one.",
      "action": "code_parse path:\"ORDERS_v2.cbl\", then ask again." },
    { "raw": "SHIPPING.cbl", "rests_on": false,
      "reason": "raw/SHIPPING.cbl has not been parsed: what it holds is not in the graph.",
      "action": "code_parse path:\"SHIPPING.cbl\", then ask again." }
  ]
}
```

| Result read off | Not current when |
|-----------------|------------------|
| one file (`path`) | the file changed after it was parsed, or `path` names an earlier version (`ORDERS.cbl` while `ORDERS_v2.cbl` exists). `trace_variable` reads the file as it is, so only the second applies. |
| a graph | any code file of the plugins that graph is built from has a newer version not parsed, changed after it was parsed, or was never parsed: the result may describe code that is gone or miss code that is there. `impact` without `language` reads the graph of every plugin that builds one; with it, that plugin's and the ones it reads (`graphInputs`). A plugin that builds no graph adds nothing to it, so its files are not listed. `rests_on: true` marks a file the result names; those come first. At most 20 are listed; `total` counts all. |

A changed file is told by the SHA-256 `code_parse` records in the sidecar of each artifact (`sourceSha256`), compared with the file's as a page would seal it now; an artifact written before this was recorded is not compared. `absent` stays `absent`, with the same note. Without `freshness`, the result is current. The worklist lists the same files as `parse` items.

### `wiki_write` evidence classification

Every non-system `wiki_write` is classified by frontmatter and routed through one of five outcomes. Both `.agent-wiki/evidence-write-counter.jsonl` (denominator — every classified write) and `.agent-wiki/evidence-write-log.jsonl` (numerator — distinct unsupported transitions and rejected attempts) tick accordingly. Both logs rotate at 10 MB / 30 days during `wiki_admin lint`.

| Outcome | Trigger | Effect |
|---------|---------|--------|
| `grounded` | non-empty `sources: [...]` | Counter ticks; any prior `unsupported` / `legacyUnsupported` flag is cleared. |
| `synthesis` | `synthesis: true` or `type: synthesis` | Counter ticks as `synthesis`; same flag-clearing as grounded. |
| `unsupported` | empty `sources`, no synthesis flag, page not legacy | Stamps `unsupported: true` into frontmatter; counter ticks; the unsupported log fires only on the *transition* into unsupported (deduped across re-edits). |
| `legacy` | empty `sources`, no synthesis flag, but page already carries `legacyUnsupported: true` | Preserves the legacy marker; counter ticks as `legacy`; unsupported log stays silent. |
| `rejected` | empty `sources`, no synthesis flag, **and** Phase 2b reject mode is on | `wiki_write` throws; counter ticks as `rejected`; unsupported log fires with `rejected: true` and `rejectReason: "fresh"` or `"legacy"`. |

System pages (`index.md`, `log.md`, `timeline.md`, nested `*/index.md`, `evidence-report.md`) are excluded from classification — they're synthesis by construction and would otherwise flood the signal.

#### Phase 2b reject mode

Phase 2b ships disabled. Toggle it on once the warn-mode would-reject ratio settles, via either:

```yaml
# .agent-wiki.yaml
evidence:
  reject_unsupported_writes: true
```

```bash
export AGENT_WIKI_EVIDENCE_REJECT_UNSUPPORTED=true
```

The env var takes precedence over the YAML and accepts only `true` / `false` (case-insensitive — `1` / `yes` are intentionally **not** truthy). The error message differentiates `fresh` (a brand-new unsupported page) from `legacy` (an attempt to update a `legacyUnsupported` page without resolving its evidence status). Reads of legacy pages are unaffected — only updates require committing to grounded or synthesis.

#### Frontmatter flags written by the classifier

| Flag | Meaning |
|------|---------|
| `unsupported: true` | Stamped on writes with empty `sources` and no synthesis flag, in warn mode. Cleared automatically when the page later gains `sources` or `synthesis: true`. |
| `legacyUnsupported: true` | Set by the one-shot Phase 2a migration on pre-existing user-authored pages with empty sources. Preserved across edits until the page is updated to grounded or synthesis. |
| `synthesis: true` | Author-set or migration-set marker for legitimate synthesis pages. Equivalent to `type: synthesis` for classification purposes. |

### Source drift

A page with `sources: [raw/report.md]` is grounded in that file as it was when the page was written. Raw files are immutable through the API, but the ground still shifts: a newer version is ingested (`report_v2.md`), a parsed artifact is regenerated, or a file is replaced on disk.

**Sealing.** Every `wiki_write` records the SHA-256 of each cited raw file next to `sources`:

```yaml
sources:
  - raw/report.md
  - https://example.com/q3
sources_sha:
  raw/report.md: 3b1f…
```

Only entries that resolve to a file under `raw/` are sealed; URLs are not. The map is rebuilt on every write, so editing a page re-seals it. A hand-written `sources_sha` is replaced.

**Detection.** `wiki_admin` `lint` and `rebuild` compare each sealed page with `raw/` and persist the result to `.source-drift-index.json` in the workspace. A cited source has drifted when:

| Reason | Meaning |
|--------|---------|
| `changed` | the file's SHA-256 differs from the sealed one |
| `missing` | the file is gone |
| `superseded` | a newer version in the same version chain (see `raw_versions`) was added **after** the page was last written |

A page written while the newer version already existed and still citing the old one is not flagged: that is a choice made with the new version in view.

The page's frontmatter is **not** rewritten. Drift is a relationship between a page and the raw layer, so it lives in the index only. Lint reports each one as a `source-drift` warning.

**Search downgrade.** When one of the top 3 results of `wiki_search` / `wiki_search_read` is in the index, a `strong` envelope becomes `weak` with the rationale "cited raw source has changed since this page was written", naming the page and the source. Search reads the index only (one `stat` per query).

**Clearing it.** Check the page against the current source and write it again. The next `lint` or `rebuild` drops it from the index.

**Upstream changes.** A file fetched from a URL, a Confluence page or a Jira issue changes where it came from, not in `raw/`. `raw_ingest` with `mode: "refresh"` (CLI: `agent-wiki raw-refresh [paths...]`) fetches each again, all of them or those in `paths`, and compares with the latest version of the file:

- what changed is added as the next version (`pricing_v2.html`, `confluence/ENG/release-checklist_v2.html`, `jira/SHOP-7/SHOP-7_v2.md`), so the pages written from the earlier one are `superseded` and land on the worklist;
- what did not change adds nothing. An HTML page whose text is the same, scripts and markup aside, is unchanged; so is a Jira issue whose fields are the same, when someone last looked at it aside;
- a Confluence page renamed or moved to another space upstream goes on in its own chain, found by its page id, not in a file named after its new title. A different page whose title takes a name already in use is written as `<title>-<page id>.html`;
- a Jira issue is fetched once for its Markdown and JSON files: asking for one reports the other's new version too, with the pages written from it. It is fetched with the options its latest Markdown was written with.

```json
{
  "ok": true,
  "checked": 3,
  "updated": [{ "path": "raw/pricing_v2.html", "supersedes": "raw/pricing.html" }],
  "unchanged": 2,
  "affected_pages": ["pricing.md"],
  "next": "1 page(s) were written from a version that changed upstream. Check them against the new version and rewrite; wiki_admin action:worklist lists everything that is due."
}
```

A file that could not be fetched is listed under `failed` with the reason, and the others are still fetched. Confluence and Jira are fetched with the token variable and the options of the first import, recorded in the sidecar (`importOptions`, the name of the variable, never the token). Linked issues are refreshed as files of their own, not followed; attachments are kept as first downloaded. Importing a page or issue again with `import_confluence` or `import_jira` works the same way: an edited page becomes a new version (`new_versions` in the result), an unchanged one is left as it is.

**Pages written before sealing existed** have no `sources_sha`. Their baseline is unknown, so they are never downgraded; they are counted as "not sealed yet" and sealed on their next write. There is no batch re-seal: sealing every old page at once would assert that each one still matches its sources, which nobody has checked.

The evidence report (`wiki_admin` `action: "evidence-report"`) has a **Source drift** section with the counts and the drifted pages, computed live.

### Source check

Sealing notices a source that changed after the page was written; it cannot notice a page that was wrong from the start. The source check reads every page against the raw files it cites, with the contradiction detector's rules, and finds two things:

| Finding | Example | Where it shows |
|---------|---------|----------------|
| mismatch | the page says "Snapshots are kept for 14 days", `raw/ops-runbook.md` says "Snapshots are kept for 30 days" | `source_mismatches` in the `wiki_write` result; search drops to `weak` with `Source mismatch:`; a `rewrite` item; a `source-mismatch` lint warning |
| not in sources | the page says "The battery lasts 12 hours" and no source has that figure | `not_in_sources` in the `wiki_write` result; a `review` item until the page is verified; a `not-in-sources` lint note |

A value missing from the sources is reported only when every cited source could be read (no URL, no document without extracted text) and the page is not a synthesis. Pages generated from code, reconciliation and dispute pages are not checked. PDF, DOCX, XLSX and PPTX sources are read from text extracted once per file content into `.source-text-cache/`; a spreadsheet is read cell by cell. Findings are kept in `.source-check-index.json`, updated by every write and by `lint`, `rebuild` and the worklist. Turn it off with `lint.check_sources: false`.

```json
{
  "ok": true,
  "page": "nightly-backup.md",
  "source_mismatches": [
    { "claim": "snapshots are kept for ? s", "kind": "number", "page_says": "Snapshots are kept for 14 days",
      "source": "raw/ops-runbook.md", "source_says": "Snapshots are kept for 30 days" }
  ],
  "next": "The page was written. It states 1 thing(s) otherwise than a source it cites: read the source and correct the page, or cite the source its value comes from."
}
```

The rules, what they leave alone, the labelled set they are measured on and their known limits are in [source-check.md](source-check.md).

### Worklist: what needs attention

Lint reports a changed source, a page at odds with its source and a contradiction, search notes a lapsed review, `raw_coverage` lists unread files. `agent-wiki worklist` (or `wiki_admin` with `action: "worklist"`) puts them in one list, ordered by what goes wrong if the item is left:

| Kind | On the list because | What to do |
|------|---------------------|------------|
| `rewrite` | A page cites a raw source that is gone, has changed, or has a newer version, or states something otherwise than a source it cites | Read the source, correct the page, write it again |
| `reconcile` | Two pages state different things (detected, or recorded with `dispute`) | Check both, then `wiki_admin` `reconcile` |
| `review` | A page was changed after its last review, is past its `stale_after`, or states a value none of its sources contains | Check it; `wiki_admin` `verify` if it holds, rewrite if not |
| `parse` | A code file whose latest version is not parsed, with a language plugin on: it was never parsed, a newer version was added after it was, or it changed since | `code_parse` it; that writes the pages generated from it and rebuilds the graph |
| `ingest` | A raw file that no page cites yet | `raw_read` it and write what it adds |

Within a kind, the page that more pages rest on comes first: the ones that link to it and the synthesis pages derived from it (`dependents`). Unread files are listed newest first. A new version of a file that a page already cites appears once, as the reason to rewrite that page. A code file is not ingested but parsed: a newer version of one that was parsed ranks with the rewrites of a superseded source, and the pages generated from the earlier version (`type: code`, or under `wiki/<plugin>/`) are not listed for rewrite, since parsing the new version rewrites them. A hand-written page citing the file is.

```bash
agent-wiki worklist
agent-wiki worklist --kind rewrite --limit 10
```

Each item has `kind`, `priority`, `page` or `raw`, `reason`, `action`, and `dependents` when there are any. `summary` counts all items, whatever `kind` and `limit` select. Doing the work takes the item off the list.

`raw_ingest` with `auto_version` also says at once which pages cite the earlier version of the file just added (`affected_pages`).

### Reading OKF v0.3 pages

Pages written in upstream [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format) v0.3 shape can sit in `wiki/` next to native pages. Nothing is converted; the reader accepts both.

| OKF shape | How agent-wiki reads it |
|-----------|-------------------------|
| `sources` as mappings with `resource` | Each `resource` counts as a source, so the page is grounded. An entry without `resource` is ignored. |
| Markdown links `[text](target.md)` | Links, like `[[wikilinks]]`: they feed `wiki_graph`, orphan and broken-link checks. A leading `/` resolves from `wiki/`, anything else from the page's directory. Inline, reference-style and shortcut references; links in fenced, inline or indented code are skipped. A Markdown link names exactly one file: unlike a wikilink it is never matched by basename, so `[orders](/orders.md)` is broken when only `tables/orders.md` exists. In `wiki_graph` output such a link appears as a path from the wiki root with a leading slash (`/tables/orders`). |
| One item where a list is expected | A list of one (`tags: finance`, a single `sources` or `verified` mapping). |
| `index.md`, `log.md` at any level | Lint does not ask them for frontmatter or report them as orphans. `index.md` is a system page at every level, as before. A nested `log.md` is otherwise still an ordinary page, so a wiki that already has one keeps it. |
| Bundle metadata on the root `index.md` (`okf_version`, `title`, `description`, `license`, `x-*`) | Kept when the index is rebuilt. |
| Unknown keys, at any depth | Kept on write. |

**Trust and lifecycle.** For the top 3 results, `wiki_search` and `wiki_search_read` read the page's own statements and put them on the result as `okf`:

```json
{ "path": "metrics/gross-margin.md", "okf": { "trust_tier": "human-reviewed", "status": "stable", "stale_after": "2026-12-31T00:00:00Z", "stale": false } }
```

- `trust_tier` is `unverified`, `machine-confirmed` or `human-reviewed`, computed from `verified` events at or after `generated.at`. Only a `human:` actor gives the top tier. A page with neither `generated` nor `verified` has no tier.
- A result with `status` other than `stable`, or with a `stale_after` that has passed or cannot be parsed, lowers a `strong` envelope to `weak`. The rationale says why and, for a deprecated page, names what `superseded_by` points to.
- The trust tier never raises the envelope. It lowers it only on request: `wiki_search` with `min_trust: "human-reviewed"` (or `"machine-confirmed"`) turns `strong` into `weak` when the top cited page is below that tier, and the rationale says which tier the page has.
- `review_lapsed: true` means the page has a review that was made before its content last changed. The rationale then says so under `Trust:`. Confidence is not lowered for this: the page is no worse than one nobody ever reviewed, but a reader should not take the old sign-off for the new text.

**Recording trust.** agent-wiki keeps both fields itself:

- **`generated`** is written by `wiki_write`: `{ by, at }`. `by` is the `actor` argument, or `agent-wiki/<version>` when none is given. `at` moves only when the page content changes. A change of tags, whitespace or `[[wikilink]]` markup (which is what agent-wiki's own auto-linking adds) is a trivial edit and leaves it alone. Code and Markdown links are compared exactly.
- **`verified`** is appended by `agent-wiki verify <page> --by human:ana` (or `wiki_admin` with `action: "verify"`, `page`, `by`). Nothing else in the page changes. `by` is an actor: `human:<id>` for a person, `process:<id>` for an automated check, `<producer>/<version>` for an agent. Only `human:` gives the human-reviewed tier.
- `wiki_write` does not take `generated` or `verified` from the submitted frontmatter. A write cannot add, change or remove a review.

The consequence is the rule of §5.3: when a page that a human reviewed is rewritten, `generated.at` moves past the review, and the page is unverified until someone reviews the new text. The earlier review stays in the file as history.

**Known limit: agent-wiki does not check who recorded a review.** `by` is checked for its form, not for who is calling. Anyone who can call `wiki_admin` or run the CLI can record `human:ana`. The page is then human-reviewed everywhere the tier is read: `okf.trust_tier` on search results, `min_trust: "human-reviewed"`, and the graph viewer's colours. `verify` is in the `tools: core` set, so an agent can do this by mistake as easily as on purpose. The tool description and the agent skill tell an agent to use `human:` only when a person said they reviewed the page; nothing enforces it.

A `human:` review can get into a page without a person in three ways:

- An agent calls `verify` with a `human:` actor.
- Someone edits the `verified` list in the page file. `wiki_write` drops `generated` and `verified` from the frontmatter it is given, but an editor or a script that writes the file directly does not go through `wiki_write`.
- An OKF bundle is imported with reviews in it. Import copies the files as they are.

What is on record:

- Every `verify` call adds a line to `wiki/log.md` with the time, the page and the actor as given. The line records the claim, not who made the call.
- The log only grows through the tools. `wiki_write` refuses the root `log.md`, `wiki_delete` refuses every system page, and `init` refuses a knowledge base that is there already. Anyone who can write the file directly can still change it.
- A `verified` event with no `verify` line in the log was written into the file directly or came in with an imported bundle.

Until reviews are tied to an identity agent-wiki can check, such as a signed review, treat the tier as a signal for sorting and for lowering confidence, which is all agent-wiki itself uses it for. To make it hold more:

- **Keep `wiki/` under version control and review its changes.** A new entry under `verified` shows in the diff, and the commit says who made it. If anything depends on the tier, protect the branch so these changes need a reviewer.
- **Let people record their own reviews** with `agent-wiki verify <page> --by human:<id>`. An agent records a check it ran as `process:<id>` or its own `<producer>/<version>`; those give `machine-confirmed` at most.
- **Do not use the tier as an approval or access gate.** `min_trust` lowers a search envelope from `strong` to `weak`; it does not keep a page from anyone.

**Importing a bundle.** `agent-wiki import <path>` (or `wiki_admin` with `action: "import"`) brings a whole OKF v0.3 bundle into `wiki/`. `<path>` is a directory or a `.zip`; a tarball has to be unpacked first.

```bash
agent-wiki import ./acme-retail --dry-run     # check and list, write nothing
agent-wiki import ./acme-retail.zip
agent-wiki import ./acme-retail --overwrite   # replace files that already exist
```

1. **Check.** The bundle is checked against §11.1 of the spec. One that is not conformant is refused and nothing is written. Each finding names the file, the line and the rule, with the same codes the upstream validator uses:

   | Code | Rule |
   |------|------|
   | `E002` | frontmatter does not parse as a YAML mapping, or its closing `---` is missing (§4) |
   | `E007` | frontmatter repeats a key (§4) |
   | `E004` | an `index.md` below the bundle root has frontmatter (§8) |
   | `E006` | a `log.md` has frontmatter (§9) |
   | `E005` | a `log.md` date heading is not `YYYY-MM-DD` (§9) |

   Warnings never block an import. They point at what a consumer ignores or reads as not current: a Markdown file that is not a concept (`W120`), a `sources` entry without `resource` (`W106`), a `verified` event without `by` and `at` (`W104`), a `status` outside the vocabulary (`W105`), an unreadable `stale_after` (`W101`), a `superseded_by` that leads nowhere (`W116`), a missing `okf_version` (`W125`), two paths that differ only by case (`AW01`).

2. **Copy.** Concepts, other Markdown files and assets are copied byte for byte to the same relative path, so the bundle root becomes the wiki root and paths with a leading `/` keep their meaning. Nothing is converted or re-serialised.

3. **Rebuild.** The index is rebuilt, as after any bulk change.

What is not copied, and why (all listed under `skipped` in the report):

- **Root `log.md`**: agent-wiki keeps its own operation log there. The bundle's history is not carried over.
- **`index.md` below the root**: agent-wiki regenerates directory indexes.
- **Root `index.md`** as a file: its bundle metadata (`okf_version`, `title`, `description`, `license`, extension keys) is merged into the wiki's `index.md`, where a rebuild keeps it.
- **Root `timeline.md` and `evidence-report.md`**: agent-wiki generates these on every rebuild, so a copy would be lost at once. Reported as warning `AW03`; rename the file in the bundle to keep it. The same holds for a path a code-analysis plugin writes or removes on rebuild, such as `cobol/field-lineage.md`.
- **Dot-paths and symbolic links**: not part of a bundle (§3.2). Links are never followed.

Existing files are never replaced silently: if any target path exists, the whole import is refused unless `overwrite` is set. A wiki holds one bundle root, so importing a second, different bundle also needs `overwrite`. A wiki file standing where the bundle needs a directory is refused even with `overwrite`, before anything is written. An archive entry that would land outside the archive is refused.

A bundle wrapped in one extra folder (as archives usually are) is recognised by the root `index.md` inside that folder. Without a root `index.md`, the given directory is taken as the bundle root.

**Exporting a bundle.** `agent-wiki export --out <dir>` (or `wiki_admin` with `action: "export"`) writes the workspace as an OKF v0.3 bundle that other OKF tools can read. The workspace itself is not changed.

```bash
agent-wiki export --out ./bundle
agent-wiki export --out ./bundle --overwrite   # replace an earlier export
```

What the export translates:

| In the workspace | In the bundle |
|------------------|---------------|
| `[[slug]]`, `[[slug\|alias]]` | `[Title](relative/path.md)`, `[alias](relative/path.md)`. Wikilinks inside code are left alone. |
| `sources: [raw/report.pdf]` | `sources: [{ resource: /references/raw/report.pdf }]`, and the file is copied there with its `.meta.yaml` sidecar |
| `sources: [https://…]` | `sources: [{ resource: https://… }]` |
| `sources_sha` | `x-agent-wiki-sha256` inside the matching `sources` entry |
| `derived_from: [a.md]` | a `sources` entry `{ resource: /a.md, x-agent-wiki-relation: derived_from }` |
| `updated` | `generated: { by: agent-wiki/<version>, at: <updated> }` |
| `created`, `synthesis`, `unsupported`, `reconciles`, `decisions`, … | `x-agent-wiki-created`, `x-agent-wiki-synthesis`, … |
| manifest `name`, `description`, `license` | root `index.md` frontmatter, with `okf_version: "0.3"` |
| manifest `wiki_policy.stale_after_days` | `stale_after` on each page: `updated` plus that many days |
| open contradictions | `x-agent-wiki-disputed-by: [/other.md]` |
| source drift | `x-agent-wiki-source-drift: [{ resource, reason }]` |
| `index.md`, `log.md` | regenerated in the forms of §8 and §9 |

Things to know:

- **A wikilink with no page to point at becomes plain text.** A dangling link is a warning for OKF validators. The report lists these under `links_unresolved`.
- **Raw Markdown files are copied as `<name>.md.txt`.** In a bundle every `.md` file is a page. The content is unchanged, so the sealed hash still matches.
- **`timeline.md` and `evidence-report.md` are not exported.** Both are derived from the other pages.
- **A page that is already in OKF form is copied byte for byte.** Exporting a workspace that holds an imported bundle gives that bundle back, apart from `log.md`.
- **The output directory must be empty or not exist.** With `overwrite`, an earlier export is cleared first; a directory that is not an OKF bundle is never cleared.
- The exported bundle is checked with the same rules the importer applies; anything found is in `findings`.

A bundle exported by agent-wiki and imported again keeps its meaning: the `x-agent-wiki-*` keys are read back as the native keys, so a reconciliation page still settles its contradiction.

See [`okf-compat-plan.md`](okf-compat-plan.md) for what is still planned.

### Contradictions

`wiki_admin` `lint` detects pages that state different facts about the same thing. Three things consume that result: the search envelope, `reconcile`, and the write result.

**What is compared.** Five rules, each a kind of statement (`src/claims.ts`). Each is strict on purpose: it misses a contradiction sooner than it reports one that is not there. Their score on a labelled set of 73 page pairs is recorded in [the plan](contradictions-and-onboarding-plan.md#phases); every rule reports no false contradiction on it.

| `kind` | Statements | Equal when |
|--------|-----------|------------|
| `date` | "released in 2019", "founded in March 1998", "born on 1815-12-10" | the same date at the precision both give: two ISO dates must be the same day, a year and a full date only the same year |
| `number` | a number with a unit: "responds in 120 ms", "costs €49 per month", "within 14 days", "has 7 billion parameters" | the same value at the precision written: "1.5 s" and "1500 ms", "2 weeks" and "14 days", "91%" and "91.2%" agree |
| `version` | "Service Z requires Java 17", "needs Node.js 18 or later", "depends on Spring Boot 3.2" | the same version at the precision both give: "17" and "17.0.2" agree. A list or range ("Java 17 or 21") is passed over |
| `negation` | "Tool T supports batch mode" and "Tool T does not support batch mode"; "is rate limited" and "is not"; "can" and "cannot"; "enabled" and "disabled", "available" and "unavailable", "compatible" and "incompatible", "supported" and "unsupported", "allowed" and "forbidden", "required" and "optional" | the same polarity |
| `attribute` | a frontmatter value on two pages of the same `type` with the same title or alias: `owner: team-a` and `owner: team-b` | the same value. Keys about the page itself (`created`, `sources`, `status`, `description`, `x-…` and the like) are not compared, nor are titles made only of generic words ("Overview", "FAQ") |

Two statements are compared only when everything but the value is the same:

- A number's whole sentence must match, other numbers and years included, with the number and its unit replaced: "revenue grew 12% in 2023" and "revenue grew 8% in 2022" are two claims, and so are "91.2% top-1 accuracy, measured on ImageNet" and "78.4% …, measured on ObjectNet". Two numbers under headings that state different conditions ("Measured with a cold cache", "Measured with a warm cache": the headings differ and share a word) are not compared; headings with nothing in common ("Performance", "Benchmarks") are only different section names.
- A negation needs the subject, the tense ("is" against "is not", never "was not") and the whole rest of the sentence: "does not support streaming mode" never meets "supports batch mode", and "is not rate limited for internal callers" never meets "is rate limited for external callers". Questions, sentences that start with a condition ("If …", "When …") or a clause ("In version 1, …"), and hedges ("not only", "not necessarily") are passed over.
- Text in code blocks and inline code is not read.

**Units.** The number rule knows percentages, time spans (ns to years), sizes (bytes to PB, KiB to TiB), counts (k, thousand, million, billion), currencies (€, $, £, ¥ before the amount; EUR, USD, GBP, JPY, CHF, CNY before or after), and fps, mAP, AP, parameters and layers. More come from `lint.units` in `.agent-wiki.yaml` (see [configuration](configuration.md)).

**What counts as the same thing.** Two statements are compared only when their pages are related (a shared tag or a direct link) **and** they are about the same thing. A shared tag alone is not enough: "Product 3 was released in 2013" and "Product 4 was released in 2014" share a predicate, not a subject.

- A page is about its title, without trailing words that name an aspect of a thing or a kind of document about it: *Refund Policy FAQ*, *YOLO History* and *Storage Defaults* are about the refund policy, YOLO and storage. *Product 5* and *Product 6* stay two things.
- A date claim, a requirement and a negated statement are about the words before their verb, without auxiliaries and a leading article: "Kubernetes was first released in 2014" is about `kubernetes`. When the clause before the verb is empty ("YOLO, which was released in 2015") the date rule uses the first clause that names something.
- "It", "this paper" and "these", and a sentence that starts with its verb ("Released in 2015.", a list item "- Does not support SSO."), refer to the subject of the sentence before: "YOLO is a detector. It was released in 2015." is about `yolo`. A sentence that only points back is passed over, up to three sentences. The search stops at a heading, and at a sentence whose subject cannot be read (no "is", "was", "has" or similar verb); the claim is then about the page itself. "Its successor" is the successor of that. "This paper" on two different pages is two different papers. "You" and "we" are the page's own thing.
- A requirement or a negated statement on two pages is about one thing when its subject holds a name (a capitalised word inside the sentence, "YOLOv3", "PostgreSQL"), names one of the two pages, or both pages are about the same thing. "The cache is disabled by default" on *Product 11* and "The cache is enabled by default" on *Product 12* are about two caches. Generic abbreviations ("the API", "CPU", "SLA") are not names.
- A number is about the page it stands on, about the other page when the sentence names that page, and about a name written before it in the sentence: "YOLOv3 achieves 57.9% mAP on COCO" on two survey pages is about YOLOv3. Only before, so "on COCO" does not make two papers' results one claim; and not after an article ("the API"), nor a measure name with one letter ("p99"). "Startup takes 103 ms" on *Product 3* and "Startup takes 104 ms" on *Product 4* are about two products.

Each contradiction carries its `subject` and its `kind` (the rule that found it, or `recorded`, see **Dispute** below), and the lint message names the subject, the claim and what each page says: `Disagrees with b.md about "yolo" (released in year): this page says "released in 2015", b.md says "released in 2018".` Its suggestion is the `reconcile` call that settles it; the issue carries the other page as `otherPage`. The claim label is what a reconciliation page names in `reconciled_claims`: `released in year` for a date, the sentence with `?` for the number (`service a responds in ? s`), `requires java ?`, `[does not] support batch mode`, `is [not] rate limited`, `frontmatter owner`. Number labels used to be the 30 characters around the number; a reconciliation page that names a label of that form still settles its contradiction.

**Limits.** Detection stops after 10,000 open contradictions; lint then sets `contradictionsTruncated` and says the list is incomplete. Settled contradictions do not count, so reconciling the first ones brings the next ones into view, and `reconcile` reads only its two pages, so any pair can be reconciled whatever the limit. A `lint` response through MCP lists the first 50 and reports `contradictionsTotal`; `wiki_admin` `worklist` with `kind: "reconcile"` lists all of them by priority.

**Index.** `lint` and `rebuild` persist `.contradiction-index.json` in the workspace: for each disputed page, the pages it disagrees with. Search reads this file (one `stat` per query, re-read only when it changed) and never runs detection itself. Without the file, search does nothing extra.

**Search downgrade.** When one of the top 3 results of `wiki_search` / `wiki_search_read` is in the index, a `strong` envelope becomes `weak`, the rationale names the counter-claim page, and that page is added to `provenance`. At most 3 counter pages are named and cited per result; the rest are counted ("and 4 more page(s)"). `weak` stays `weak`; an abstaining envelope is left alone.

**Reconcile.** `wiki_admin` with `action: "reconcile"`:

```bash
# 1. See both claims and where each page says its claim comes from
agent-wiki call wiki_admin '{"action":"reconcile","page_a":"yolo-origin.md","page_b":"yolo-history.md"}'
# 2. Record your decision
agent-wiki call wiki_admin '{"action":"reconcile","page_a":"yolo-origin.md","page_b":"yolo-history.md","winner":"yolo-origin.md","note":"The original paper is dated 2015."}'
```

Step 2 writes `reconciliation-<a>-vs-<b>-<hash>.md`, a `type: synthesis` page that quotes both claims, lists both pages' sources and states which was kept and why. The hash is of the exact page pair, so `a/b.md` and `a-b.md` never share a file. Its frontmatter carries the state: `reconciles: [a, b]`, `reconciled_claims: [...]`, and `decisions`, one record per claim with its own `winner`, `superseded`, both excerpts, `note` and `decided_at`. Reconciling a later disagreement between the same pair adds a decision and keeps the earlier ones, which may have gone the other way. Neither of the two pages is edited.

A contradiction counts as settled only when a reconciliation page names the same two pages **and** the same claim, so a new disagreement between the pair is reported again. Settled contradictions leave the index and the `contradictions` list of `lint`, which reports their number as `reconciledContradictions`. Delete the reconciliation page to reopen the question.

The tool never picks a winner. The outcome is the caller's judgement, so the envelope is `inferred` and never `deterministic`.

`lint`, `rebuild`, `reconcile` and `dispute` rewrite the whole index. `wiki_write` and `wiki_delete` update the entries of the page they change, once the index exists, so search sees a new conflict, or stops citing a corrected or deleted page, without waiting for the next `lint`. Writing or deleting a reconciliation or dispute page rewrites the whole index, since it settles or opens other pairs. Pages changed outside agent-wiki are seen at the next `lint` or `rebuild`.

**At write time.** The result of `wiki_write` lists what the page just written contradicts: the detector run between it and its related pages (shared tag or link), and any open dispute that names it. The write is never refused; the new page may be the correct one.

```json
{
  "ok": true,
  "page": "yolo-history.md",
  "possible_conflicts": [
    { "page": "yolo-origin.md", "claim": "released in year", "kind": "date", "subject": "yolo",
      "excerpt": "YOLO was released in 2016", "counter_excerpt": "YOLO was released in 2015", "severity": "warning" }
  ],
  "next": "The page was written. It disagrees with 1 other page(s) on 1 point(s). Check each against its sources: …"
}
```

`excerpt` is from the page written, `counter_excerpt` from the other page. Errors come first; at most 20 are listed, with `possible_conflicts_total` when there are more. Without a conflict the field is left out. Pairs between two other pages are not listed, and a pair a reconciliation page settles is not a conflict. Inside a `batch`, each write sees the pages the batch wrote or deleted before it. Off when `lint.checkContradictions` is `false`.

**Dispute.** The detector compares the five kinds of statement above. It does not see "Tool T keeps its index in Postgres" against "Tool T keeps its index in S3": two values of something no rule knows. Anyone who does, a person or an agent, records it with `wiki_admin` `action: "dispute"`:

```bash
agent-wiki call wiki_admin '{"action":"dispute","page_a":"tool-t.md","page_b":"tool-t-limits.md","excerpt_a":"Tool T keeps its index in Postgres.","excerpt_b":"Tool T keeps its index in S3.","claim":"index store","by":"human:ana","note":"The 2.0 release notes name Postgres."}'
```

- `excerpt_a` and `excerpt_b` are required and must occur in their pages as they stand (whitespace and line breaks are ignored). The dispute is attached to that text and closes by itself when either passage changes.
- `by` says who records it, as an OKF actor: `human:<id>`, `process:<id>`, or `<producer>/<version>` for an agent. It goes in the page and in the log.
- `claim` names what is disputed (default `recorded dispute`). There is one dispute per pair and claim; recording it again replaces it (`replaced: true`).

It writes `dispute-<a>-vs-<b>-<hash>.md`, a `type: synthesis` page that quotes both passages and says who recorded it and why. Its frontmatter carries `disputes: [{page, excerpt}, {page, excerpt}]` and `dispute: {claim, recorded_by, recorded_at, note}`. From then on the pair is a contradiction like a detected one, with `kind: "recorded"`: lint reports it as an error, search lowers its envelope, the `reconcile` worklist lists it, export writes `x-agent-wiki-disputed-by`, and `reconcile` settles it with `claim` as the claim. A dispute page is not itself read for claims.

Pass `withdraw: true` (with `page_a`, `page_b`, `by`, and `claim` if one was given) to withdraw a dispute recorded by mistake. The page stays, marked `dispute.withdrawn: {by, at, note}`; recording the dispute again reopens it.

**Candidates.** To find what the detector misses, ask for pairs of passages that are likely to be about the same thing and judge them yourself:

```bash
agent-wiki call wiki_admin '{"action":"dispute-candidates"}'
agent-wiki call wiki_admin '{"action":"dispute-candidates","page":"tool-t.md","limit":5}'
```

A passage is a paragraph or a list item (headings, tables and code are not). Two passages are compared when their pages are related: they share a tag, one links to the other, or they share a name (a title or an alias). They are ranked by how much they overlap: the cosine of their words, each weighted by how rare it is among all passages; pairs below 0.25 are not proposed. Left out: pairs the detector reports, recorded disputes (open or withdrawn), settled pairs, identical passages, and pairs judged "no conflict". The server judges nothing.

```json
{
  "candidates": [
    {
      "id": "b9e5b18806c1bd01",
      "score": 0.816,
      "page_a": "tool-t-limits.md",
      "page_b": "tool-t.md",
      "passage_a": "Tool T keeps its index in S3 and compacts it every night.",
      "passage_b": "Tool T keeps its index in Postgres and compacts it every night.",
      "section_a": "Storage",
      "shared": ["keeps", "its", "index", "in", "and", "compacts", "it", "every"],
      "related_by": "both tagged tool-t"
    }
  ],
  "total": 1,
  "judged_no_conflict": 0,
  "how": "Read each pair. ..."
}
```

Each pair carries both passages in full, up to `max_chars` (default 1000; a longer one is cut at a sentence, with `truncated: true`), the heading each is under, and the words they share, rarest first. `limit` caps the pairs (default 10, at most 50); `total` says how many there are; `page` keeps only the pairs with that page, its passage as `passage_a`.

If a pair disagrees, record it with `dispute`, copying the sentences as `excerpt_a` and `excerpt_b`. If it does not, say so:

```bash
agent-wiki call wiki_admin '{"action":"dispute-candidates","no_conflict":["b9e5b18806c1bd01"],"by":"my-agent/1.0","note":"Postgres before the 2.0 move, S3 after."}'
```

The verdict is kept in `.dispute-verdicts.json` in the workspace with the hash of both passages, and logged. The pair is not proposed again until one of the two passages changes; then it is a new pair, with a new id. An id that is not a current candidate (a passage changed since, or it was judged already) refuses the whole call, and nothing is recorded. The call returns the next candidates. On the labelled set (`src/__tests__/contradiction-set.test.ts`, every case in one wiki) the true pairs the detector misses are all among the first three candidates for their page; ranked alone, 32 of the 34 true pairs are.

### Corpus-level evidence report

`wiki_admin action: "evidence-report"` aggregates the four telemetry surfaces — page frontmatter, the per-write counter, the search log, and the COBOL field-lineage diagnostics artifact — into a single `EvidenceReport`. The structured report is returned alongside the rendered Markdown; pass `write: true` to also persist it to `wiki/evidence-report.md`. Section breakdown and field semantics: [`evidence-envelope.md` §"Corpus-level evidence report (Phase 4)"](evidence-envelope.md#corpus-level-evidence-report-phase-4).

```bash
agent-wiki call wiki_admin '{"action":"evidence-report"}'
agent-wiki call wiki_admin '{"action":"evidence-report","write":true}'
```

## Auto-Linking

Every `wiki_write` automatically scans the page body for mentions of existing page titles and injects `[[slug|text]]` links:

```
Before: "We use YOLO Object Detection for inference."
After:  "We use [[concept-yolo|YOLO Object Detection]] for inference."
```

Rules:
- Only titles ≥ 4 characters are matched (avoids noise from short tokens)
- Each page is linked **at most once** — first occurrence wins
- **Longest title wins** when two candidates overlap (`YOLO Object Detection` beats `YOLO`)
- Self-references are excluded (a page never links to itself)

Skipped zones (never modified):
- Fenced code blocks (``` or ~~~)
- Inline code (`` `...` ``)
- Existing `[[wiki links]]`
- Markdown `[text](url)` links
- Bare URLs (`https?://...`)

The `autoLinked` count in the response shows how many links were injected. Link extraction (`page.links`) correctly handles `[[slug|display text]]` by stripping the display part. Word-boundary detection is Unicode-aware (`\p{L}\p{N}`) so CJK text is handled correctly.

**Disable auto-linking** (per workspace):

```yaml
# .agent-wiki.yaml
auto_link:
  enabled: false
```

When `return_content: true`, the returned content includes the timestamps injected by the write step (accurate reflection of what is on disk).

## Auto-Classification

Every `wiki_write` automatically classifies content if no type is specified:

```
Input:  "# YOLO Object Detection\n\nYOLO is a real-time detection model..."
Output: { type: "concept", tags: ["yolo", "object-detection", "real-time"], confidence: 0.8 }
```

Pure heuristic — no LLM calls, no API keys, zero latency. Supports English and Chinese.
