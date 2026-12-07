# Code Analysis Plugins

agent-wiki analyzes source code through a **plugin system**. Each language plugin parses its own source files, but every plugin emits the same shared `NormalizedCodeModel` that the wiki, query, and graph layers consume. The COBOL plugin is the first reference implementation; new languages are added by implementing the `CodeAnalysisPlugin` interface.

Plugins are optional. The core never imports one: a workspace names the plugins it uses (`plugins: [cobol, jcl]` in `.agent-wiki.yaml`, or `AGENT_WIKI_PLUGINS`), and only those are loaded, the first time a tool runs (`src/plugins.ts`). `code_parse` and `code_query` are listed only in a workspace that uses one. A workspace that names none uses none, also when `raw/parsed/<id>/` has output from an earlier version; `agent-wiki status` then says which plugins that output is from and how to turn them on. See [Configuration](configuration.md#language-plugins) and the [COBOL case study](case-studies/cobol-batch.md).

This page walks through how a single source file becomes wiki pages, JSON artifacts, and a cross-file knowledge graph — using the COBOL plugin as the worked example.

## Pipeline overview

![How agent-wiki analyzes COBOL files](diagrams/cobol-analysis-flow.svg)

The pipeline has three stages:

1. **Single-file processing** — parse one source file end-to-end
2. **Persistence** — write parsed artifacts and the per-file wiki page
3. **Cross-file aggregation** — rescan all parsed models and rebuild aggregate views

Stages 2 and 3 are the same shape for every plugin. Stage 1 is plugin-specific (lexer, parser, language extractors).

## Stage 1 · Single-file processing

Triggered by the MCP tool `code_parse({ path })` (see `src/server.ts` and `src/cobol/plugin.ts`).

| Step | Module | Responsibility |
|------|--------|----------------|
| `code_parse` | `server.ts` | MCP entry — receives the raw path |
| `PluginSet.forFile` | `code-analysis.ts` | Dispatches by file extension to the matching plugin of the workspace |
| `wiki.rawRead(path)` | `wiki.ts` | Reads the immutable source from `raw/` |
| `plugin.parse(source, filename)` | plugin | Lex + parse into a language-specific AST |
| `plugin.normalize(ast)` | plugin | Map the AST into the shared `NormalizedCodeModel`, including dataflow and call-parameter edges |
| `plugin.generateWikiPages(model, path, ast)` | plugin | Render Markdown pages with full-fidelity language detail |

In the COBOL plugin (`src/cobol/`):

- `lexer.ts` produces tokens
- `parser.ts` builds `CobolAST`
- `extractors.ts: extractModel` derives `CobolCodeModel` (sections, paragraphs, data items, `CALL`, `PERFORM`, `COPY`, `EXEC SQL`, `EXEC CICS`, file-access)
- `variable-tracer.ts` adds `dataflow` and `call-param` edges to the normalized model
- `wiki-gen.ts` renders the program / copybook page

## Stage 2 · Persistence

For every parsed source file, agent-wiki writes a fixed set of artifacts under `raw/parsed/<lang>/<stem>.*` and one wiki page. `<stem>` is the source path without its extension, unless the plugin sets `artifactStem(filePath)`: the JCL plugin keeps the extension, so a job `PAY.jcl` and a PROC `PAY.proc` do not overwrite each other.

| Artifact | Source | Purpose |
|----------|--------|---------|
| `<stem>.ast.json` | `plugin.parse` output | Language-specific AST (debug / replay) |
| `<stem>.normalized.json` | `plugin.normalize` output | Language-agnostic model — input to `code_query` |
| `<stem>.summary.json` | `summarizeModel` | Counts per relation type and diagnostic level |
| `<stem>.model.json` | `plugin.extractLanguageModel` (optional) | Richer language-specific model — drives Stage 3 |
| `wiki/<lang>/<stem>.md` | `plugin.generateWikiPages` | Human-readable per-file page |

Only `<stem>.model.json` triggers cross-file aggregation. The other artifacts are end-products consumed by `code_query` and by humans.

## Stage 3 · Cross-file aggregation

After every successful `code_parse`, the plugin scans `raw/parsed/<lang>/*.model.json` and rebuilds three independent views (each is optional on the plugin interface):

| Hook | Output | Purpose |
|------|--------|---------|
| `rebuildAggregatePages(parsedDir)` | `wiki/<lang>/call-graph.md` | Global call/perform graph across all parsed files |
| `buildKnowledgeGraph(parsedDir, inputs)` | `raw/parsed/<lang>/knowledge-graph.json` + pages (`wiki/cobol/system-map.md`; `wiki/jcl/jobs/*.md`, `wiki/jcl/procs/*.md`, `wiki/jcl/batch-flow.md`) | Cross-file knowledge graph (Programs, Copybooks, Datasets, Jobs, Steps) with edge confidence; consumed by `code_query` `impact`. `inputs.graphs` holds the graphs of the plugins named in `graphInputs` |
| `buildDerivedArtifacts(parsedDir)` | `raw/parsed/<lang>/field-lineage.json` + `wiki/<lang>/field-lineage.md` | Field-level lineage covering three families: (1) deterministic + inferred cross-copybook field reuse, (2) cross-program field flow at static `CALL ... USING` boundaries, (3) cross-program data flow via shared DB2 tables. The aggregated artifact carries optional `callBoundLineage` and `db2Lineage` sections; the wiki page renders each family in its own block, with empty families omitted. Loaded `.model.json` files are normalized via `migrateLoadedModel` so artifacts produced by older releases keep working without re-parsing. |

Aggregation runs synchronously inside `code_parse` by default. The `batch` MCP tool defers it (`skipGraphRebuild`) so that bulk ingest only rebuilds aggregates once at the end.

### Links between languages

A plugin whose graph links to another language's names it in `graphInputs`: the `jcl` plugin has `graphInputs: ["cobol"]`. The server then

- builds the input graphs first (`pluginsInGraphOrder`) and passes them to `buildKnowledgeGraph(parsedDir, { graphs: { cobol } })`;
- rebuilds the reading plugin's graph after every parse that rebuilt an input (`pluginsReadingGraph`), writing only the pages that came out different.

The reading plugin uses the other graph, never its parsed models. From the COBOL graph the JCL plugin takes which programs were parsed, their page (`metadata.wikiPage`) and their files (`metadata.files`: FD name, `ASSIGN TO` target, DD name, OPEN modes). With those it marks the programs its steps run as parsed, links them on its pages, and adds Program →`READS_WRITES`→ Dataset where a step binds the DD a program's file is assigned to.

`code_query` `impact` without `language` merges every plugin's graph (`mergeGraphs`): nodes with the same id become one, and edges and diagnostics found twice are kept once (a diagnostic found twice keeps the `nodes` of both).

A graph diagnostic is about the nodes its message names (`program:ORDERS`, `job:NIGHTLY`) and the ones it lists in `nodes`. `impact` reports the diagnostics about the nodes it reaches, and an error among them makes the result `weak`. Give `nodes` when the message cannot name them: the JCL plugin lists the job a PROC or INCLUDE could not be expanded in, since the error is in the PROC's file and the job is short of the steps it would have added.

### New versions, the worklist and code_query

The worklist (`agent-wiki worklist`, `wiki_admin` `worklist`) knows which raw files a plugin of the workspace parses. Such a file is never an `ingest` item. When the latest version of it has no `<stem>.normalized.json`, because it was never parsed or because `raw_ingest` added `name_v2.ext` after `name.ext` was parsed, it is a `parse` item, whose action is `code_parse` on that version. So is a parsed file whose content changed since (a tool that keeps `raw/` in step with a repository can rewrite one, sidecar hash included): `code_parse` records the file's SHA-256 as `sourceSha256` in the sidecar of each artifact it writes, and the worklist and `code_query` compare it with the file as it is now. An artifact written before this was recorded is not compared. A newer version ranks with the rewrites of a superseded source and a changed file with those of a changed one, by how many pages cite it; a file never parsed ranks with the reviews.

Pages generated by a plugin, `type: code` or under `wiki/<plugin id>/`, are not listed for rewrite while the file they cite has a `parse` item: parsing writes them again. Once the file is parsed as it is, a generated page that still cites an earlier content is one parsing no longer writes (a program renamed in its file, say), and it is a `rewrite` item. A hand-written page that cites the file is always a `rewrite` item. Without the plugin turned on, a code file is an `ingest` item like any other.

`code_query` says the same of a result: one read off a file or a graph that is not parsed as it is now is at most `weak`, and its `freshness` names the files to parse (see [Code results that are not current](tools.md#code-results-that-are-not-current)).

## Optional · Variable tracing

`code_query({ query_type: "trace_variable", path, variable })` bypasses the persistence pipeline: it re-parses the file in-memory and asks `plugin.traceVariable(ast, variable)` directly. The COBOL implementation lives in `src/cobol/variable-tracer.ts`.

## The `CodeAnalysisPlugin` interface

Every plugin implements this contract from `src/code-analysis.ts`:

```ts
interface CodeAnalysisPlugin {
  id: string;                  // e.g. "cobol", "java"
  languages: string[];         // e.g. ["COBOL"]
  extensions: string[];        // e.g. [".cbl", ".cob", ".cpy"]

  // Required
  parse(source: string, filename: string): unknown;
  normalize(ast: unknown): NormalizedCodeModel;
  generateWikiPages(
    model: NormalizedCodeModel,
    sourceFile: string,
    ast?: unknown,
  ): Array<{ path: string; content: string }>;

  // Optional — recommended for full functionality
  traceVariable?(ast, variable): VariableReference[];
  extractLanguageModel?(ast): unknown;        // richer than NormalizedCodeModel
  rebuildAggregatePages?(parsedDir): Array<{ path; content }>;
  graphInputs?: string[];                     // ids of plugins whose graph this one reads
  buildKnowledgeGraph?(parsedDir, inputs?: { graphs }): { serialized; wikiPages } | null;
  buildDerivedArtifacts?(parsedDir): {
    artifacts; wikiPages; staleArtifacts?; staleWikiPages?;
  } | null;
  artifactStem?(filePath): string;            // name of the parsed artifacts (default: path without extension)
  queries?: Record<string, CodeQuery>;        // code_query types of its own (COBOL: field_lineage)
}

interface CodeQuery {
  description: string;                        // one line in code_query's description
  parameters?: Record<string, { type; description; enum? }>;  // added to code_query's schema
  readsCompiledArtifacts?: boolean;           // a batch rebuilds pending graphs before it runs
  run(args, context: { pluginId; readRaw(path): Promise<string | null> }): unknown;
}
```

`parsedDir` holds what was parsed from every file, earlier versions included: `raw_ingest` adds a changed file as `name_v2.ext` and keeps the old one. A plugin that builds from all of it keeps only the latest version of each file, with `latestVersions` from `src/raw-version.ts`, and takes names from the file name without the version (`withoutVersion`). Otherwise the old file's calls and fields stay in the graph next to the new ones.

The core answers `trace_variable`, `impact`, `procedure_flow` and `dataflow_edges` for every plugin, from the normalized model and the graph. A query type that only makes sense for one language belongs to its plugin: COBOL's `field_lineage` (`src/cobol/lineage-query.ts`) reads `raw/parsed/cobol/field-lineage.json` through `readRaw` and returns its own JSON. code_query lists a plugin's query types and parameters only in a workspace that uses the plugin; with `language`, the named plugin answers.

### `NormalizedCodeModel`

The shared shape every plugin emits:

| Field | Description |
|-------|-------------|
| `units` | Programs, classes, modules, copybooks |
| `procedures` | Functions, methods, paragraphs, sections |
| `symbols` | Variables, fields, constants, parameters |
| `relations` | Calls, performs, includes, imports, dataflow, call-param, db2-table, cics-program/transaction/map/file, file-access |
| `diagnostics` | Warnings and errors from parsing |

The model intentionally drops language-specific structure (COBOL `PIC` clauses, Java annotations, Python decorators). Plugins that need that detail emit it through `extractLanguageModel` into `<stem>.model.json` and use it inside their own `generateWikiPages`.

## Adding a new language plugin

1. Create `src/<lang>/plugin.ts` that exports a `CodeAnalysisPlugin` matching the interface above. Import from the core (`code-analysis.ts`, `code-graph.ts`, `evidence.ts`), never the other way round: a test (`src/plugins.test.ts`) checks that nothing the server, the CLI or the package entry imports reaches a plugin.
2. Implement at minimum `parse`, `normalize`, and `generateWikiPages`. Add `extractLanguageModel`, the aggregate hooks and `queries` as the language warrants.
3. Add it to `BUNDLED_PLUGINS` in `src/plugins.ts`, with the languages and extensions it reads and a `load` that imports it:

   ```ts
   {
     id: "java",
     languages: ["Java"],
     extensions: [".java"],
     load: async () => (await import("./java/plugin.js")).javaPlugin,
   },
   ```

   The catalog's languages and extensions are what a workspace without the plugin is told about; a test checks they match the plugin's own.
4. A workspace turns it on with `plugins: [java]`. The MCP surface (`code_parse`, `code_query`) picks up its extensions and query types; nothing in `server.ts` changes.

A program that embeds agent-wiki can instead call `registerPlugin(plugin)` (exported from the package) before the first tool call: a registered plugin is in every workspace, whatever its `plugins` setting.

## Reference example — COBOL plugin layout

```
src/cobol/
├── plugin.ts                implements CodeAnalysisPlugin, wires the rest together
├── lexer.ts                 tokenizer (fixed-format with alphanumeric sequence area + free-format)
├── parser.ts                AST builder → CobolAST
├── extractors.ts            CobolAST → CobolCodeModel (calls + usingArgs, linkageItems, db2/cics/file refs)
├── variable-tracer.ts       dataflow + call-param edges, traceVariable, extractUsingArgs helper
├── graph.ts                 populateGraphFromCobol (the graph itself is src/code-graph.ts, shared by every plugin)
├── lineage-query.ts         code_query field_lineage (the plugin's own query type)
├── field-lineage.ts         buildFieldLineage (cross-copybook field index) + combineFieldLineage
├── call-boundary-lineage.ts buildCallBoundLineage (caller USING ↔ callee LINKAGE positional matching)
├── db2-table-lineage.ts     buildDb2TableLineage (writer/reader pairs across shared DB2 tables)
├── wiki-gen.ts              program / copybook / call-graph page renderers
└── types.ts                 CobolAST, DataItemNode, etc.
```

Outputs after parsing one program:

```
raw/parsed/cobol/PAYROLL.ast.json
raw/parsed/cobol/PAYROLL.normalized.json
raw/parsed/cobol/PAYROLL.summary.json
raw/parsed/cobol/PAYROLL.model.json
wiki/cobol/PAYROLL.md
```

After any parse, the aggregates are refreshed:

```
raw/parsed/cobol/knowledge-graph.json
raw/parsed/cobol/field-lineage.json
wiki/cobol/call-graph.md
wiki/cobol/system-map.md
wiki/cobol/field-lineage.md
```

## See also

- [`tools.md`](tools.md) — MCP tool surface (`code_parse`, `code_query`)
- [`legacy-code-knowledge-compiler-prd.md`](legacy-code-knowledge-compiler-prd.md) — design context and the JCL plugin decision
- [`code-accuracy.md`](code-accuracy.md): precision and recall of the COBOL and JCL plugins on real code (IBM's Z Open Editor sample), checked in CI
