---
name: agent-wiki
version: "${VERSION}"
description: >
  Manage a structured knowledge base with immutable raw sources and a mutable wiki layer.
  Use this skill whenever the user mentions knowledge base, wiki, raw documents, importing
  documents (Confluence, Jira, URLs, files), searching knowledge, code parsing (COBOL, JCL),
  or asks to add/read/write/search/lint knowledge. Also trigger when the user says
  "agent-wiki", "wiki", "knowledge base", "raw sources", "import from confluence",
  "import from jira", "parse COBOL", "trace variable", or any variation. Even if the user
  just says "add this to the wiki", "search for X", or "check the knowledge base", use this skill.
allowed-tools: [Bash, Read, Write, Glob, Grep]
---

# Agent Wiki — Knowledge Base Skill

You are operating an **agent-wiki** knowledge base. All operations go through the `agent-wiki` CLI.

## Architecture

```
raw/    → Immutable source layer (SHA-256 verified, write-once)
wiki/   → Mutable knowledge layer (Markdown + YAML frontmatter, auto-classified)
schemas/→ Entity templates (person, concept, event, artifact, ...)
```

## How to Call Tools

Every tool is invoked via the CLI `call` command. The binary is `agent-wiki` (or `npx @agent-wiki/cli` if not globally installed).

```bash
agent-wiki call <tool_name> '<json_args>'
```

- Arguments are one **JSON object** with snake_case keys.
- Tools with no required args can omit the JSON: `agent-wiki call wiki_list`
- For page content, or anything with quotes or line breaks, do not put the JSON on the
  command line. Write it to a file and pass `--args-file <path>`, or pipe it in and pass `-`:

  ```bash
  agent-wiki call wiki_write --args-file /tmp/page.json
  agent-wiki call wiki_write - < /tmp/page.json
  ```

- The result is on stdout. Exit code 0: done. 1: the tool refused or failed; the reason is
  one line on stderr. 2: the call itself was wrong (bad JSON, a missing argument, an
  unknown tool, no knowledge base) and nothing was done; correct the call and run it again.
- Add `--workspace <path>` if data lives in a separate workspace directory.

### Which knowledge base

A command finds its knowledge base (the directory that holds `.agent-wiki.yaml`) in this
order: `-w <path>`, then `AGENT_WIKI_PATH`, then the nearest `.agent-wiki.yaml` from the
current directory upward, then the default saved with `agent-wiki use <path>`.

```bash
agent-wiki use    # which knowledge base a command run here would use, and why
```

When there is none, the command fails with exit code 2 and writes nothing. Do not run
`agent-wiki init` to get past that unless the user asked for a new knowledge base: ask
where theirs is, then pass `-w <path>` or save it with `agent-wiki use <path>`.

Calls that write take turns across processes, so calls may be run in parallel. A write
that fails with "The knowledge base is being written by ..." can be tried again when that
process is done.

## If the server lists only six tools

A server set to `tools: core` lists `raw_ingest`, `raw_read`, `wiki_read`, `wiki_write`,
`wiki_search` and `wiki_admin` (actions `worklist`, `status`, `lint`, `verify`,
`reconcile`, `dispute`), and refuses the rest. Work from
`skills/agent-wiki/references/core-tools.md` then: it covers everything those six do.

## Available Tools

`agent-wiki tools` lists the tools of the installed version, and `agent-wiki help <tool>`
shows one tool's arguments. `references/tools.md` has all of them.

### RAW LAYER — Immutable Source Documents

| Tool | Purpose |
|------|---------|
| `raw_ingest` | Put a source into raw/. `mode`: `add` (content, a local file or a directory), `fetch` (a URL), `import_confluence`, `import_jira`, `refresh` (fetch URL, Confluence and Jira sources again; what changed becomes a new version) |
| `raw_list` | List all raw documents with metadata |
| `raw_read` | Read a raw document's content and metadata. For an image, the result names the file (`file`): open it with your own reader |
| `raw_versions` | List all versions of a raw file |
| `raw_coverage` | Which raw files no page cites yet |

### WIKI LAYER — Mutable Knowledge

| Tool | Purpose |
|------|---------|
| `wiki_read` | Read a wiki page (frontmatter + markdown) |
| `wiki_write` | Create or update a wiki page (auto-classified, auto-routed) |
| `wiki_delete` | Delete a wiki page (cannot delete system pages) |
| `wiki_list` | List wiki pages, optionally filtered by type/tag |
| `wiki_search` | Full-text BM25 search with snippets, and how far to trust the answer |
| `wiki_graph` | Query the `[[wikilink]]` graph — pick a `query_type`: `backlinks`, `neighbors`, `orphans`, `broken_links`, `shortest_path` |
| `wiki_admin` | Upkeep. `action`: `worklist`, `status`, `lint`, `verify`, `reconcile`, `dispute`, `dispute-candidates`, `rebuild`, `config`, `init`, `import`, `export`, `format-check`, `evidence-report` |
| `knowledge_ingest` | Many files at once. `mode`: `batch` (import a directory into digest packs), `digest_write` (write several pages with provenance) |
| `batch` | Several tool calls in one |

### CODE ANALYSIS

| Tool | Purpose |
|------|---------|
| `code_parse` | Parse source file into AST + normalized model + per-file wiki page; refreshes cross-file lineage and the knowledge graph |
| `code_query` | Unified query surface for parsed code — pick a `query_type`: `trace_variable`, `impact`, `procedure_flow`, `field_lineage`, or `dataflow_edges` |

## Common Workflows

### 1. Import a document and create wiki knowledge

```bash
# Download from URL
agent-wiki call raw_ingest '{"mode":"fetch", "url":"https://example.com/paper.pdf","description":"Research paper on X"}'

# Or add from local file
agent-wiki call raw_ingest '{"mode":"add", "filename":"report.pdf","source_path":"/path/to/report.pdf"}'

# Read the imported content
agent-wiki call raw_read '{"filename":"paper.pdf"}'

# Write a wiki page based on it
agent-wiki call wiki_write '{"page":"concept-x.md","content":"---\ntitle: Concept X\ntype: concept\ntags: [research]\nsources: [raw/paper.pdf]\n---\n\n# Concept X\n\nKey findings..."}'
```

### 2. Search and update knowledge

```bash
# Search
agent-wiki call wiki_search '{"query":"machine learning"}'

# Read a specific page
agent-wiki call wiki_read '{"page":"concept-x.md"}'

# Update it
agent-wiki call wiki_write '{"page":"concept-x.md","content":"...updated content...","source":"Updated with new findings"}'
```

### 3. Health check

```bash
agent-wiki call wiki_admin '{"action":"lint"}'
```

To see what is due and in which order (pages whose source changed, contradictions, lapsed reviews, raw files nobody has read yet), ask for the worklist and work from the top:

```bash
agent-wiki call wiki_admin '{"action":"worklist"}'
```

Lint finds disagreements of a few known shapes (dates, numbers, versions, negations, frontmatter). To look for the others, ask for candidates and judge each pair: record a disagreement with `dispute`, and pass the ids of the pairs that do not disagree back in `no_conflict`, so they are not proposed again:

```bash
agent-wiki call wiki_admin '{"action":"dispute-candidates","limit":5}'
agent-wiki call wiki_admin '{"action":"dispute-candidates","no_conflict":["<id>"],"by":"my-agent/1.0"}'
```

### 4. Parse COBOL and JCL source code

The code tools need a language plugin. They are off unless the workspace has `plugins: [cobol, jcl]` in `.agent-wiki.yaml` (or `AGENT_WIKI_PLUGINS=cobol,jcl`); without it `code_parse` says which line to add. Do not add the setting unless the user wants their source code compiled.

```bash
# First add the source file
agent-wiki call raw_ingest '{"mode":"add", "filename":"PAYROLL.cbl","source_path":"/path/to/PAYROLL.cbl"}'

# Parse it — generates AST, normalized model, COBOL-specific model,
# per-file wiki page, and refreshes cross-file lineage / system map.
agent-wiki call code_parse '{"path":"PAYROLL.cbl"}'

# Query parsed code (unified surface — pick a query_type)
agent-wiki call code_query '{"query_type":"trace_variable","path":"PAYROLL.cbl","variable":"WS-TOTAL-SALARY"}'
agent-wiki call code_query '{"query_type":"impact","node_id":"copybook:DATE-UTILS"}'
agent-wiki call code_query '{"query_type":"procedure_flow","path":"PAYROLL.cbl"}'
agent-wiki call code_query '{"query_type":"field_lineage","field_name":"CUSTOMER-ID"}'

# JCL: jobs, PROCs and INCLUDE members. With the COBOL programs parsed too,
# impact runs from a copybook or dataset up to the jobs.
agent-wiki call code_parse '{"path":"PAYJOB01.jcl"}'
agent-wiki call code_parse '{"path":"PAYRPT.proc"}'
agent-wiki call code_query '{"query_type":"impact","node_id":"dataset:PROD.PAYROLL.MASTER"}'
```

## Writing Wiki Pages with Long Content

A page is long, and has quotes and line breaks. Do not put it on the command line: write
the arguments to a file as JSON and pass the file, or pipe them in.

```bash
cat > /tmp/wiki-page.json <<'ENDJSON'
{"page":"concept-x.md","content":"---\ntitle: Concept X\ntype: concept\ntags: [research, ml]\nsources: [raw/paper.pdf]\n---\n\n# Concept X\n\nThis is a detailed page about Concept X.\n\n## Key Points\n\n- Point 1\n- Point 2\n"}
ENDJSON
agent-wiki call wiki_write --args-file /tmp/wiki-page.json
```

With a tool that writes files, write the JSON file with that tool: it does the escaping.
A short page can go on the command line:

```bash
agent-wiki call wiki_write '{"page":"note-x.md","content":"---\ntitle: X\ntype: note\ntags: []\n---\n\nShort note."}'
```

## Important Notes

- **COBOL and JCL auto-parse**: In a workspace with the `cobol` and `jcl` plugins on, when adding ANY COBOL file (.cbl, .cob, .cpy) or JCL file (.jcl, .proc, .prc) via `raw_ingest`, you MUST ALWAYS immediately run `code_parse` on it. This is mandatory — never add such a file without parsing it. The parse generates AST, normalized model, and auto-creates wiki pages. For many files, put the `code_parse` calls in one `batch`: the graphs are then built once, at the end.
- **Raw files are immutable** — once added, they cannot be modified. Use `raw_versions` + `auto_version` for updates.
- **Wiki pages are mutable** — they represent compiled knowledge that improves over time.
- **Auto-classification**: `wiki_write` automatically infers `type` and `tags` if missing from frontmatter.
- **Auto-routing**: Root-level pages are automatically routed to matching topic subdirectories.
- **System pages** (`index.md`, `log.md`, `timeline.md`, `*/index.md`) cannot be deleted, and the root `log.md` cannot be written: it is the operation log.
- **Lint regularly** — `wiki_admin` with action `lint` catches contradictions, orphans, broken links, and integrity issues.
- Most tool outputs are **JSON** (e.g. `wiki_list`, `wiki_search`, `raw_ingest`). Exceptions: `wiki_read` returns raw Markdown content; missing-page lookups return plain text error messages.

## Error Handling

If a command fails, it prints one line, `Error: ...`, on stderr. Exit code 1: the tool refused or failed. Exit code 2: the call itself was wrong, and nothing was done. Always check the exit code:

```bash
agent-wiki call wiki_read '{"page":"nonexistent.md"}' || echo "Page not found"
```

## Full Parameter Reference

For every tool's arguments, read `skills/agent-wiki/references/tools.md`. It is generated
from the tool definitions, so it matches the installed version; so does `agent-wiki help <tool>`.

For what each tool returns, with examples, read `skills/agent-wiki/references/tools-reference.md`.
