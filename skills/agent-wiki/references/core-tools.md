# agent-wiki with the core tools

A server set to `tools: core` (in `.agent-wiki.yaml`, or `AGENT_WIKI_TOOLS=core`) lists six
tools, and `wiki_admin` with six actions. This is everything they do. Over the CLI, call
them as `agent-wiki call <tool> '<json>'`; over MCP, by name with the same arguments.

| To | Tool | Arguments |
|----|------|-----------|
| Put a source in | `raw_ingest` | `{"mode":"add","filename":"runbook.md","source_path":"/abs/path/runbook.md"}`; `"content":"..."` instead of a path; `{"mode":"fetch","url":"https://..."}` for a URL. Add `"auto_version":true` when a newer copy of a file already in `raw/` arrives. |
| Read a source | `raw_read` | `{"filename":"runbook.md"}`. PDF, DOCX, XLSX and PPTX come back as text; page with `pages`, `sheet`, or `offset` and `limit`. |
| Read a page | `wiki_read` | `{"page":"upload-size-limit.md"}`, or `{"pages":[...]}` for several; `"section":"## Limits"` for one part. |
| Write a page | `wiki_write` | `{"page":"upload-size-limit.md","content":"---\ntitle: Upload size limit\nsources: [raw/runbook.md]\n---\n..."}` |
| Ask | `wiki_search` | `{"query":"upload size limit","read_top_n":3}` |
| Look after the wiki | `wiki_admin` | `{"action":"worklist"}`, and the actions below |

## The loop

1. **Start** with `{"action":"status"}`: how many pages, how many cite sources, what is due.
2. **Put material in** with `raw_ingest`, then `raw_read` it. Files in `raw/` never change.
3. **Write** what it says with `wiki_write`. List every raw file the page rests on in
   `sources`: the page is sealed against them, and is flagged when one changes. A page that
   only combines other pages says `synthesis: true` instead.
4. **Read the write result.** `possible_conflicts` lists related pages that say otherwise,
   with both passages. The write went through; decide which page is right (step 7).
   `source_mismatches` lists what the page states otherwise than a raw file it cites:
   read that file again and correct the page. `not_in_sources` lists values none of its
   sources contains: cite where each comes from, or correct it.
5. **Answer questions** with `wiki_search`. Read `evidence.confidence` before you use the
   answer: `strong` can be relied on; `weak` means the pages disagree or a source moved on,
   and the rationale says which; `abstain` means nothing matched, and `knowledge_gap`
   suggests the page to write.
6. **See what is due** with `{"action":"worklist"}` and work from the top. Each item says
   why and what to do:
   - `rewrite`: a source the page cites changed, or the page says otherwise than it.
     `raw_read` it again and rewrite the page.
   - `reconcile`: two pages disagree. See step 7.
   - `review`: a page someone reviewed was rewritten since, or it states a value none of
     its sources contains. Review it and `verify` it if it holds.
   - `ingest`: a raw file no page cites. Read it and write what it says.
7. **Settle a disagreement** with `{"action":"reconcile","page_a":"a.md","page_b":"b.md"}`,
   which shows both claims and the sources of each. Judge from the sources, then record it:
   add `"winner":"a.md","note":"why"`. Neither page is edited; edit the losing one yourself.
8. **Record a disagreement lint does not see** with
   `{"action":"dispute","page_a":"a.md","page_b":"b.md","excerpt_a":"...","excerpt_b":"...","by":"my-agent/1.0","note":"why"}`.
   Copy each excerpt word for word from its page. It closes by itself when either passage
   changes.
9. **Record a review** with `{"action":"verify","page":"a.md","by":"human:ana"}` when a
   person checked the page against its sources. An agent records itself as
   `<producer>/<version>`; only `human:` gives the human-reviewed tier.
10. **Check everything** with `{"action":"lint"}` now and then: contradictions, broken
    links, orphan pages, raw files that changed on disk.

## What is not here

Listing pages, the link graph, deleting pages, code parsing, rebuilds, and OKF import and
export are refused under `tools: core`, with a message that says so. If the work needs
them, the server's owner sets `tools: all`.
