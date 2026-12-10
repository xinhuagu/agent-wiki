# Skill-first plan: from MCP server to Agent Skill + CLI

Status: accepted, 2026-12-07. The four decisions it needed (**D1–D4**) are
settled; see [Decisions](#decisions). P1 is done (2026-12-10); see
[P1](#p1--the-cli-is-the-product-surface).

## Decision

agent-wiki stops growing as an MCP server. The product interface becomes an
[Agent Skill](https://agentskills.io) (`SKILL.md` plus references). The skill drives
the `agent-wiki` CLI, which runs the same engine the MCP server runs today.

The change is to the interface only. The engine stays as it is: the raw and wiki
layers, source check, contradictions, search with trust fields, worklist, OKF
import and export, code plugins and the graph viewer. This plan describes how to
move the interface without losing anything the MCP server does today. Every claim
about current behavior below was checked against `main` (e6ec6cb) on 2026-12-07.

## Where MCP stands

- **Spec.** The current MCP specification is
  [2026-07-28](https://blog.modelcontextprotocol.io/posts/2026-07-28/):
  - It makes the protocol stateless. The `initialize`/`initialized` exchange and
    the `Mcp-Session-Id` header are retired.
  - It deprecates Roots, Sampling, Logging and the HTTP+SSE transport, with a
    window of at least twelve months.
  - It moves Tasks into an extension.
- **This repository.** We use `@modelcontextprotocol/sdk` 1.32.2, the newest 1.x
  release. Its `LATEST_PROTOCOL_VERSION` is `2025-11-25`, and the package does not
  mention `2026-07-28` anywhere. The 2026-07-28 types ship in the split v2 packages
  (`@modelcontextprotocol/server`, `client` and `core`, 2.4.0).
- **What we would have to change to stay current.** We use stdio and tools only,
  so none of the deprecations touch us. The protocol itself would still need a
  migration to the v2 SDK.

The pivot makes that migration unnecessary. We freeze the MCP side at SDK 1.x and
spend the effort on the skill.

## Why a skill

| | MCP server today | Skill + CLI |
|---|---|---|
| Context cost while unused | `tools/list` is in every session: 14 tools, 28,485 characters (about 7k tokens). With `tools: core`, 6 tools, 16,374 characters (about 4k tokens) | Name and description only, about 730 characters, until the skill is used |
| Context cost when used | Same as above | `SKILL.md` (9.8 KB today), plus a reference only when the agent opens it |
| Install | Per-client JSON or TOML config, a different format for each client | One folder; the same `SKILL.md` works in every client that reads Agent Skills |
| Teaching the workflow | Tool descriptions only | Prose: when to search, how to read trust fields, what to do with a conflict |
| Protocol upkeep | Migrate to the v2 SDK for 2026-07-28 | None |

## What MCP gives us today that the skill path lacks

Each row was checked by running the CLI on 2026-12-07. Every row needs a fix
before MCP can be deprecated, unless the fix column says it is accepted.

| # | MCP server today | CLI today | Fix (phase) |
|---|---|---|---|
| G1 | The knowledge-base location is fixed once in the client config (`serve --wiki-path ~/knowledge`) | Without `-w`, the CLI uses the current directory. `call wiki_write` in a directory with no `.agent-wiki.yaml` quietly creates `wiki/` and `.agent-wiki/` there. A search in such a directory returns `{"results": [], "count": 0}` with exit 0 | Resolve the knowledge base the same way for every call. Refuse when none is found (P1) |
| G2 | Writes go one at a time through the server's `RequestQueue` | Separate processes have no lock. With 30 parallel `call wiki_write`, the log has 30 of 30 lines, but `storage/index.md` lists only 27 of 30 pages | Cross-process write lock (P1) |
| G3 | The client gets each tool's JSON schema and validates arguments | The agent learns tools from `SKILL.md` and references, which are written by hand and have drifted. `SKILL.md` says "Available Tools (18)" and lists legacy names (`wiki_lint`, `wiki_init`, `raw_add`, …) as tools | `agent-wiki tools` and a reference generated from `toolDefinitions()`, with a drift test (P1) |
| G4 | `raw_read` of an image returns an image content block | `call` prints `[image: …]` on stderr, so the agent never sees the image | Print the file's absolute path so the agent opens it with its own reader (P1) |
| G5 | Arguments arrive as structured JSON | Arguments are a JSON string in argv. Long page content means heredoc escaping, and cmd/PowerShell quoting breaks it. Bad JSON prints a 17-line stack trace | `--args-file <path>`, `-` for stdin, a one-line error with exit 2 for bad JSON (P1) |
| G6 | One warm process | Each call is a new Node process (measurements below) | Accepted. Revisit only if hybrid search proves too slow (P3 measures it) |
| G7 | Clients with no local shell can use it: chat apps whose code runs in a remote sandbox, not on the user's machine | They cannot run the CLI on the user's files | Accepted loss (**D1**) |
| G8 | `tools: core` limits what a client sees | `call` ignores `tools: core` (it skips the server's filter) | The skill body teaches the core set and puts the rest in references. Remove `tools: core` with the server (P6) |

### Per-call cost without a warm process

Each figure is wall-clock time for one `agent-wiki call` (or command) on this
container. Node startup alone (`--version`) takes 0.20 s.

| Call | demo (11 pages) | 1,000 pages | 3,000 pages |
|---|---|---|---|
| `wiki_search` | 0.24–0.30 s | 0.39–0.44 s | 0.66–0.72 s |
| `wiki_read` | 0.30 s | 0.26 s | 0.31 s |
| `wiki_write` | — | 0.35 s | 0.67 s |
| `status` | 0.32 s | 0.59 s | 0.82 s |
| `worklist` | 0.35 s | 0.54 s | 0.78 s |

For comparison, a warm in-process search takes 14 ms at 1,000 pages and 37 ms at
3,000 pages.

Under a second per call is small next to a model turn, so no daemon is planned.
Hybrid (embedding) search loads its model in every process. P3 measures that
cost, and if it is seconds, the skill says BM25 is the default.

## Target shape

```
skills/agent-wiki/
  SKILL.md                    trust loop, core tools, how to find the knowledge base
  references/
    tools.md                  generated from toolDefinitions(); every tool and action
    workflows.md              import, refresh, review, disputes, export
    code-analysis.md          COBOL/JCL; read only when the plugins are on
.claude-plugin/
  plugin.json
  marketplace.json            so `/plugin marketplace add xinhuagu/agent-wiki` works
```

`SKILL.md` frontmatter follows the Agent Skills specification:

```yaml
---
name: agent-wiki
description: >
  The LLM wiki that checks itself. Keep a Markdown knowledge base whose pages cite
  their sources: search it, write pages with sources, and see when a page's source
  changed or two pages disagree. Use when the user mentions a knowledge base or
  wiki, asks to add, find or check knowledge, imports documents (files, URLs,
  Confluence, Jira), or parses COBOL/JCL in an agent-wiki workspace.
license: MIT
compatibility: Requires Node.js 22.13+ and the agent-wiki CLI (npm install -g @agent-wiki/cli).
metadata:
  version: "${VERSION}"
allowed-tools: Bash(agent-wiki *)
---
```

The current frontmatter changes in three ways:

- `version` moves under `metadata`, because top-level `version` is not a spec field.
- `allowed-tools` narrows from `[Bash, Read, Write, Glob, Grep]` to the CLI.
  Claude Code grants listed tools without a prompt for the turn, so a bare `Bash`
  or `Write` grant is wider than the skill needs.
- The description leads with what the product is.

The AceClaw copy (`skills/aceclaw/SKILL.md`) merges into this one file if AceClaw
reads the standard fields. If not, it is generated from this file.

The body teaches one loop:

1. Find the knowledge base.
2. `wiki_search`, and read each result's `okf.trust_tier` and the `evidence`
   verdict (`confidence`, `abstain`, `rationale`).
3. `wiki_read`.
4. `wiki_write` with `sources:`, and act on `possible_conflicts`,
   `source_mismatches` and `not_in_sources` in the result.
5. Use `wiki_admin worklist` when asked what needs attention.

Everything else goes in a reference, which the agent opens only when it needs it.

## Phases

Each phase lands as a few small PRs, split by topic. No phase starts until the
previous one is merged with green CI.

### P0 — Freeze MCP (this document)

- No new MCP-only features. No v2 SDK migration. Bug fixes in `serve` only.
- New features go through `handleTool`, so the CLI and the server both get them
  for as long as the server exists.

### P1 — The CLI is the product surface

| PR | Change | Test that proves it |
|---|---|---|
| P1-a | **Knowledge-base resolution (G1)**, in this order: `-w`, then `AGENT_WIKI_PATH`, then the nearest `.agent-wiki.yaml` from the current directory upward, then the default that `agent-wiki use <path>` saves in the user's config. If none is found, every command except `init` and `use` refuses and says how to point at one | `call wiki_write` in an empty directory exits non-zero and leaves the directory empty. Each source in the order wins over the ones after it |
| P1-b | **Write lock (G2).** An exclusive lock file in `.agent-wiki/`, taken around every write tool and every batch that writes. It handles stale locks (dead PID or age) and has a timeout with a clear error | 30 parallel `call wiki_write` processes. The log, the folder index and the caches all list all 30 pages; repeat 10 times |
| P1-c | **Arguments and errors (G5).** `--args-file <path>` and `-` (stdin). Bad JSON gives a one-line error with exit 2 and a usage hint. A tool error exits 1. The output contract: result on stdout, diagnostics on stderr | One contract test per exit code. A page with quotes, backslashes, CJK text and 200 KB of content round-trips through stdin |
| P1-d | **Images (G4).** `raw_read` of an image prints its metadata and the absolute file path | `raw_read` on a PNG prints a path that exists |
| P1-e | **Tool discovery (G3).** `agent-wiki tools [--json]` and `agent-wiki help <tool>` print from `toolDefinitions()`. `references/tools.md` is generated from the same source | A test regenerates the reference and fails on any difference. Every tool or action named in `SKILL.md` exists |

Done so far:

- **P1-a** (`src/kb-resolve.ts`). As planned, with three things settled while writing it:
  - A source that is set but names no knowledge base (`-w` or `AGENT_WIKI_PATH` at a
    directory without `.agent-wiki.yaml`, a saved default that is gone) is an error. It
    does not fall through to the next source.
  - The refusal exits with code 2, the code P1-c gives to a wrong command line.
  - `serve` keeps its fallback to the current directory when nothing is found, so that
    `wiki_admin` `action:init` still works through MCP (P0: no behavior change in `serve`).
    `web` keeps taking a wiki directory with `-w`.
- **P1-b** (`src/write-lock.ts`). `.agent-wiki/write.lock`, taken by the CLI and by the
  server around every write tool and every batch that writes, and by `lint`.
  - The 30-process test passes 10 times over. On the machine it was written on it also
    passed with the lock switched off, so it is not the test that proves the lock. That
    one is 20 processes adding a newer copy of the same raw file at once: without the
    lock, 5 or 6 of the 20 were refused because two had picked the same version name.
  - Added beyond the plan: a count of writes (`.agent-wiki/write.seq`). A server that
    keeps its search index in memory reads it, and builds the index again after another
    process has written.
  - Left open: calls that only read still write derived caches (`.contradiction-index.json`
    and the like) without the lock. They are rebuilt from the pages, so a lost update
    costs a rebuild, not data.

- **P1-c** (`src/cli-args.ts`). As planned, plus:
  - Exit 2 also covers an unknown tool, a required argument that is missing (checked
    against the tool's schema before anything runs, as an MCP client would), a command
    line commander refuses, and no knowledge base (P1-a).
  - stdin is read as a stream. A synchronous read failed with `EAGAIN` on a pipe whose
    writer had not written yet, which the 200 KB test showed at once.
  - A file may carry a byte order mark, UTF-8 or UTF-16, for what PowerShell writes.
    Not tested on Windows itself: CI runs Ubuntu only.
  - `init` says what it made on stdout; it used to say it on stderr.

- **P1-d.** A binary result of `raw_read` has `file`, the absolute path, and so has the
  result of adding or fetching an image. It is in the tool's result, not only in what the
  CLI prints, so an MCP client gets it too. `call` no longer prints a line about the
  image on stderr.
- **P1-e** (`src/tool-docs.ts`). `tools`, `help <tool>` and `references/tools.md` are all
  made from `toolDefinitions()`.
  - `help <name>` also answers for a command, as commander's own `help` did.
  - Outside a knowledge base `tools` lists every tool; inside one, the tools it has.
  - The names test found 18 uses of older tool names in the two `SKILL.md` files
    (`raw_add`, `wiki_lint`, `wiki_search_read`, …). They now use the public names. The
    test also checks every mode, action and argument in a call the skills show.
  - `references/tools-reference.md`, written by hand, stays until P2-b: it has what the
    tools return, which the definitions do not. Its tool names are under the same test.

### P2 — The skill

| PR | Change | Test that proves it |
|---|---|---|
| P2-a | Rewrite `SKILL.md` as above: trust loop first, core tools, the knowledge-base rule from P1-a, long content through stdin | A frontmatter validator: `name` is lowercase letters, digits and hyphens, at most 64 characters, and matches the folder; `description` is at most 1,024 characters; no unknown top-level fields. Every bash block in `SKILL.md` and the references runs against `init --demo`, as `demo.test.ts` does for the README |
| P2-b | Split references: `tools.md` (generated), `workflows.md`, `code-analysis.md` | Every reference named in `SKILL.md` exists, and the install copies it |
| P2-c | **Packaging.** Add `.claude-plugin/marketplace.json`. `agent-wiki install` gets these targets: `claude-code` (installs to `~/.claude/skills/agent-wiki/`), `codex`, `cursor`, `--dir <path>` for anything else, and `aceclaw` (kept). Installing over an older version replaces it and says so | Each target writes the folder the client reads. Reinstalling is idempotent. Codex and Cursor paths are confirmed against their docs in this PR; they are not taken from this plan |

Two inputs could not be fetched from this container while writing:
`agentskills.io/specification` and the Codex skills page. P2-a and P2-c re-check
the spec rules and paths against those pages when they are written.

### P3 — Evaluate before announcing

The skill must be at least as good as the MCP server on the same tasks before
anything says MCP is deprecated.

- **Trigger set.** About 20 prompts that should use the skill ("what does our
  wiki say about X", "add this PDF to the knowledge base") and about 10 that
  should not. Target: at least 90% of the first set triggers, and no more than 1
  of the second set does.
- **Task set.** The README demo loop, run once through MCP and once through the
  skill in Claude Code, a few runs each:
  1. search a stale page and notice it;
  2. fix it from the changed source;
  3. record a dispute;
  4. clear the worklist.

  Compare task success, number of calls, tokens, and wall time.
- **Hybrid search.** Time a cold `wiki_search` with embeddings on. If it takes
  seconds, the skill says BM25 is the default and hybrid is opt-in.
- **Gate.** The skill matches or beats MCP on task success. Results go in
  `docs/skill-eval.md`.

### P4 — Positioning

- **README.** "Connect your agent" becomes "Install the skill": one command per
  client, Claude Code first. MCP setup moves to a collapsed "Legacy: MCP server"
  block. `demo.test.ts` checks that the demo comes before this heading, so the
  test changes with it.
- **package.json.** The description says "Agent Skill and CLI". Keywords gain
  `agent-skills`, `skill` and `claude-code-plugin`, and `mcp-server` is dropped.
- **Badges and docs.** The MCP badge goes. `docs/tools.md` describes tools as CLI
  calls.
- **GitHub About and topics.** These are public settings, so they need the owner's
  confirmation. The topics swap `mcp-server` for `agent-skills`.
- **Listings.** Submit to the skill and plugin directories in place of MCP
  registries.

### P5 — Deprecate MCP

- `serve` prints one deprecation line on **stderr**, because stdout is the
  protocol channel. The line names the skill install command.
- The window lasts two minor releases and at least three months (**D1**).

### P6 — Remove MCP (1.0)

- Delete the following:
  - `serve`, `createServer`, `runServer`, and the MCP request handlers;
  - the `agent-wiki-mcp` bin;
  - the `@modelcontextprotocol/sdk` dependency;
  - the MCP-only tests in `server.test.ts`;
  - `tools: core` and `AGENT_WIKI_TOOLS`.
- Move `handleTool` and `toolDefinitions` from `src/server.ts` to `src/tools.ts`.
  The CLI and tests import them from there.
- Release 1.0. The tool names and JSON results are the stable contract from then on.

## Decisions

Settled on 2026-12-07.

- **D1 — MCP is removed at 1.0**, after the P5 window. It is not removed before
  the CLI gaps (P1) are fixed and the skill has passed P3.
  - Why not keep it frozen: a frozen 1.x server speaks 2025-11-25 while clients
    move to 2026-07-28, so it slowly goes out of date instead of staying "done".
  - What we lose is G7: chat apps with no local shell.
- **D2 — The package is `@agent-wiki/cli`.** The rename was first planned for P5
  and was brought forward to 0.23, so fewer links to the old name build up.
  `@agent-wiki/mcp` is deprecated and points to it.
  - Why: `@agent-wiki/mcp` names the interface we are leaving.
  - The unscoped `agent-wiki` is taken on npm (0.3.2).
- **D3 — Both ways to set the default knowledge base:** `agent-wiki use <path>`
  with a user config file, and `AGENT_WIKI_PATH` plus walking upward, in the P1-a
  order. A skill has no per-client config to hold the path.
- **D4 — Clients at launch:** Claude Code (plugin and marketplace), Codex, Cursor
  and the generic `--dir`. AceClaw is kept.

## Risks

| Risk | Mitigation |
|---|---|
| The skill does not trigger, so the agent never looks at the wiki | P3 trigger set. Keep the description specific. The README shows a one-line `AGENTS.md`/`CLAUDE.md` hint users can add themselves (install never edits those files) |
| Permission prompts on every call | `allowed-tools: Bash(agent-wiki *)` in Claude Code. The README says how to allow the command in clients without that field |
| A write in the wrong directory | P1-a refuses when no knowledge base is found, in place of the current silent create |
| Lost updates under parallel agents | P1-b lock and its 30-process test |
| Quoting breaks on Windows | P1-c stdin and `--args-file`. The skill always uses stdin for page content |
| Existing MCP users break on upgrade | P5 window, the stderr notice, and the npm deprecation message. No removal before 1.0 |
| Users of chat apps without a shell lose access | Accepted (**D1**), and stated in the README's "Status and limits" |

## Not in this plan

- An MCP server that serves the skill: the v2 SDK has a skills extension, and
  Claude Code can load skills from MCP servers. That keeps the server we are
  dropping.
- A resident daemon for warm caches. Measurements above show it is not needed.
- Changes to the engine, the checks, OKF or the plugins.
