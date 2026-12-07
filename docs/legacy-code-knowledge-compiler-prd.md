# PRD: Legacy Code Knowledge Compiler

## Status

Draft

## Summary

Build a vertical product line inside `agent-wiki` that compiles legacy systems
into a durable, queryable, evidence-backed knowledge base. The initial focus is
COBOL-centric systems and adjacent operational artifacts such as copybooks, JCL,
batch structure, file interfaces, and database usage.

This product line should turn a pile of legacy assets into:

- structured wiki pages
- machine-readable dependency and lineage graphs
- grounded retrieval surfaces
- impact-analysis outputs
- explicit uncertainty signals where understanding is incomplete

## Problem

Legacy systems are usually maintained through:

- fragmented documents
- code-level tribal knowledge
- batch scripts and deployment artifacts
- institutional memory trapped in senior engineers

Teams struggle with:

- onboarding new maintainers
- estimating change impact
- identifying shared copybooks and common data structures
- tracing field movement across programs and jobs
- modernization and migration planning
- answering audit and operations questions with evidence

Generic search and generic code assistants help at the margin, but they often
fail at two things that matter most in this space:

- grounding answers in system structure and source evidence
- surfacing uncertainty when the system model is incomplete

## Product Goal

Create a compiler-like pipeline that transforms raw legacy system assets into a
knowledge model that supports:

- system understanding
- maintenance
- change impact analysis
- modernization planning
- auditability

## Users

Primary users:

- legacy application maintainers
- modernization teams
- enterprise architects
- platform and reliability teams supporting batch systems
- consulting and outsourcing teams inheriting systems

Secondary users:

- engineering managers
- audit and risk partners
- internal documentation and knowledge management teams

## Initial Scope

The first supported vertical is COBOL-based systems.

In scope for the first major phase:

- COBOL programs
- COBOL copybooks
- procedure sections and paragraphs
- variables and data items
- CALL / PERFORM / COPY relationships
- generated program and copybook wiki pages
- aggregate call graph pages
- variable trace queries

Next-in-scope after core COBOL:

- JCL jobs and steps
- job-to-program invocation mapping
- dataset / file usage
- DB2 and CICS references where detectable
- batch flow aggregation

Out of scope for the initial phase:

- broad multi-language support beyond one deep wedge
- source-to-source code migration
- automatic code rewriting
- full runtime observability ingestion

## Product Thesis

The product is not a code summarizer.

It is a knowledge compiler for legacy systems.

That means:

1. parse source artifacts deterministically
2. normalize them into a stable intermediate model
3. resolve cross-file and cross-runtime relationships
4. emit human-readable knowledge pages and machine-readable graph outputs
5. expose confidence gaps, unresolved references, and unsupported claims

## Core Use Cases

### 1. Understand a program quickly

A maintainer should be able to ingest a COBOL program and get:

- structure
- paragraphs and sections
- copybook dependencies
- key data items
- likely call targets
- related wiki pages

### 2. Trace a field or variable

A user should be able to ask:

- where is `WS-TOTAL-SALARY` read and written?
- which procedures mutate a control field?
- where is a particular record layout shared?

### 3. Build a system map

A team should be able to compile multiple programs and produce:

- call graph
- shared copybook graph
- job/step/program graph
- file and table usage map

### 4. Estimate change impact

A user should be able to ask:

- if I change this copybook, what programs are affected?
- if I modify this field, what downstream jobs or reports might break?
- what batch steps depend on this program?

### 5. Support modernization work

A team should be able to use the compiled knowledge base to identify:

- tightly coupled areas
- shared schemas and copybooks
- dead or low-visibility programs
- migration candidates and risk clusters

## User Value

The system should reduce time and uncertainty in:

- onboarding
- incident response
- maintenance planning
- impact analysis
- modernization discovery

The strongest value proposition is not convenience. It is reduced risk with
traceable evidence.

## Current Starting Point

The current `agent-wiki` codebase already provides:

- a plugin architecture for code analysis
- a COBOL parser and normalized model path
- variable tracing
- wiki page generation for programs and copybooks
- aggregate call graph generation
- raw source storage and provenance
- wiki generation and search surfaces

This PRD extends that foundation into a deeper vertical product.

## Product Requirements

### A. Deterministic extraction first

The core facts must come from deterministic parsing and resolution wherever
possible.

Examples:

- program IDs
- sections and paragraphs
- data items
- CALL / PERFORM / COPY relationships
- file and table references where parseable

Agent synthesis may add summaries and semantic grouping, but it must not be the
sole source of core structural facts.

### B. Stable intermediate model

The compiler must maintain a normalized, machine-readable model across files and
artifacts, not only emit Markdown pages.

The model should eventually represent entities such as:

- program
- copybook
- job
- step
- file or dataset
- table
- field
- procedure
- dependency edge

### C. Cross-artifact resolution

The system must move beyond single-file analysis.

It should resolve:

- copybook reuse across programs
- program invocation across jobs and steps
- field definitions shared across copybooks and records
- file and table access patterns across the system

### D. Evidence-backed outputs

Every generated page or impact result should retain links to its sources:

- raw source file
- source location where feasible
- generated model artifact

### E. Uncertainty visibility

The system must explicitly surface:

- unresolved call targets
- unresolved copybook references
- ambiguous field mappings
- inferred relationships with lower confidence

This is important both for trust and for agent behavior.

## Functional Requirements

### Phase 1: COBOL core compiler — **delivered**

- Parse `.cbl`, `.cob`, `.cpy` (fixed-format with alphanumeric sequence areas + free-format)
- Normalize program structure into `CobolCodeModel` and the language-agnostic `NormalizedCodeModel`
- Generate program and copybook wiki pages with External Dependencies blocks (DB2 / CICS / file access)
- Build aggregate call graph page (`wiki/cobol/call-graph.md`)
- Support variable tracing and intra-program dataflow edges (MOVE/COMPUTE/EXEC SQL host vars/CALL USING)
- Persist parse and model artifacts to `raw/parsed/cobol/`, with load-time schema migration for older artifacts

### Phase 2: Batch/runtime compiler — **delivered**

- Parse JCL jobs and steps
- Map job step -> invoked program
- Extract datasets and file references
- Generate batch-flow wiki pages
- Build job/program/file relationship graph

Plan (as written before the work; what was built follows it):

- A `jcl` plugin with its own parser, for `.jcl`, `.proc` and `.prc` files. It reads JOB, EXEC `PGM=` and `PROC=`, DD (DSN, DISP, `&&` temporary datasets, relative GDG generations, DUMMY, SYSOUT, in-stream `*` and DATA, backward references `*.STEP.DD`, concatenations), continuation lines, comments, in-stream and cataloged PROC/PEND, INCLUDE, SET and symbolic parameters, JCLLIB, IF/THEN/ELSE/ENDIF and COND. What it does not understand becomes a diagnostic, never a silent skip.
- Model in `raw/parsed/jcl/<file>.<ext>.model.json` (the extension is kept, so a job `PAY.jcl` and a PROC `PAY.proc` are saved apart): jobs, their steps in order, each step's DD statements; procs; includes.
- Graph: Job →`EXECUTES`→ Step →`EXECUTES`→ Program, and Step →`READS_WRITES`→ Dataset, with the use taken from DISP (NEW creates, MOD extends, OLD exclusive, SHR reads), or for a UNIX file from PATHOPTS (ORDWR updates and ORDONLY reads, with or without OCREAT; with OWRONLY or no access mode, OAPPEND extends, OCREAT creates, OWRONLY alone writes). A step that calls a PROC is expanded with the PROC's symbolic parameters and the step's DD overrides; each expanded step keeps the PROC's name. Temporary datasets belong to their job.
- Cross-artifact links at the graph layer: the jcl plugin reads the cobol plugin's compiled graph, not its models. From it come which programs are parsed (and their pages) and each program's FILE-CONTROL (`SELECT f ASSIGN TO dd`), which the COBOL parser now extracts. When a step runs program P with DD `dd`, and P assigns a file to `dd`, the graph gets P →`READS_WRITES`→ that dataset, with evidence from both files. A plugin names the graphs it reads; when one of them is rebuilt, so is the plugin's.
- `code_query impact` without `language` merges every plugin's graph: a changed copybook reaches the programs that copy it, the steps that run them and their jobs; a dataset reaches the steps, jobs and programs that use it. `language: cobol` or `jcl` keeps to one graph.
- Pages: `jcl/jobs/<job>.md` (steps in order, the program each runs, DD statements, datasets and how each is used, conditions, PROC expansion), `jcl/procs/<member>.md` (named after the member EXEC finds it by, so two members whose PROC statements share a name get a page each), and `jcl/batch-flow.md` (every job, and the datasets one job writes and another reads, with a Mermaid diagram).
- Not in this phase: utility control cards (SORT, IDCAMS SYSIN), JES2/JES3 control statements, field lineage through datasets.

As built (`src/jcl/`):

- `parser.ts` reads statements as above. Columns 72-80 are dropped; a line over 80 columns gets one warning. Data with no DD in front of it is read as `//SYSIN DD *`, as the system does.
- `model.ts` interprets a job's statements in order. Symbol values: SET, then the PROC's defaults, then the EXEC statement's assignments, the later winning; a SET inside the PROC changes neither a PROC default nor an EXEC assignment, and the other symbols it sets keep their value after the PROC returns, for the rest of the job (the PROC's defaults and the EXEC's values end with it). An override DD with no step qualifier goes to the step the last qualified DD named, or to the first step (z/OS MVS JCL Reference). An override's SYSOUT drops the PROC's DSN and DISP, and a DSN drops SYSOUT and DUMMY. `PARM.PSTEP=` goes to that step, `PARM=` to the first step, other parameters to all. Nesting stops at 15 levels, and a PROC that calls itself is reported, not expanded.
- Beyond the plan: the program a TSO batch step starts (`RUN PROGRAM(X)` in SYSTSIN of IKJEFT01, read as TSO reads its commands: a record ending in `-` or `+` continues on the next, `*` records and `/* */` outside quotes are comments; the `PROGRAM` operand of a `RUN` command wherever it is among the operands, and nothing in quotes, such as the `PARMS` the program gets; past the 40-line excerpt the records of such a command are kept) and the one an IMS region runs (`PARM` of DFSRRC00) are steps' programs, which is how most DB2 and IMS batch programs run. IBM utilities (IEFBR14, SORT, IDCAMS, ...) are marked `systemProgram`; their diagnostic is info, not "unresolved".
- Graph: Job →`EXECUTES`→ Step as well as Step →`EXECUTES`→ Program, so impact reaches jobs. Steps are `step:JOB.STEP`, or `step:JOB.STEP.PROCSTEP` inside a PROC. Temporary datasets are `dataset:&&NAME@JOB`. A GDG is one node, with the generation on the edge. STEPLIB, JOBLIB and dump DDs are not data, so they get no edge. In a concatenation, datasets from the first DUMMY on are not read (the system treats them as dummy too): they get no edge, no row among the job's datasets and no place in the batch flow, and the DD table marks them "not read, after DUMMY".
- COBOL: the parser reads FILE-CONTROL (`SELECT f ASSIGN TO target`). The DD name is the target itself, or the name after `S-` or `AS-` in `UT-S-NAME`; a literal path names none. The COBOL graph's program nodes carry `wikiPage` and `files` (FD, target, DD name, OPEN modes). A step that runs a program without a DD for a file the program opens gets an info diagnostic, shown on the job page.
- Server:
  - `CodeAnalysisPlugin.graphInputs` and `buildKnowledgeGraph(parsedDir, { graphs })`: graphs are built in input order, and a COBOL parse rebuilds the JCL graph, rewriting only the pages that changed.
  - `code_query` `impact` without `language` merges the graphs (`mergeGraphs`).
  - With no graph at all, the error now says "No code graph yet" for any language. `language: cobol` keeps the old message.
- Pages:
  - The job page has steps (program, PROC, when the step runs), every dataset with DISP and use, DD tables with what the job overrode or added, in-stream data (first 40 lines; `DD *` ends at the next statement even with `DLM=`, as JES2 reads it, and only `DD DATA` takes `//` records as data), PROCs, INCLUDE members, and the diagnostics that name the job.
  - The PROC page has parameters and defaults, steps with the default datasets, and the jobs that call it.
  - `jcl/batch-flow.md` has every job, the datasets one job writes and another reads (with a Mermaid diagram up to 80 edges), and every dataset with its writers and readers. Which way a step uses a dataset comes from the program's OPEN modes where the COBOL graph has them, whatever the DISP; otherwise from DISP (NEW or MOD writes, SHR reads, OLD neither) or PATHOPTS. The page lists those programs' COBOL files among its sources, and a job page lists a program's when it notes a file the program opens that the step has no DD for. Page links percent-encode a `#` in a job or PROC name.
- Tests: `src/jcl/__tests__/` covers parser, interpreter and end-to-end cases, and checks that the graph and pages come out the same whether COBOL or JCL is parsed first, and in a `batch`.

### Phase 3: Data usage and lineage — **delivered for COBOL side**

- Identify read/write access patterns to files and tables (DB2 + file access classification)
- Link fields across copybooks and programs through three lineage families:
  - shared copybook field reuse (deterministic + inferred)
  - `CALL ... USING` boundary flow (caller WORKING-STORAGE ↔ callee LINKAGE positional matching with structural evidence)
  - cross-program flow via shared DB2 tables (writer/reader pairs with host-variable evidence)
- Surface deterministic vs inferred vs high-confidence evidence per entry
- Dataset-level flow through JCL is in the graph (Phase 2): which programs and steps write and read a dataset. Field lineage through datasets remains deferred (see Roadmap)

### Phase 4: Impact analysis surface — **delivered**

- Query affected programs for a changed copybook (`code_query` `impact`, `kind: copybook`)
- Query affected callers for a changed program (`code_query` `impact`, `kind: program`)
- Query likely downstream artifacts for a changed field via `code_query` `field_lineage`
- Return evidence chains, depth grouping, and unresolved/lower-confidence markers
- Job-level impact: a changed copybook, program or dataset reaches the JCL steps and jobs (`code_query` `impact` without `language`)

## Non-Functional Requirements

- outputs must remain Git-native and inspectable
- compiled knowledge must be regenerable from raw sources
- browser visualization must remain optional, not foundational
- the system should degrade gracefully when resolution is incomplete
- source evidence must survive summarization

## Experience Principles

- show the system model, not just prose summaries
- make evidence and uncertainty visible
- prioritize maintenance and impact workflows over decorative visualization
- prefer deterministic correctness over aggressive synthesis

## Differentiation

This product line differs from generic code assistants by emphasizing:

- compiler-style extraction, not just Q&A
- durable knowledge artifacts, not transient chat output
- evidence-backed system maps
- explicit abstention when evidence is weak
- deep vertical support in a legacy domain

## Technical Moat

The moat comes from accumulated vertical depth, not from a single feature.

Expected moat layers:

1. parsers and resolution logic for legacy artifacts
2. normalized intermediate models and graph schema
3. impact-analysis logic and heuristics
4. grounded retrieval and uncertainty signaling
5. evaluation corpus built from real legacy systems

Over time, each new customer or corpus should improve:

- parsing coverage
- resolution quality
- lineage quality
- impact-analysis accuracy
- benchmark depth

## Risks

### 1. Shallow multi-language expansion

Trying to support many ecosystems too early would weaken the wedge.

Mitigation:

- go deep on COBOL first
- only expand once one vertical loop is strong

### 2. Over-reliance on LLM summaries

This would reduce trust.

Mitigation:

- deterministic extraction first
- label inferred or synthesized conclusions clearly

### 3. Attractive but low-value UI work

Graphs are useful, but not the core moat.

Mitigation:

- invest first in resolution, lineage, and impact APIs

### 4. Weak evaluation discipline

Without strong evals, the system may feel plausible without being reliable.

Mitigation:

- add corpus-driven tests and accuracy measures early

## Success Metrics

Product metrics:

- time-to-understand for a new program
- time-to-answer common impact questions
- number of compiled artifacts per system
- coverage of ingested legacy assets

Quality metrics:

- parse success rate
- unresolved reference rate
- variable trace accuracy
- call graph precision and recall on benchmark corpora
- impact-analysis accuracy on known change scenarios

Adoption metrics:

- number of systems compiled
- repeated use in maintenance and modernization workflows
- retained usage by consulting or internal platform teams

## Roadmap

### Delivered

- COBOL parser and extractor: programs, copybooks, sections, paragraphs, data items including LINKAGE, `CALL ... USING` arguments, `EXEC SQL`, `EXEC CICS`, file access modes
- Lexer handles fixed-format with alphanumeric sequence areas (mainframe change-control prefixes like `XX0001` / `XX0002`) plus free-format
- Per-file wiki pages with External Dependencies sections (DB2 / CICS / file access tables) and aggregate `system-map.md` / `call-graph.md`
- Cross-file knowledge graph with 5 node types and 8+ edge types (CALLS, COPIES, READS_WRITES, db2-table, cics-program / -transaction / -map / -file, file-access)
- `code_query` impact surface: depth-bounded traversal, unresolved/lower-confidence markers, evidence chains
- Field lineage families:
  - shared copybook field reuse (deterministic + inferred high-confidence + ambiguous)
  - cross-program flow at `CALL ... USING` boundaries (deterministic + name-suffix-tiered high)
  - cross-program flow via shared DB2 tables (writer/reader pairs with host variables)
- Schema migration on artifact load so older parsed `.model.json` files keep working without re-parse
- JCL plugin: jobs, steps, DD statements, symbols, in-stream and cataloged PROCs with overrides, INCLUDE, IF/ELSE and COND, TSO and IMS program starts
- Job step → program and DD → program file links at the graph layer; impact from copybooks, programs and datasets up to jobs
- Job, PROC and batch-flow wiki pages

### In flight / near term

- Evaluation fixtures and accuracy metrics on a real-corpus benchmark (COBOL and JCL)

### Deferred (with rationale)

- DB2 column-level lineage (would require a SQL parser; deferred per scoping in #67)
- Dataset-mediated cross-program lineage (corpus dogfood found 0 candidates; reopen on real demand)
- Program-variant identity (multiple files declaring the same `PROGRAM-ID`; quality-of-life, not blocking — see closed #75)
- Modernization-oriented summary pages and reports
- Retrieval-side abstain / evidence-sufficiency signals on compiler outputs

## Open Questions (Resolved)

### 1. Should JCL live inside the COBOL plugin family or become its own plugin?

**Decision: Independent plugin.**

JCL is a job/batch orchestration layer; COBOL is a program logic layer — their
concerns are fundamentally different. The only shared surface is cross-references
(job step → program), which are modeled as graph edges (`EXECUTES`) rather than
internal plugin coupling. This keeps each plugin focused:

- `cobol` plugin: parse programs, copybooks, sections, variables, CALL graph
- `jcl` plugin: parse jobs, steps, DD statements, dataset references, proc includes

Cross-artifact links are resolved at the **graph layer**, not inside either plugin.

### 2. What is the minimum viable graph schema for cross-artifact impact analysis?

**Decision: 5 node types + 4 edge types.**

Nodes:

| Node Type   | Source        | Example                        |
|-------------|---------------|--------------------------------|
| `Program`   | COBOL parser  | SAMPLE-A, SAMPLE-E                |
| `Copybook`  | COBOL parser  | WSGESCOM, TABELLE665           |
| `Job`       | JCL parser    | NIGHTLY-SETTLE                 |
| `Step`      | JCL parser    | STEP010                        |
| `Dataset`   | JCL parser    | HLQ.PROD.TRANS.FILE            |

Edges:

| Edge Type      | From → To         | Source              |
|----------------|-------------------|---------------------|
| `CALLS`        | Program → Program | CALL statement      |
| `COPIES`       | Program → Copybook| COPY statement      |
| `EXECUTES`     | Step → Program    | EXEC PGM=           |
| `READS/WRITES` | Step → Dataset    | DD statement (DISP) |

As built, `EXECUTES` also runs Job → Step, and `READS_WRITES` also runs Program → Dataset where a step binds the DD the program's `SELECT ... ASSIGN TO` names.

Field-level lineage (column → column) is deferred to Phase 3.

### 3. How should inferred relationships be labeled and scored?

**Decision: Three-tier confidence model with provenance.**

| Confidence Level   | Meaning                                         | Example                                      |
|--------------------|------------------------------------------------|----------------------------------------------|
| `deterministic`    | Parsed directly from source — no inference      | `CALL 'SAMPLE-A'` → static call edge          |
| `inferred-high`    | Dynamic but target is resolvable/unique         | `CALL WS-PGM` where WS-PGM is set once      |
| `inferred-low`     | Heuristic match, naming convention, or guess    | Variable name similarity across copybooks    |

Every edge carries two metadata fields:
- `confidence`: one of the three tiers above
- `evidence`: source file + line number (or reasoning trace for inferred)

Wiki pages and graph views surface confidence visually — `inferred-low` edges
are rendered as dashed lines with a warning indicator.

### 4. When should summaries be generated automatically versus on demand?

**Decision: Deterministic facts auto-generate; business interpretation on demand.**

| Category                | Generation | Method        | Label           |
|-------------------------|------------|---------------|-----------------|
| Program structure       | Automatic  | Parser        | `deterministic` |
| Call graph / copy tree  | Automatic  | Parser        | `deterministic` |
| Variable trace          | Automatic  | Parser        | `deterministic` |
| Section control flow    | Automatic  | Parser        | `deterministic` |
| Business purpose        | On demand  | LLM synthesis | `synthesized`   |
| Migration risk summary  | On demand  | LLM synthesis | `synthesized`   |

Auto-generated pages are idempotent — re-running the compiler on the same source
produces identical output. On-demand summaries are explicitly labeled
`synthesized` in frontmatter and body, so consumers always know the provenance.

## Decision

`Legacy Code Knowledge Compiler` is the preferred vertical wedge for deepening
`agent-wiki`.

The immediate execution strategy is:

- stay narrow
- go deep on COBOL and adjacent runtime artifacts
- build deterministic cross-artifact knowledge before broadening to more languages
