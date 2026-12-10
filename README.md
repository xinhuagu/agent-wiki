# agent-wiki

**The LLM wiki that checks itself.** Your agent writes the pages. agent-wiki checks each page against the sources it cites, and when an answer is not safe to rely on, search tells the agent why.

[![npm](https://img.shields.io/npm/v/@agent-wiki/cli?label=%40agent-wiki%2Fcli)](https://www.npmjs.com/package/@agent-wiki/cli)
[![CI](https://github.com/xinhuagu/agent-wiki/actions/workflows/ci.yml/badge.svg)](https://github.com/xinhuagu/agent-wiki/actions/workflows/ci.yml)
[![MCP](https://img.shields.io/badge/protocol-MCP-blue)](https://modelcontextprotocol.io)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

An MCP server and CLI for Andrej Karpathy's [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) pattern. Your agent reads the sources and keeps a wiki of plain Markdown pages, in Git. agent-wiki has no LLM of its own and needs no API key. It keeps track of what each page rests on. It works with Claude Code, Cursor, VS Code, Codex, Windsurf and any other MCP client, and from the shell.

<p align="center">
  <img src="docs/graph-1.gif" alt="agent-wiki 3D graph viewer: a force-directed graph of Markdown pages and their wikilinks, colored by topic" width="800" />
  <br/><sub>A wiki as a live 3D graph, colored by topic: <code>agent-wiki web</code>. It can also color pages by how far they can be trusted.</sub>
</p>

## Why

A wiki that an agent writes goes wrong quietly:

- **A page says something its source does not.** The page says snapshots are kept for 14 days; the runbook it was written from says 30.
- **A source changes.** A new schedule moves the job to 00:30, but the page still says 01:00.
- **Two pages disagree.** One says the upload limit came in 2019, the other says 2021.

A plain wiki or a RAG index answers from the page all the same. agent-wiki notices all three, deterministically. Search marks the answer `weak` and says why, and `agent-wiki worklist` lists what to fix, most urgent first. The demo below shows each case.

## Try it in two minutes

```bash
npm install -g @agent-wiki/cli
agent-wiki init kestrel --demo
cd kestrel
```

The demo is a small wiki an agent wrote about the operations of an invented photo-sharing app: eight pages from four source files. Ask it something:

```bash
agent-wiki search "snapshot job" -n 2
```

```text
  [33.54] snapshot-job.md
       # Snapshot Job The snapshot job takes a snapshot of the photo database. It starts at 01:00 UTC ever...
  [8.55] offsite-copy-job.md
       # Offsite Copy Job The offsite copy job copies the night's snapshot to storage in a second region. It start...

Confidence: strong. Top match clearly dominates (33.54 vs 8.55).
```

Search vouches for this answer: the page says what its source says, and nothing contradicts it. Not every page does. Ask how long snapshots are kept:

```bash
agent-wiki search "how long are snapshots kept" -n 2
```

```text
  [4.53] nightly-backup.md
       ...e [[platform-team]]. Uploads over the [[upload-size-limit]] are refused. Snapshots are kept for 14 days. Kestrel is a fictional app; this workspace is...
  [2.1] snapshot-job.md
       # Snapshot Job The snapshot job takes a snapshot of the photo database. It starts at 01:00 UTC every night. [[offsite-copy-job]] waits for it to fini...

Confidence: weak. Top match clearly dominates (4.53 vs 2.10). Source mismatch: wiki/nightly-backup.md says "Snapshots are kept for 14 days", raw/ops-runbook.md says "Snapshots are kept for 30 days". Read the source before relying on the page.
```

The page says 14 days; the runbook it was written from says 30. agent-wiki reads every page against the sources it cites, without a model of its own: the same statement with another figure, date or version, or denied.

Sources change, too. The snapshot job page says the job starts at 01:00 UTC, and it was written from `raw/backup-schedule.md`. A newer schedule has just arrived in `inbox/`. Add it, as your agent would when a source changes:

```bash
agent-wiki raw-add inbox/backup-schedule.md
```

```text
Added raw/backup-schedule_v2.md, a newer version of raw/backup-schedule.md.
1 page(s) were written from an earlier version and are due for a rewrite:
  snapshot-job.md
-> Check them against raw/backup-schedule_v2.md and write them again. agent-wiki worklist lists everything that is due.
```

Ask again. The same page still ranks first, but search no longer vouches for it, and says why:

```bash
agent-wiki search "snapshot job" -n 2
```

```text
  [28.509] snapshot-job.md
       # Snapshot Job The snapshot job takes a snapshot of the photo database. It starts at 01:00 UTC ever...
  [8.55] offsite-copy-job.md
       # Offsite Copy Job The offsite copy job copies the night's snapshot to storage in a second region. It start...

Confidence: weak. Top match clearly dominates (28.51 vs 8.55). Source drift: cited raw source has changed since this page was written (wiki/snapshot-job.md: raw/backup-schedule.md has a newer version (raw/backup-schedule_v2.md) added after this page was written). Check the page against the current source; writing it again re-seals it.
```

Both pages are now on the worklist, next to the other things the demo has waiting:

```bash
agent-wiki worklist
```

```text
5 item(s): 2 rewrite, 1 reconcile, 1 review, 1 ingest

  1. rewrite   nightly-backup.md
     The page says "Snapshots are kept for 14 days" where raw/ops-runbook.md says "Snapshots are kept for 30 days".
     -> Read the source and correct the page. If the page is right and the source is out of date, cite the source its value comes from.
  2. rewrite   snapshot-job.md  (3 page(s) rest on it)
     raw/backup-schedule.md has a newer version (raw/backup-schedule_v2.md) added after this page was written
     -> Read the current source, correct the page and write it again (wiki_write re-seals it).
  3. reconcile upload-history.md vs upload-size-limit.md  (2 page(s) rest on it)
     upload-history.md says "introduced in 2021", upload-size-limit.md says "introduced in 2019".
     -> Check both against their sources, then wiki_admin action:reconcile with the page that is right as winner.
  4. review    backup-format.md  (2 page(s) rest on it)
     backup-format.md was human-reviewed before its last change and has not been reviewed since.
     -> Read the page against its sources. If it holds: record the review with wiki_admin action:verify. If not: rewrite it.
  5. ingest    raw/incident-2026-10-14.md
     raw/incident-2026-10-14.md was added 2026-12-07 and no page cites it.
     -> raw_read it, then wiki_write what it adds with the file in sources.
```

Two pages that disagree are flagged the same way, until someone records which one is right:

```bash
agent-wiki search "upload size limit" -n 2
```

```text
  [44.67] upload-size-limit.md
       # Upload Size Limit Uploads larger than 50 MB are refused. The upload size limit was introduced...
  [16.58] upload-history.md
       # Upload History How uploads came to work as they do. - Photos and videos share one upload path,...

Confidence: weak. Top match clearly dominates (44.67 vs 16.58). Disputed: wiki/upload-size-limit.md conflicts with wiki/upload-history.md on "introduced in year". Unreconciled — read both sides, or settle it with wiki_admin action:reconcile.
```

And when the wiki does not know, it says so:

```bash
agent-wiki search "dark mode"
```

```text
No matches.
No pages found for "dark mode". Use wiki_write to create "note-dark-mode.md".
```

## Connect your agent

Create a knowledge base, then point your MCP client at it.

```bash
npm install -g @agent-wiki/cli
agent-wiki init ~/knowledge
```

**Claude Code:**

```bash
claude mcp add agent-wiki -- npx -y @agent-wiki/cli serve --wiki-path ~/knowledge
```

Or install it as a skill as well: `agent-wiki install claude-code`.

<details>
<summary><b>Claude Desktop, Cursor, Windsurf</b> and other clients that read <code>mcpServers</code></summary>

Add this to `claude_desktop_config.json`, `~/.cursor/mcp.json` or `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "agent-wiki": {
      "command": "npx",
      "args": ["-y", "@agent-wiki/cli", "serve", "--wiki-path", "/absolute/path/to/knowledge"]
    }
  }
}
```

</details>

<details>
<summary><b>VS Code</b></summary>

Add this to `.vscode/mcp.json`:

```json
{
  "servers": {
    "agent-wiki": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@agent-wiki/cli", "serve", "--wiki-path", "/absolute/path/to/knowledge"]
    }
  }
}
```

</details>

<details>
<summary><b>Codex</b></summary>

Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.agent-wiki]
command = "npx"
args = ["-y", "@agent-wiki/cli", "serve", "--wiki-path", "/absolute/path/to/knowledge"]
```

</details>

<details>
<summary><b>The shell</b>, for an agent that runs commands, or for you</summary>

```bash
agent-wiki use ~/knowledge              # the knowledge base for commands run outside one
agent-wiki search "upload size limit"   # search, and how far to trust the answer
agent-wiki raw-add notes/runbook.md     # add a source file, or its next version
agent-wiki raw-refresh                  # fetch URL, Confluence and Jira sources again
agent-wiki worklist                     # what is due, and why
agent-wiki status                       # the workspace on one screen
agent-wiki tools                        # the tools, one line each; agent-wiki help <tool> for one
agent-wiki call wiki_read '{"page": "upload-size-limit"}'   # any tool, with JSON arguments
agent-wiki call wiki_write --args-file page.json            # long arguments from a file, or from stdin with -
```

A command works on the knowledge base it is run in. Outside one it uses `-w <path>`, `AGENT_WIKI_PATH` or the default saved with `agent-wiki use`, and refuses when there is none ([details](docs/configuration.md#which-knowledge-base-a-command-uses)). Calls that write take turns, so several can run at once.

</details>

Start with the [five tools an agent needs most](docs/tools.md#the-five-tools-you-need). With `tools: core` in `.agent-wiki.yaml`, the server lists only those and a few more, so the agent has fewer to choose from.

## How it works

```mermaid
flowchart LR
  S["Sources<br/>files, URLs, PDFs,<br/>Confluence, Jira"] -->|raw-add| R["raw/<br/>write-once, hashed"]
  R -->|reads| A(("Your agent"))
  A -->|"writes pages,<br/>cites sources"| W["wiki/<br/>Markdown in Git"]
  R --> C{"agent-wiki<br/>checks"}
  W --> C
  C -->|"strong or weak,<br/>and why"| Q["search"]
  C -->|"what to fix"| L["worklist"]
  Q --> A
  L --> A
```

1. **Sources go into `raw/` and are never changed.** Each file is hashed. A newer copy becomes the file's next version. PDF, Word, Excel and PowerPoint files are read page by page, sheet by sheet and slide by slide. Confluence pages, Jira issues and URLs can be fetched again with `raw-refresh`.
2. **Your agent writes the pages** and lists the sources each one comes from. agent-wiki seals the page against those files.
3. **agent-wiki checks the pages**, with rules and no LLM:
   - a figure, date or version that a page states otherwise than its source, or a statement the source denies;
   - a figure, date or version that none of the page's sources contains;
   - two pages that state the same thing differently;
   - a source that changed, or got a newer version, after the page was written;
   - a person's review made before the page last changed.
4. **Search says how far to trust each answer.** It is `strong` or `weak`, with the reason. `worklist` lists what to fix, most urgent first. Within each kind of item, a page that other pages rest on comes first.

## How it compares

| | RAG over your documents | An LLM wiki kept by prompts or a skill | agent-wiki |
|---|---|---|---|
| What the agent reads | Chunks retrieved for each question | Pages the agent wrote | Pages the agent wrote, each citing its sources |
| A page states a value its source does not | No pages to check | Found if a review pass catches it | Flagged: figures, dates, versions, denials |
| A source changed after the page was written | Found once you re-index | Found if a review pass re-reads the source | Search marks the page weak; it goes on the worklist |
| Two documents disagree | Both may be retrieved; nothing says so | Found if a review pass catches it | Search says "Disputed" until someone records which is right |
| How sure the answer is | A similarity score | Not said | `strong` or `weak`, with the reason |
| What it needs | An embedding model and a vector store | Your agent | Your agent, and Node.js 22 |

The checks are rules, not judgement. They miss a claim made in other words, and they leave whatever is not a figure, date, version or denial to the agent and to people. See [Status and limits](#status-and-limits).

## What's in the box

- **Trust signals.** Source check, source drift, contradictions and recorded disputes. Reviews follow the OKF trust tiers, `unverified`, `machine-confirmed` and `human-reviewed`, and a review lapses when the page changes. Search results carry a confidence. ([Evidence-first surface](docs/tools.md#evidence-first-surface))
- **Sources.** Write-once `raw/` with SHA-256 hashes and versions. Text is extracted from PDF, DOCX, XLSX and PPTX. URL fetch is held to limits and refuses private addresses by default. Confluence and Jira import works with Cloud, Server and Data Center.
- **Search.** BM25 with field weights, synonyms, fuzzy matching and CJK tokenization. Optional hybrid search adds a local embedding model, with no external API ([setup](docs/tools.md#hybrid-bm25vector-search)). Pages that are retired, stale or drifted rank lower, and search says why.
- **Upkeep.** The worklist, lint, an index in every folder, automatic `[[wikilinks]]` between pages, a link graph, and a report of the raw files that no page cites yet.
- **Open formats.** Plain Markdown that you can diff, blame and revert. Import and export of [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format) v0.3 bundles, with agent-wiki's extra keys as `x-agent-wiki-*` ([compatibility plan](docs/okf-compat-plan.md)).
- **Code, optionally.** Language plugins compile source code into pages that cite it, and into a graph for impact queries. They are off unless a workspace turns them on. This version ships COBOL and JCL, [measured on IBM's Z Open Editor sample](docs/code-accuracy.md). See the [case study](docs/case-studies/cobol-batch.md), or [write a plugin](docs/code-analysis-plugins.md).

## See your wiki in 3D

`agent-wiki web` serves your wiki as a live 3D graph. Pages are nodes and `[[wikilinks]]` are edges, and edits arrive as you make them. Pages can be colored by topic, or by how far they can be trusted: red where a source or another page says otherwise, amber where a check is due, blue where the page rests on its sources. The picture at the top is this viewer.

```bash
agent-wiki web --wiki-path ./wiki --open
```

The 3D libraries load from a CDN in the browser. See the [viewer's README](graph-viewer/README.md).

## Use cases

- **Runbooks and operations docs** that an agent writes from tickets, incident notes and configs, as in the demo.
- **Team knowledge from Confluence and Jira** that keeps up with the originals: `raw-refresh` fetches them again, and the pages written from an older version come due.
- **Research notes** from papers and reports, where a figure must match the PDF it came from.
- **Legacy code.** Pages and impact queries for COBOL batch jobs and their JCL, compiled without an LLM.

## FAQ

<details>
<summary><b>Does it need an API key or a model?</b></summary>

No. Your agent is the model. agent-wiki checks pages with rules. Hybrid search is optional: it downloads a small embedding model once and runs it locally.

</details>

<details>
<summary><b>Where is my data?</b></summary>

In `raw/` and `wiki/` under the path you gave, as plain files. Commit them to Git: every change is then a diff that you can review and revert.

</details>

<details>
<summary><b>How can it check a page without an LLM?</b></summary>

It reads the statements in a page that carry a figure, a date or a version, or that deny something. Then it looks for the same statement in the sources the page cites, and in the other pages. "Kept for 14 days" against "kept for 30 days" is a mismatch. "1.5 s" against "1500 ms" is not. The rules are in [Source check](docs/source-check.md) and [Contradictions](docs/tools.md#contradictions).

</details>

<details>
<summary><b>Does it replace RAG?</b></summary>

It answers from pages your agent compiled, not from chunks. You can keep a RAG index next to it. What agent-wiki adds is knowing which pages still hold.

</details>

<details>
<summary><b>Can people review pages?</b></summary>

Yes: `agent-wiki verify <page> --by human:<id>`. A page someone reviewed counts as `human-reviewed` until its content changes. The review is a signal, not access control: anyone who can call the tool can record one ([known limit](docs/tools.md#reading-okf-v03-pages)).

</details>

<details>
<summary><b>Where did <code>@agent-wiki/mcp</code> go?</b></summary>

It is the same tool under a new name: `@agent-wiki/cli` from 0.23. The command is still `agent-wiki`, and the MCP server still runs with `serve`. To switch, run `npm uninstall -g @agent-wiki/mcp && npm install -g @agent-wiki/cli`, and in an MCP client config replace `@agent-wiki/mcp` with `@agent-wiki/cli`.

</details>

## Status and limits

agent-wiki is before 1.0: tool arguments and outputs can still change between minor versions.

- **The checks find what rules can find.** They compare figures, dates, versions and denials. A claim made in other words is not compared. The source check and the contradiction detector are measured on labelled sets ([source check](docs/source-check.md#measured)). But a set written alongside the rules says little about pages written by others.
- **A review is a signal, not a lock.** agent-wiki does not check who recorded it.
- **OKF v0.3 support is in progress.** Reading pages, and importing and exporting bundles, work today.
- **Code plugins cover COBOL and JCL only.**

## Documentation

- [MCP tools, entity types and the evidence surface](docs/tools.md)
- [Configuration, CLI and security](docs/configuration.md)
- [Source check: rules, measurements, limits](docs/source-check.md)
- [Code analysis plugins](docs/code-analysis-plugins.md) and the [COBOL case study](docs/case-studies/cobol-batch.md)
- [How well the code tools read real COBOL and JCL](docs/code-accuracy.md)
- [Request optimization: batching, pagination, context limits](docs/request-optimization.md)
- [OKF v0.3 compatibility](docs/okf-compat-plan.md) and [extension keys](docs/okf-extensions.md)
- [The agent-wiki package profile](docs/open-knowledge-format.md)

## Contributing

Issues and pull requests are welcome. To build and test:

```bash
npm ci
npm test
```

The most useful report is a finding that is wrong on a real wiki: a false mismatch, or a contradiction that was missed. Each one becomes a case in a labelled set in `src/__tests__/fixtures/`, and then the rule is improved.

## Acknowledgment

The idea comes from Andrej Karpathy's [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f): agents should compile knowledge and keep it up to date, not only retrieve fragments of it. agent-wiki is an independent implementation, and adds checks of each page against its sources.

## License

[MIT](LICENSE) © Xinhua Gu
