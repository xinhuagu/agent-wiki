# agent-wiki

**Search that tells agents not just what it found, but whether it's safe to rely on.**

A Git-native knowledge base for agents that shows what changed, what you can trust, and what needs review.

[![npm](https://img.shields.io/npm/v/@agent-wiki/mcp?label=%40agent-wiki%2Fmcp)](https://www.npmjs.com/package/@agent-wiki/mcp)
[![CI](https://github.com/xinhuagu/agent-wiki/actions/workflows/ci.yml/badge.svg)](https://github.com/xinhuagu/agent-wiki/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/protocol-MCP-blue)](https://modelcontextprotocol.io)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

## Try it in two minutes

```bash
npm install -g @agent-wiki/mcp
agent-wiki init kestrel --demo
cd kestrel
```

The demo is a small wiki an agent wrote about an invented nightly payment batch: eight pages from four source files. Ask it something:

```bash
agent-wiki search "SETL01 posting job" -n 2
```

```text
  [39.36] setl01-posting-job.md
       # SETL01 Posting Job SETL01 posts the day's captured card payments to the merchant ledger. It sta...
  [12.24] setl02-bank-file-job.md
       # SETL02 Bank File Job SETL02 builds the bank file from the merchant ledger and sends it to the clearing bank....

Confidence: strong. Top match clearly dominates (39.36 vs 12.24).
```

The top page says SETL01 starts at 01:00 UTC, and it was written from `raw/setl-schedule.md`. A newer schedule has just arrived in `inbox/`. Add it, as your agent would when a source changes:

```bash
agent-wiki raw-add inbox/setl-schedule.md
```

```text
Added raw/setl-schedule_v2.md, a newer version of raw/setl-schedule.md.
1 page(s) were written from an earlier version and are due for a rewrite:
  setl01-posting-job.md
-> Check them against raw/setl-schedule_v2.md and write them again. agent-wiki worklist lists everything that is due.
```

Ask again. The same page still ranks first, but search no longer vouches for it, and says why:

```bash
agent-wiki search "SETL01 posting job" -n 2
```

```text
  [33.456] setl01-posting-job.md
       # SETL01 Posting Job SETL01 posts the day's captured card payments to the merchant ledger. It sta...
  [12.24] setl02-bank-file-job.md
       # SETL02 Bank File Job SETL02 builds the bank file from the merchant ledger and sends it to the clearing bank....

Confidence: weak. Top match clearly dominates (33.46 vs 12.24). Source drift: cited raw source has changed since this page was written (wiki/setl01-posting-job.md: raw/setl-schedule.md has a newer version (raw/setl-schedule_v2.md) added after this page was written). Check the page against the current source; writing it again re-seals it.
```

The page is now on the worklist, next to the other things the demo has waiting:

```bash
agent-wiki worklist
```

```text
4 item(s): 1 rewrite, 1 reconcile, 1 review, 1 ingest

  1. rewrite   setl01-posting-job.md  (3 page(s) rest on it)
     raw/setl-schedule.md has a newer version (raw/setl-schedule_v2.md) added after this page was written
     -> Read the current source, correct the page and write it again (wiki_write re-seals it).
  2. reconcile settlement-cutoff.md vs settlement-history.md  (2 page(s) rest on it)
     settlement-cutoff.md says "introduced in 2019", settlement-history.md says "introduced in 2021".
     -> Check both against their sources, then wiki_admin action:reconcile with the page that is right as winner.
  3. review    bank-file-format.md  (2 page(s) rest on it)
     bank-file-format.md was human-reviewed before its last change and has not been reviewed since.
     -> Read the page against its sources. If it holds: record the review with wiki_admin action:verify. If not: rewrite it.
  4. ingest    raw/incident-2026-10-14.md
     raw/incident-2026-10-14.md was added 2026-12-07 and no page cites it.
     -> raw_read it, then wiki_write what it adds with the file in sources.
```

Two pages that disagree are flagged the same way, until someone records which one is right:

```bash
agent-wiki search "settlement cutoff" -n 2
```

```text
  [38.03] settlement-cutoff.md
       # Settlement Cutoff Payments captured after 23:00 Europe/Berlin settle on the next night. The settle...
  [12.44] settlement-history.md
       # Settlement History How the settlement batch came to be as it is. - The batch was split into two jo...

Confidence: weak. Top match clearly dominates (38.03 vs 12.44). Disputed: wiki/settlement-cutoff.md conflicts with wiki/settlement-history.md on "introduced in year". Unreconciled — read both sides, or settle it with wiki_admin action:reconcile.
```

And when the wiki does not know, it says so:

```bash
agent-wiki search "refund policy"
```

```text
No matches.
No pages found for "refund policy". Use wiki_write to create "note-refund-policy.md".
```

## What is different

Your agent reads the sources and writes the pages; agent-wiki has no LLM of its own and keeps track of what the pages rest on. Every page is sealed against the source files it was written from, so a changed or newer source puts it back on the worklist, and a person's review counts only until the page is rewritten. When two pages disagree, search says so instead of answering with confidence, until someone records which one is right.

Works with Claude Code, Cursor, Windsurf, and any MCP client, or from the shell as above. Also installable as a native skill for Claude Code.

agent-wiki is adding support for the **[Open Knowledge Format (OKF)](https://github.com/open-knowledge-format/open-knowledge-format)**, the open specification for packaging knowledge as Markdown bundles that agents can read. The goal is to read and write OKF v0.3 bundles, and to carry what agent-wiki has beyond the spec (sealed source hashes, source drift, contradictions) as OKF extension keys. Reading OKF pages, importing bundles and exporting a workspace as a bundle work today. See the [compatibility plan](docs/okf-compat-plan.md).

## Connect your agent

### Option A: MCP Server (Cursor, Windsurf, Claude Desktop, any MCP client)

Add to your MCP client config:

```json
{
  "mcpServers": {
    "agent-wiki": {
      "command": "npx",
      "args": ["-y", "@agent-wiki/mcp", "serve", "--wiki-path", "/path/to/knowledge"]
    }
  }
}
```

### Option B: Native Skill (Claude Code)

```bash
npm install -g @agent-wiki/mcp

# Install as Claude Code plugin
agent-wiki install claude-code
```

### Option C: CLI only

```bash
agent-wiki search "settlement cutoff"   # search, and how far to trust the answer
agent-wiki raw-add notes/runbook.md     # add a source file, or its next version
agent-wiki worklist                     # what is due, and why
agent-wiki status                       # the workspace on one screen
agent-wiki call wiki_read '{"page": "settlement-cutoff"}'   # any tool, with JSON arguments
```

### Option D: 3D Graph Viewer

See your wiki as a realtime 3D knowledge graph: pages as nodes, `[[wikilinks]]` as edges, edits pushed live via SSE. Included in the main package, no separate install needed.

<p align="center">
  <img src="docs/graph-1.gif" alt="agent-wiki realtime 3D knowledge graph viewer — live-updating force-directed graph of Markdown pages and [[wikilinks]]" width="900" />
</p>

```bash
npm install -g @agent-wiki/mcp
agent-wiki web --wiki-path ./wiki --open
```

Heavy browser libs (3d-force-graph, three.js) load from a CDN at runtime. See
[graph-viewer/README.md](graph-viewer/README.md) for the full feature list and
interaction guide.

That's it. Your agent now has a persistent, structured knowledge base. The [five tools it needs most](docs/tools.md#the-five-tools-you-need) are a good place to start.

## Why Not RAG?

Instead of retrieving raw fragments every query, your agent compiles, refines, and interlinks knowledge — like a team wiki that writes itself.

| | RAG | agent-wiki |
|---|---|---|
| **Approach** | Retrieve fragments at query time | Build and maintain compiled knowledge |
| **Memory** | Stateless — forgets after each query | Persistent — knowledge accumulates |
| **Quality** | Raw chunks, often noisy | Curated, structured, interlinked |
| **Cost** | Embedding + retrieval every query | One-time compilation, free reads |
| **Contradictions** | Invisible — buried in source docs | Flagged automatically by lint |
| **Source tracking** | Lost after retrieval | Full provenance chain (raw -> wiki) |

## Features

| Feature | Description |
|---------|-------------|
| **Batch Mode** | Generic `batch` tool + semantic pipelines — collapse multi-step workflows into single requests |
| **Knowledge Pipelines** | Unified `knowledge_ingest` modes — end-to-end ingest/digest/write-back loop without expanding the public tool surface |
| **Structured Extraction** | PDF (per-page), DOCX, XLSX (per-sheet), PPTX (per-slide) — segments with source provenance |
| **Immutable Sources** | SHA-256 verified `raw/` layer — write-once, tamper-proof, full provenance |
| **Knowledge Compilation** | Agent builds structured wiki pages from raw sources — not retrieve-and-forget |
| **BM25 Search** | Field-weighted scoring, synonym expansion, fuzzy matching, CJK tokenization — zero LLM |
| **Hybrid Search** | Optional BM25+vector re-ranking via `@xenova/transformers` — enable with one config line, no external API |
| **Auto-Classification** | Zero-LLM heuristic assigns entity types and tags across 10 categories |
| **Multi-Level Indexes** | Auto-generated `index.md` at every directory level — nested topic hierarchies with sub-topic navigation |
| **Self-Checking Lint** | Catches contradictions, broken links, orphan pages, stale content |
| **Worklist** | `agent-wiki worklist` lists what is due, most urgent first: pages whose source changed, contradictions, lapsed reviews, unread raw files. |
| **Currency-aware ranking** | Retired, stale and drifted pages rank lower for stated reasons; equal matches put the newer content first. Not an age decay. |
| **Coverage Report** | `raw_coverage` tells the agent which raw sources have not yet been compiled into any wiki page — drives active knowledge completion |
| **Atlassian Import** | One-command Confluence pages and Jira issues with full hierarchy. Supports both Atlassian Cloud (`*.atlassian.net`) and self-hosted Server / Data Center, with auto-routed API endpoints and Bearer / Basic auth handling. |
| **File Versioning** | Auto-version same-name files, query latest, list all versions |
| **Language Plugins** | Deterministic parsers + cross-file knowledge graphs for legacy code. **COBOL** shipped with field lineage in three families (shared-copybook reuse, `CALL ... USING` boundary, cross-program DB2 flow), DB2 column-level pairing, dynamic CALL resolution, and a precision / recall eval harness. **JCL** shipped: jobs, steps, PROCs and datasets, linked to the COBOL programs they run, so impact reaches from a copybook to the jobs. See [Language Plugins](#language-plugins) below. |
| **Skill Install** | One-command install as native skill for Claude Code and compatible clients |
| **Git-Native** | Plain Markdown — diffable, blameable, revertable |
| **Package profile** | A portable workspace contract: `agent-wiki.yaml` manifest, immutable `raw/`, mutable `wiki/`, schemas, rebuildable indexes, evidence artifacts, and conformance checks (`format-check`). |
| **OKF v0.3 (in progress)** | Reads upstream [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format) pages in place and imports and exports whole bundles (`agent-wiki import`, `agent-wiki export`), and records OKF trust: who generated a page and who reviewed it (`agent-wiki verify`). See the [compatibility plan](docs/okf-compat-plan.md). |
| **3D Graph Viewer** | Built-in — realtime 3D graph of pages and `[[wikilinks]]`, edits push live over SSE. Run `agent-wiki web`. |

## Architecture

Three immutability layers, inspired by how compilers work:

| Layer | Mutability | Role |
|-------|-----------|------|
| **raw/** | Immutable | Source documents — write-once, SHA-256 verified |
| **wiki/** | Mutable | Compiled knowledge — structured pages that improve over time |
| **schemas/** | Reference | Entity templates — consistent structure across knowledge types |

<p align="center">
  <img src="architecture.svg" alt="agent-wiki architecture" width="700" />
</p>

### The agent-wiki package profile

The same layers are formalized as the agent-wiki package profile: a portable knowledge package that another agent or tool can inspect without a hosted service.

```text
agent-wiki-package/
  agent-wiki.yaml   # portable package manifest
  raw/              # immutable source evidence
  wiki/             # mutable compiled knowledge
  schemas/          # page/entity contracts
  indexes/          # rebuildable search/graph artifacts
  evidence/         # provenance, confidence, coverage, page classes
  logs/             # optional operational telemetry
```

Important distinction: `.agent-wiki.yaml` remains runtime/operator config; `agent-wiki.yaml` is the portable package manifest. Profile v0.1 has an executable path: `schemas/agent-wiki-okf.schema.json`, `wiki_admin action: "format-check"`, and optional persisted package reports at `evidence/okf-report.json` via `wiki_admin action: "rebuild"` with `okf_report: true`.

**About the name.** Earlier versions of this README called the profile "OKF v0.1", and the file names above still carry `okf`. It is agent-wiki's own format. It is not the Open Knowledge Format specification that Google Cloud published in June 2026, which describes a bundle of Markdown concepts rather than a whole workspace. The two are meant to fit together: a package's `wiki/` layer exported as an OKF v0.3 bundle, with the evidence layer as `x-agent-wiki-*` extension keys. See the [OKF v0.3 Compatibility Plan](docs/okf-compat-plan.md).

See [the format thesis](docs/open-knowledge-format.md) and the [earlier adoption plan](docs/okf-adoption-plan.md) for the background.

## Design Principles

1. **Raw is immutable** — Source documents are write-once, SHA-256 verified. Ground truth never changes.
2. **Wiki is mutable** — Compiled knowledge improves with every interaction.
3. **No LLM dependency** — Zero API keys, zero cost per operation. Your agent IS the intelligence.
4. **Self-checking** — Lint catches structural issues and flags potential contradictions.
5. **Knowledge compounds** — Every write enriches the whole wiki. Synthesis creates higher-order understanding.
6. **Provenance matters** — Every wiki claim traces back to raw sources.
7. **Git-native** — Plain Markdown. Every change is diffable, blameable, and revertable.

## Integration

| Method | Best For | Setup |
|--------|----------|-------|
| **MCP Server** | Cursor, Windsurf, Claude Desktop, any MCP client | Add to `.mcp.json` |
| **Native Skill** | Claude Code (native plugin) | `agent-wiki install claude-code` |
| **CLI** | Any agent with shell access | `agent-wiki call <tool> '{json}'` |
| **3D Graph Viewer** | Visual exploration of the whole wiki | `agent-wiki web -w ./wiki` |

## Language Plugins

agent-wiki extends to source-code analysis via language plugins —
deterministic parsers + cross-file knowledge graphs, no LLM. Each
plugin emits structured artifacts (`raw/parsed/<lang>/`) and writes
wiki pages with full provenance back to the source files.

| Language | Status | Capabilities |
|----------|--------|--------------|
| **COBOL** | Shipped | AST parser (fixed-format with mainframe alphanumeric sequence areas + free-format). Programs, copybooks, sections, `CALL` (incl. dynamic-call constant propagation), `COPY` / `REPLACING` (incl. via-replacing cohorts and REPLACING-aware inferred matching), `EXEC SQL` (DB2 column-level host-var pairing), `EXEC CICS`, file access modes. Field lineage in three families: shared-copybook reuse (deterministic + inferred), `CALL ... USING` boundary, cross-program DB2 flow. Depth-bounded impact queries via `code_query`. |
| **JCL** | Shipped | `.jcl`, `.proc`, `.prc`. Jobs, steps and DD statements; symbols (`SET`, PROC defaults, EXEC values); in-stream and cataloged PROCs expanded with DD and parameter overrides; `INCLUDE`; `IF`/`ELSE` and `COND`; backward references; temporary and GDG datasets; the program a TSO (`RUN PROGRAM`) or IMS step starts. Step → program and step → dataset in the graph; a step's DD names meet the program's `SELECT ... ASSIGN TO`, so a dataset reaches the programs that use it. Job, PROC and batch-flow pages (datasets one job writes and another reads). `code_query` `impact` without `language` reads COBOL and JCL together: a copybook reaches programs, steps and jobs. See [PRD Phase 2](docs/legacy-code-knowledge-compiler-prd.md). |

Tier-gate decisions (Phase C precision gates, dynamic-call resolver,
DB2 column pairing) are evaluated against ground-truth fixtures via a
built-in [precision / recall eval harness](docs/field-lineage-eval.md) —
each PR runs against a committed NIST CCVS slice as a corpus-level
regression anchor.

## Hybrid Search Setup

Upgrade from keyword-only to semantic search with two steps:

**1.** Add to `.agent-wiki.yaml`:

```yaml
search:
  hybrid: true
```

**2.** Run `wiki_admin` once to rebuild and embed all pages:

```bash
agent-wiki call wiki_admin '{"action":"rebuild"}'
```

The first run downloads the `Xenova/all-MiniLM-L6-v2` model (~90 MB) from HuggingFace Hub and caches it locally. After that, every `wiki_write` automatically keeps the vector index up to date.

Hybrid mode blends BM25 + cosine similarity scores. If embedding fails for any reason, search falls back to pure BM25 — queries never fail.

See [Search configuration](docs/tools.md#hybrid-bm25vector-search) for weight tuning.

## Documentation

- [MCP Tools (15 public tools) & Entity Types](docs/tools.md)
- [Configuration, CLI & Security](docs/configuration.md)
- [Request Optimization — Batch Digest, Pagination, Context Limits](docs/request-optimization.md)
- [Open Knowledge Format — Git-native knowledge packages for agents](docs/open-knowledge-format.md)
- [Package profile adoption plan (earlier, written as "OKF") — feasibility, current-state audit, and implementation plan](docs/okf-adoption-plan.md)
- [OKF v0.3 Compatibility Plan — reading and writing upstream Open Knowledge Format bundles](docs/okf-compat-plan.md)
- [agent-wiki extension keys for OKF v0.3 — source drift, contradictions and the other `x-agent-wiki-*` keys](docs/okf-extensions.md)

## Acknowledgment

Inspired by Andrej Karpathy's [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) concept — the idea that AI agents should compile and maintain knowledge, not just retrieve raw fragments. This project is an independent, full implementation of that vision.

## License

MIT
