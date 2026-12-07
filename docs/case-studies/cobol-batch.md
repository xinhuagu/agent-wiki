# Case study: a COBOL batch system

agent-wiki does not need a language plugin, and loads none unless a workspace names one. This page shows what one adds, on the code where it is hardest to say what a piece of knowledge rests on: a mainframe batch system, COBOL programs run by JCL jobs.

The point of the case is not COBOL. A parser, not a model, reads the code, so every relation it reports comes from a line of source. The pages it writes cite those files like any other page, which means agent-wiki's search evidence, source drift and worklist work on them unchanged: when a program changes, the pages built from it are due again, and search stops vouching for them until they are rebuilt.

The sources are in [`cobol-batch/`](cobol-batch/): a copybook, two programs that copy it, and the job that runs both.

| File | What it is |
|------|------------|
| `EMP-REC.cpy` | The employee record layout |
| `PAYCALC.cbl` | Reads the employee file (DD `EMPIN`), calls `TAXCALC`, writes net pay (DD `PAYOUT`) |
| `PAYRPT.cbl` | Reads the employee file and totals salaries |
| `PAYJOB.jcl` | Runs `PAYCALC` and then `PAYRPT`, with `EMPIN` as `PROD.EMP.MASTER` |

## Turn the plugins on

```bash
agent-wiki init payroll
cd payroll
cp path/to/docs/case-studies/cobol-batch/* .
```

Without a plugin, the code tools are not listed, and calling one says what to do:

```text
$ agent-wiki call code_parse '{"path":"PAYCALC.cbl"}'
Error: The code tools need a language plugin, and this workspace uses none. This version has cobol (.cbl, .cob, .cpy) and jcl (.jcl, .proc, .prc); to use them, add `plugins: [cobol, jcl]` to .agent-wiki.yaml (or set AGENT_WIKI_PLUGINS=cobol,jcl).
```

Add the line to `.agent-wiki.yaml`:

```yaml
plugins: [cobol, jcl]
```

## Parse the sources

```bash
for f in EMP-REC.cpy PAYCALC.cbl PAYRPT.cbl PAYJOB.jcl; do agent-wiki raw-add $f; done
for f in EMP-REC.cpy PAYCALC.cbl PAYRPT.cbl PAYJOB.jcl; do agent-wiki call code_parse "{\"path\":\"$f\"}"; done
```

Each parse saves the parsed forms under `raw/parsed/<plugin>/` and writes pages, each citing the files it was built from:

```text
wiki/cobol/copybooks/emp-rec.md
wiki/cobol/programs/paycalc.md
wiki/cobol/programs/payrpt.md
wiki/cobol/call-graph.md
wiki/cobol/system-map.md
wiki/cobol/field-lineage.md
wiki/jcl/jobs/payjob.md
wiki/jcl/batch-flow.md
```

The job page links each step to the page of the program it runs. A step's DD names meet the programs' `SELECT ... ASSIGN TO`, so the batch flow knows that `CALC` reads `PROD.EMP.MASTER` because `PAYCALC` opens `EMPIN` for input.

## Ask what a change reaches

```bash
agent-wiki call code_query '{"query_type":"impact","node_id":"EMP-REC"}'
```

The answer is JSON. Summarized, it reads:

| Depth | Reached | Through |
|-------|---------|---------|
| 1 | `program:PAYCALC`, `program:PAYRPT` | `COPY EMP-REC` |
| 2 | `step:PAYJOB.CALC`, `step:PAYJOB.REPORT` | `EXEC PGM=` |
| 3 | `job:PAYJOB` | the job's steps |

Every edge is `deterministic`, so the evidence is `strong`. A reference the parser could not resolve is not hidden: `TAXCALC` was never parsed, and the answer says so in its diagnostics. Asking from the dataset, `dataset:PROD.EMP.MASTER`, reaches the two steps, the two programs that open it, and the job.

`field_lineage` follows one field across programs: through a shared copybook, `CALL ... USING`, and DB2 tables.

```bash
agent-wiki call code_query '{"query_type":"field_lineage","field_name":"EMP-SALARY"}'
```

Here it finds one deterministic match, the copybook field both programs share; its summary shows which families had anything to look in (here only the copybook one: no `CALL ... USING` passes the field, and there is no DB2).

## When a source changes

`PAYCALC` now calls `TAXCALC2` with the department as well. Adding the new file makes it the next version of the old one:

```text
$ agent-wiki raw-add PAYCALC.cbl
Added raw/PAYCALC_v2.cbl, a newer version of raw/PAYCALC.cbl.
5 page(s) were written from an earlier version and are due for a rewrite:
  cobol/call-graph.md
  cobol/field-lineage.md
  cobol/programs/paycalc.md
  cobol/system-map.md
  jcl/batch-flow.md
```

Search still finds the program page, but no longer vouches for it:

```text
$ agent-wiki search "PAYCALC tax"
  [4.62] cobol/programs/paycalc.md
  ...
Confidence: weak. Top match clearly dominates (4.62 vs 0.52). Source drift: cited raw source has changed since this page was written (wiki/cobol/programs/paycalc.md: raw/PAYCALC.cbl has a newer version (raw/PAYCALC_v2.cbl) added after this page was written; ...).
```

The worklist has the five pages. Here, rewriting a page means parsing the new version: `code_parse` on `PAYCALC_v2.cbl` writes the pages again, sealed against the new file, and the worklist is empty again. That is the same loop as for a page an agent wrote from a runbook. Only the writer is a parser.

The new version replaces the old one in what the plugins build. `PAYCALC.cbl` and its parsed form stay in `raw/`, and `code_query` on that path still answers. But the graph, the call graph and field lineage are built from `PAYCALC_v2.cbl` only: `TAXCALC2` is the unresolved call now, and `TAXCALC` is gone. A copybook or a PROC member works the same way: `EMP-REC_v2.cpy` is copybook `EMP-REC`, on its page `cobol/copybooks/emp-rec.md`. Parsing `PAYCALC.cbl` again after that refreshes its parsed form but leaves the pages alone: they are `PAYCALC_v2.cbl`'s, and the result says so (`newerVersion`).

## What the plugins read

| Plugin | Reads | What it compiles |
|--------|-------|------------------|
| `cobol` | `.cbl`, `.cob`, `.cpy` | AST parser (fixed format with mainframe sequence areas, and free format). Programs, copybooks, sections, `CALL` (with dynamic-call constant propagation), `COPY` / `REPLACING`, `EXEC SQL` (DB2 column-level host-variable pairing), `EXEC CICS`, file access modes. Field lineage in three families: shared-copybook reuse (deterministic and inferred), `CALL ... USING` boundaries, cross-program DB2 flow. |
| `jcl` | `.jcl`, `.proc`, `.prc` | Jobs, steps and DD statements; symbols (`SET`, PROC defaults, EXEC values); in-stream and cataloged PROCs expanded with DD and parameter overrides; `INCLUDE`; `IF`/`ELSE` and `COND`; backward references; temporary and GDG datasets; the program a TSO (`RUN PROGRAM`) or IMS step starts. Job, PROC and batch-flow pages. With the COBOL graph, impact goes from a copybook to the jobs. |

`impact` without `language` reads every plugin's graph together, which is how a copybook reaches a job. The design and its status are in the [legacy code knowledge compiler PRD](../legacy-code-knowledge-compiler-prd.md).

## How precision is measured

The field-lineage decisions (precision gates, the dynamic-call resolver, DB2 column pairing) are checked against ground-truth fixtures by a [precision / recall harness](../field-lineage-eval.md), and every change runs against a committed slice of the NIST COBOL test suite as a regression anchor.

## Writing a plugin

A plugin parses files into a shared, language-neutral model, writes pages and builds a graph; it can add its own `code_query` types, as COBOL adds `field_lineage`. See [Code analysis plugins](../code-analysis-plugins.md).
