# Configuration

## `.agent-wiki.yaml`

```yaml
version: "2"

# Wiki data paths (optional — defaults shown)
wiki:
  workspace: ./data               # separate data directory
  path: "wiki/"                   # wiki pages directory name
  raw_path: "raw/"                # raw sources directory name
  schemas_path: "schemas/"        # entity templates directory name

# Tools the MCP server lists (optional — default shown)
tools: all                        # or core: six tools for the common work, see below

# Language plugins (optional — none by default)
plugins: []                       # e.g. [cobol, jcl]: parse code into pages, see below

# Lint settings (optional — defaults shown)
lint:
  check_orphans: true
  check_stale_days: 30
  check_missing_sources: true
  check_contradictions: true
  check_sources: true             # read each page against the raw files it cites (docs/source-check.md)
  check_integrity: true
  units: []                       # more units for contradiction detection, see below

# Hybrid BM25+vector search (optional — off by default).
# Needs an embedding package next to agent-wiki: npm install @huggingface/transformers
# (see docs/tools.md#hybrid-bm25vector-search).
search:
  hybrid: false                   # set to true to enable semantic re-ranking
  model: "Xenova/all-MiniLM-L6-v2"  # sentence-transformer model (~90 MB)
  bm25_weight: 0.5                # BM25 score weight in final blend (0–1)
  vector_weight: 0.5              # cosine similarity weight in final blend (0–1)

# Atlassian integration (optional)
atlassian:
  allowed_hosts:
    - your-company.atlassian.net
  max_pages: 100                  # Confluence recursion limit
  max_attachment_size: 10485760   # 10 MB max per Jira attachment

# raw_ingest mode:fetch limits (optional — defaults shown)
fetch:
  allow_private_networks: false   # true lets a URL reach localhost and private addresses
  max_bytes: 104857600            # 100 MB per download
  timeout_ms: 120000              # the whole download, redirects included

# Security (optional)
security:
  allowed_source_dirs:            # restrict raw_ingest mode:add source_path
    - /home/user/documents        # absolute path
    - ../shared-data              # relative to config root
```

### `tools`

`all` (the default) lists every tool. `core` lists six: `raw_ingest`, `raw_read`,
`wiki_read`, `wiki_write`, `wiki_search` and `wiki_admin`, the last with the actions
`worklist`, `status`, `lint`, `verify`, `reconcile` and `dispute` only. Anything else is
refused with a message that names this setting. Only the list changes, not what a tool
does, and the `agent-wiki` CLI is not limited. `AGENT_WIKI_TOOLS=core` or `=all` in the
server's environment overrides the file, for an MCP client configuration:

```json
{ "mcpServers": { "agent-wiki": { "command": "agent-wiki", "args": ["serve", "-w", "/path/to/kb"], "env": { "AGENT_WIKI_TOOLS": "core" } } } }
```

### `plugins`

The language plugins the workspace uses. None by default: the core loads no plugin, and
the MCP server lists no code tool. Each one named is loaded the first time a tool runs,
and `code_parse` and `code_query` are listed with the languages it reads. This version
ships two:

| Plugin | Reads | Compiles |
|--------|-------|----------|
| `cobol` | `.cbl`, `.cob`, `.cpy` | programs, copybooks, the CALL/COPY graph, field lineage |
| `jcl` | `.jcl`, `.proc`, `.prc` | jobs, steps, PROCs, datasets; linked to the COBOL programs they run |

```yaml
plugins: [cobol, jcl]             # or one string: "cobol, jcl"
```

`AGENT_WIKI_PLUGINS=cobol,jcl` in the server's environment overrides the file;
`AGENT_WIKI_PLUGINS=` (empty) turns them all off. Only this setting turns a plugin on. A
workspace that sets neither uses none, also when `raw/parsed/<plugin>/` has output from an
earlier version, which turned plugins on by itself: `agent-wiki status` (and the server, when
it starts) then names those plugins and the line to add. A name this version does not have
is reported by `status` and otherwise left out. What a plugin adds is shown
in the [COBOL case study](case-studies/cobol-batch.md); how to write one, in
[Code analysis plugins](code-analysis-plugins.md).

### `lint.units`

Contradiction detection compares two numbers only when they have a unit it knows; the
default set is in [tools.md](tools.md#contradictions). Add the units your pages use:

```yaml
lint:
  units:
    - rps                         # a unit of its own: compared only with rps
    - name: krps                  # a multiple of another unit:
      as: rps                     #   "2 krps" and "2000 rps" agree
      factor: 1000
    - name: sprints               # "as" may name a default unit too:
      as: weeks                   #   "3 sprints" and "6 weeks" agree
      factor: 2
```

A unit is matched after a number, without regard to case. `as` without a known unit
makes a dimension of its own under that name.

## Environment Variables

### Atlassian

```bash
export CONFLUENCE_API_TOKEN="email@company.com:your-api-token"
export JIRA_API_TOKEN="email@company.com:your-api-token"
```

### Knowledge base

```bash
export AGENT_WIKI_PATH="/path/to/knowledge"   # the directory that holds .agent-wiki.yaml
```

See [Which knowledge base a command uses](#which-knowledge-base-a-command-uses).

### Workspace

```bash
export AGENT_WIKI_WORKSPACE="/path/to/data"
```

### Write lock

```bash
export AGENT_WIKI_LOCK_TIMEOUT_MS=120000   # how long a write waits for another to finish (default shown)
```

See [Writing from several processes](#writing-from-several-processes).

### Fetch

```bash
export AGENT_WIKI_FETCH_ALLOW_PRIVATE_NETWORKS=true   # overrides fetch.allow_private_networks
```

Resolution priority: CLI `--workspace` > `AGENT_WIKI_WORKSPACE` env > config file > config root.

### Tool list

```bash
export AGENT_WIKI_TOOLS=core      # or all; overrides `tools` in .agent-wiki.yaml
```

### Language plugins

```bash
export AGENT_WIKI_PLUGINS=cobol,jcl   # overrides `plugins` in .agent-wiki.yaml; empty for none
```

## Workspace Separation

Code and data live in separate directories. The tool is stateless — all state lives in the workspace:

```
npx @agent-wiki/cli serve --wiki-path ./config --workspace ./data
```

This creates:

```
./data/
  wiki/     # compiled knowledge pages
  raw/      # immutable source documents
  schemas/  # entity type templates
```

## Security

- **Directory traversal protection** — all user-supplied page/filename paths go through `safePath()`, which rejects `../`, absolute paths, and null bytes
- **Source path restriction** — `raw_ingest` with `mode: "add"` and `source_path` is restricted to workspace directory by default; configurable via `security.allowed_source_dirs`
- **Atlassian host allowlist** — `atlassian.allowed_hosts` prevents SSRF; requests to non-listed hosts are rejected
- **Fetch limits** — `raw_ingest` with `mode: "fetch"` downloads a URL the agent may have read in a document, so it is held to limits. Only `http` and `https`. Every address the host resolves to is checked, and so is every redirect target (at most 5). Loopback and private addresses (`localhost`, `10/8`, `172.16/12`, `192.168/16`, `fc00::/7`, …) are refused unless `fetch.allow_private_networks` is true; link-local addresses, where cloud metadata services listen (`169.254.169.254`), are always refused. Downloads stop at `fetch.max_bytes` and `fetch.timeout_ms`, and a stopped download leaves no file. When a host name does not resolve locally but an `HTTPS_PROXY` / `HTTP_PROXY` is set, the proxy is left to resolve it and to control where it may go.
- **No secrets in code** — auth tokens are read from environment variables only

## Which knowledge base a command uses

A knowledge base is a directory that holds `.agent-wiki.yaml`. Every command except `init`
and `use` works on one, and finds it in this order. The first that is set wins:

1. `-w, --wiki-path <path>`
2. the `AGENT_WIKI_PATH` environment variable
3. the nearest `.agent-wiki.yaml`, from the current directory upward
4. the default saved with `agent-wiki use <path>`

When none of these names a knowledge base, the command stops with exit code 2 and writes
nothing. It does not make a knowledge base out of the current directory; `agent-wiki init`
does that. A source that is set but wrong is an error too: with `AGENT_WIKI_PATH` pointing
at a directory that has no `.agent-wiki.yaml`, a command fails; it does not go on to look
around the current directory.

```bash
agent-wiki use ~/knowledge   # save the default
agent-wiki use               # which knowledge base a command run here would use, and why
agent-wiki use --clear       # forget the default
```

The default is kept in `$XDG_CONFIG_HOME/agent-wiki/config.json` (`~/.config/agent-wiki/config.json`
when that is not set; `%APPDATA%\agent-wiki\config.json` on Windows).

Two commands differ:

- `serve` uses the path given with `-w` as it is. With none it looks in the same order, and
  falls back to the current directory when nothing is found, so that a client can start the
  server first and call `wiki_admin` `action:init` after.
- `web` takes the wiki directory itself with `-w`, because it shows any directory of
  Markdown. With none it shows the `wiki/` of the knowledge base found as above, else the
  current directory.

## Writing from several processes

Each CLI call is a process of its own, so two agents, or one agent that runs calls in
parallel, can write at the same time. agent-wiki lets one of them write at a time:

- A call that writes takes the lock file `.agent-wiki/write.lock` in the workspace, and
  removes it when done. The others wait their turn. Calls that only read do not wait.
- A call that has waited `AGENT_WIKI_LOCK_TIMEOUT_MS` (default 120 s) fails with exit
  code 1 and says which process holds the lock and what it is running. A long import
  (`raw_ingest` from Confluence, `raw-refresh`) holds the lock while it fetches.
- A lock whose process is gone is taken over at once. A lock taken on another machine (a
  shared drive) is taken over when it has not been touched for 10 minutes; a live holder
  touches its lock every few seconds.
- The MCP server takes the same lock, so a server and CLI calls can share a workspace. The
  server keeps its search index in memory, and builds it again when another process has
  written (it reads the count in `.agent-wiki/write.seq`).

`init` adds both files to `.gitignore`. In a knowledge base made before this version, add
the lines yourself:

```
.agent-wiki/write.lock*
.agent-wiki/write.seq
```

Not covered: an editor or `git pull` that changes files while a call writes. Those do not
take the lock.

## CLI Reference

```bash
# MCP Server
agent-wiki serve                              # start MCP server (stdio)
agent-wiki serve --workspace ./data           # separate data directory

# Knowledge base management
agent-wiki init ./my-kb                       # initialize new knowledge base (refuses one that exists)
agent-wiki init ./demo --demo                 # a small invented example, with a newer source in inbox/ to add
agent-wiki use ~/knowledge                    # the default knowledge base, for commands run outside one
agent-wiki use                                # which knowledge base a command run here would use, and why
agent-wiki search "yolo"                      # search wiki, with how far to trust the answer
agent-wiki worklist                           # what is due, most urgent first
agent-wiki status                             # pages, raw files, what is due, last lint, on one screen
agent-wiki list                               # list all pages
agent-wiki list --type concept                # filter by type
agent-wiki raw-add notes/runbook.md           # add a source; a taken name is added as its next version,
                                              # and the pages written from the earlier one are listed
agent-wiki raw-list                           # list raw sources
agent-wiki raw-verify                         # verify raw file integrity
agent-wiki lint                               # run health checks

# What the tools are
agent-wiki tools                              # the tools, one line each (--json: their schemas)
agent-wiki help wiki_write                    # one tool: what it does, its arguments, an example
agent-wiki help raw-add                       # or one command

# Direct tool call
agent-wiki call wiki_search '{"query":"yolo"}'
agent-wiki call raw_ingest '{"mode":"add","filename":"doc.pdf","source_path":"/path/to/file"}'
agent-wiki call code_parse '{"path":"PAYROLL.cbl"}'   # with plugins: [cobol]
agent-wiki call wiki_list                     # no args needed

# Skill installation
agent-wiki install aceclaw                    # install as AceClaw skill
agent-wiki install aceclaw --wiki-path ./kb   # with custom wiki path
agent-wiki install claude-code                # install as Claude Code plugin

# JSON output (all subcommands)
agent-wiki list --json                        # structured JSON output
agent-wiki search "yolo" --json              # the wiki_search result: results, evidence, knowledge_gap
agent-wiki lint --json
```

### `call` command

The `call` command provides direct access to all public MCP tools without running the server. The arguments are one
JSON object, given in one of three ways:

```bash
agent-wiki call <tool_name> '<json_args>' [-w <wiki-path>] [--workspace <path>]   # on the command line
agent-wiki call <tool_name> --args-file args.json                                 # in a file
agent-wiki call <tool_name> - < args.json                                         # on stdin
```

Use a file or stdin for anything longer than a line, page content above all: the shell then has nothing to quote.
bash needs quotes and backslashes escaped, and cmd and PowerShell change them in ways of their own. A file may be
UTF-8, with or without a byte order mark, or UTF-16 with one (what PowerShell's `>` writes).

```bash
cat > page.json <<'JSON'
{ "page": "upload-size-limit.md", "content": "# Upload size limit\n\nUploads over 50 MB are refused.", "sources": ["upload-limit-memo-2019.md"] }
JSON
agent-wiki call wiki_write --args-file page.json
```

This is the primary interface used by Claude Code and AceClaw skills. Without `-w`, the knowledge base is found as
described in [Which knowledge base a command uses](#which-knowledge-base-a-command-uses).

### `tools` and `help`

`agent-wiki tools` lists the tools `call` runs. Inside a knowledge base it lists the tools that knowledge base has:
the code tools appear only with a [language plugin](#plugins) on. Outside one it lists them all. `agent-wiki help <tool>`
prints one tool's description, its arguments with their types, and a minimal call. Both print the tool definitions
the MCP server serves, so they describe the installed version; `--json` gives the definitions themselves.

The skill's reference, `skills/agent-wiki/references/tools.md`, is generated from the same definitions
(`npm run gen:tools`), and a test fails when it is not what they generate.

### Images

`call` prints text. Where an MCP client would get an image block (`raw_read` of an image, or adding one), the result
has `file`, the absolute path of the image in `raw/`: open it with a tool that reads images.

### Output and exit codes

Every command keeps to this:

- The result is printed on **stdout**, and nothing else is. For `call`, and for any command with `--json`, it is JSON.
- Anything said about the run goes to **stderr**. An error is one line, `Error: ...`.

| Exit code | Meaning | Examples |
|---|---|---|
| 0 | Done | |
| 1 | The tool or the knowledge base refused or failed | a page that is not there, a raw file that exists already, a bundle that is not conformant, a write lock not free in time |
| 2 | The command was wrong, and nothing was done | arguments that are not JSON or not an object, a required argument missing, an unknown tool or option, no knowledge base found |

### `install` command

One-command installation as a native skill for supported agent harnesses:

| Target | What it does |
|--------|-------------|
| `aceclaw` | Copies SKILL.md to `~/.aceclaw/skills/agent-wiki/`, adds MCP server to `~/.aceclaw/mcp-servers.json` |
| `claude-code` | Copies plugin to `~/.claude/plugins/agent-wiki/` (load with `claude --plugin-dir ~/.claude/plugins/agent-wiki`) |
