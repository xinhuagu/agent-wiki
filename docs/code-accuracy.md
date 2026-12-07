# How well the code tools read real COBOL and JCL

The code tests in this repository use small programs written for them. This page measures the tools on code nobody wrote for them: the [IBM Z Open Editor sample](https://github.com/IBM/zopeneditor-sample), a customer master file updated from a daily transaction file. It has three COBOL programs, four copybooks and ten JCL members: compile, link and run jobs, dataset allocation jobs, an INCLUDE member and a cataloged PROC.

## How it is measured

The facts in [`src/__tests__/fixtures/code-accuracy-zopeneditor.yaml`](../src/__tests__/fixtures/code-accuracy-zopeneditor.yaml) were read by hand off the source, not off the tools' output:

| Facts | One fact |
|-------|----------|
| `calls` | `SAM1 -> SAM2`: a CALL, static or through a data item with a VALUE |
| `copies` | `SAM1 -> CUSTCOPY`: a COPY, with or without REPLACING or a library |
| `files` | `SAM1 CUSTOMER-FILE -> CUSTFILE (INPUT)`: a file, the DD it is assigned to, how it is opened |
| `paragraphs` | `SAM1 000-MAIN`: a paragraph of the PROCEDURE DIVISION |
| `performs` | `SAM1 000-MAIN -> 700-OPEN-FILES`: a PERFORM of a paragraph |
| `jobs` | `RUN.jcl ZDERUN`: a job and the file it is in |
| `steps` | `RUN.jcl ZDERUN #6 SAM1 -> SAM1`: a step of the job in a member, its place in the job, the program it runs |
| `step_datasets` | `ZDERUN.SAM1 CUSTOUT -> IBMUSER.SAMPLE.CUSTOUT NEW`: a DD that names a dataset, and its DISP |
| `program_datasets` | `SAM1 -> IBMUSER.SAMPLE.CUSTFILE (INPUT)`: a dataset a program reads or writes, through the DD of the step that runs it |
| `impact` | `copybook:CUSTCOPY => job:ZDERUN`: a node an impact query should reach |

[`src/__tests__/code-accuracy.test.ts`](../src/__tests__/code-accuracy.test.ts) adds the files to an empty wiki, runs `code_parse` on each, and reads the same facts off the knowledge graphs, `code_query procedure_flow` and `code_query impact`. A fact the tools give that is not in the labels counts against precision; a label they do not give counts against recall.

The sample is not copied into this repository: its files carry IBM copyright headers. CI clones it at the pinned commit and the test checks that the report below is what the tools produce now, so a change that reads the sample better or worse shows up as a diff of this page. To run it locally:

```sh
git clone https://github.com/IBM/zopeneditor-sample /tmp/zopeneditor-sample
git -C /tmp/zopeneditor-sample checkout 8f9835308de6159eb54f226041d5f81a780cb8eb
CODE_ACCURACY_CORPUS=/tmp/zopeneditor-sample npx vitest run src/__tests__/code-accuracy.test.ts
# after a change that moves the numbers, write the new report:
CODE_ACCURACY_UPDATE=1 CODE_ACCURACY_CORPUS=/tmp/zopeneditor-sample npx vitest run src/__tests__/code-accuracy.test.ts
```

## Results

<!-- code-accuracy:zopeneditor-sample:start -->
Corpus: [IBM/zopeneditor-sample](https://github.com/IBM/zopeneditor-sample) at `8f9835308de6`.

| Facts | Expected | Found | Correct | Precision | Recall |
|-------|---------:|------:|--------:|----------:|-------:|
| calls | 2 | 2 | 2 | 100% | 100% |
| copies | 10 | 10 | 10 | 100% | 100% |
| files | 8 | 8 | 8 | 100% | 100% |
| paragraphs | 21 | 21 | 21 | 100% | 100% |
| performs | 31 | 31 | 31 | 100% | 100% |
| jobs | 8 | 7 | 7 | 100% | 88% |
| steps | 24 | 22 | 22 | 100% | 92% |
| step_datasets | 97 | 89 | 89 | 100% | 92% |
| program_datasets | 4 | 8 | 4 | 50% | 100% |
| impact | 34 | 31 | 31 | 100% | 91% |

### main

Files: SAM1.cbl, SAM2.cbl, CUSTCOPY.cpy, TRANREC.cpy, RUN.jcl, ALLOCATE.jcl, REXALLOC.jcl, ASMALLOC.jcl, PLIALLOC.jcl, RUNASAM1.jcl, RUNPSAM1.jcl, INCLUDE.jcl, COMPSET.jcl, COMPROC.jcl.

| Facts | Expected | Found | Correct | Precision | Recall |
|-------|---------:|------:|--------:|----------:|-------:|
| calls | 1 | 1 | 1 | 100% | 100% |
| copies | 4 | 4 | 4 | 100% | 100% |
| files | 4 | 4 | 4 | 100% | 100% |
| paragraphs | 21 | 21 | 21 | 100% | 100% |
| performs | 31 | 31 | 31 | 100% | 100% |
| jobs | 8 | 7 | 7 | 100% | 88% |
| steps | 24 | 22 | 22 | 100% | 92% |
| step_datasets | 97 | 89 | 89 | 100% | 92% |
| program_datasets | 4 | 8 | 4 | 50% | 100% |
| impact | 34 | 31 | 31 | 100% | 91% |

<details><summary>jobs: 1 missed, 0 not expected</summary>

- missed: `REXALLOC.jcl ZDEALLC`

</details>

<details><summary>steps: 2 missed, 0 not expected</summary>

- missed: `REXALLOC.jcl ZDEALLC #1 DELETE -> IEFBR14`
- missed: `REXALLOC.jcl ZDEALLC #2 ALLOCAT -> IEFBR14`

</details>

<details><summary>step_datasets: 8 missed, 0 not expected</summary>

- missed: `ZDEALLC.ALLOCAT DD1 -> TSOUSER.SAMPLE.REXX NEW`
- missed: `ZDEALLC.ALLOCAT DD2 -> TSOUSER.SAMPLE.REXX.FILEIN1 NEW`
- missed: `ZDEALLC.ALLOCAT DD3 -> TSOUSER.SAMPLE.REXX.FILEIN2 NEW`
- missed: `ZDEALLC.ALLOCAT DD4 -> TSOUSER.SAMPLE.REXX.FILEOUT NEW`
- missed: `ZDEALLC.DELETE DD1 -> TSOUSER.SAMPLE.REXX MOD`
- missed: `ZDEALLC.DELETE DD2 -> TSOUSER.SAMPLE.REXX.FILEIN1 MOD`
- missed: `ZDEALLC.DELETE DD3 -> TSOUSER.SAMPLE.REXX.FILEIN2 MOD`
- missed: `ZDEALLC.DELETE DD4 -> TSOUSER.SAMPLE.REXX.FILEOUT MOD`

</details>

<details><summary>program_datasets: 0 missed, 4 not expected</summary>

- not expected: `SAM1 -> CUSTOMER-FILE`
- not expected: `SAM1 -> CUSTOMER-FILE-OUT`
- not expected: `SAM1 -> REPORT-FILE`
- not expected: `SAM1 -> TRANSACTION-FILE`

</details>

<details><summary>impact: 3 missed, 0 not expected</summary>

- missed: `dataset:TSOUSER.SAMPLE.REXX => job:ZDEALLC`
- missed: `dataset:TSOUSER.SAMPLE.REXX => step:ZDEALLC.ALLOCAT`
- missed: `dataset:TSOUSER.SAMPLE.REXX => step:ZDEALLC.DELETE`

</details>

Warnings and errors the tools reported:

- impact from dataset:TSOUSER.SAMPLE.REXX failed: Nothing named "dataset:TSOUSER.SAMPLE.REXX" in the code graph. Give a program, copybook, dataset, job or step as the source spells it (or its id, such as program:PAYROLL), and run code_parse on the file that defines it if it is new.
- warning: Two parsed files define job:ZDEALLC (ALLOCATE.jcl and REXALLOC.jcl); the graph keeps ALLOCATE.jcl. (REXALLOC.jcl:1)
- warning: Unresolved Program "program:ASAM1" — referenced by [step:WAZIASM1.EXECUTE] but never parsed from source (RUNASAM1.jcl:64)
- warning: Unresolved Program "program:IBMZPLI" — referenced by [step:ZDEPSM1.CMPPSAM2, step:ZDEPSM1.CMPPSAM1] but never parsed from source (RUNPSAM1.jcl:35)
- warning: Unresolved Program "program:PSAM1" — referenced by [step:ZDEPSM1.RUNPSAM1] but never parsed from source (RUNPSAM1.jcl:74)

### library copybooks

Files: SAM1LIB.cbl, SAM2.cbl, CUSTCOPY.cpy, TRANREC.cpy, DATETIME.cpy, REPTTOTL.cpy.

| Facts | Expected | Found | Correct | Precision | Recall |
|-------|---------:|------:|--------:|----------:|-------:|
| calls | 1 | 1 | 1 | 100% | 100% |
| copies | 6 | 6 | 6 | 100% | 100% |
| files | 4 | 4 | 4 | 100% | 100% |
<!-- code-accuracy:zopeneditor-sample:end -->

## What the numbers say

What the tools read right:

- **Calls, copies, files.** SAM1 calls SAM2 through a data item (`CALL SAM2`, where `SAM2` has `VALUE 'SAM2'`), and the call is found. `COPY CUSTCOPY REPLACING ==:TAG:== BY ==CUST==` and `COPY DATETIME IN MYFILE` are read, and each file's DD and OPEN mode is right.
- **Paragraphs and PERFORMs.** Every paragraph, with its numbered name (`000-MAIN`), and every PERFORM between them. The inline PERFORMs (`PERFORM TEST AFTER VARYING ... END-PERFORM`) perform no paragraph.
- **Jobs and steps.** Every step of the jobs in the graph and the program it runs, in order. That includes the step that the INCLUDE member and the cataloged PROC add in INCLUDE.jcl.
- **Datasets.** Every DD that names a dataset, with its DISP, after:
  - SET symbols (`&HLQ..SAMPLE.CUSTFILE`);
  - a symbol that holds a keyword (`&BLK.`);
  - a quoted SET value with trailing blanks;
  - `/*` lines between the DDs of a step;
  - concatenated DDs.
- **Programs and datasets.** The four datasets SAM1 reads and writes are found through the DDs of the step that runs it.

What they miss, and why: the limits of how the graph names files and jobs.

1. **File names counted as datasets.** Without JCL, the FD name is all the COBOL graph knows of a file, so a program's files are datasets named after their FDs (`dataset:CUSTOMER-FILE`). Once JCL binds them to the real datasets, the FD nodes stay as well, so SAM1 is said to read and write eight datasets, four of which are FD names.
2. **Two jobs with the same name.** ALLOCATE.jcl and REXALLOC.jcl both define a job named ZDEALLC. A job is identified by its name, so the graph keeps the first and says so in a warning. The second job's steps, DDs and datasets are not in the graph, and an impact query from `TSOUSER.SAMPLE.REXX` finds nothing.

Seen, but not scored:

- `ASAM1` (assembler) and `PSAM1` (PL/I) are reported as unresolved programs, which is right: no plugin reads those languages.
- `IBMZPLI`, IBM's PL/I compiler, is also reported as unresolved, where the COBOL compiler and the binder are recognised as system programs.
- PLIALLOC.jcl and RUNPSAM1.jcl end with a DOS end-of-file character (`^Z`), which is read as in-stream data, with an info message.

The first report found three parsing errors, since fixed:

- A paragraph name that starts with digits was split: `000-MAIN` was read as `MAIN`, and `PERFORM 700-OPEN-FILES` as a PERFORM of `700`. No paragraph or PERFORM came out right, and `procedure_flow` still answered `strong`.
- `PERFORM TEST AFTER VARYING ...` was read as a PERFORM of a paragraph named `TEST`.
- The COPY statements of the DATA DIVISION were listed as paragraphs named `(FILE-COPY)` and `(WORKING-STORAGE-COPY)`.
