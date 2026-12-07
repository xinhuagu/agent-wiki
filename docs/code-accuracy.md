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
| paragraphs | 21 | 24 | 0 | 0% | 0% |
| performs | 31 | 33 | 0 | 0% | 0% |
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
| paragraphs | 21 | 24 | 0 | 0% | 0% |
| performs | 31 | 33 | 0 | 0% | 0% |
| jobs | 8 | 7 | 7 | 100% | 88% |
| steps | 24 | 22 | 22 | 100% | 92% |
| step_datasets | 97 | 89 | 89 | 100% | 92% |
| program_datasets | 4 | 8 | 4 | 50% | 100% |
| impact | 34 | 31 | 31 | 100% | 91% |

<details><summary>paragraphs: 21 missed, 24 not expected</summary>

- missed: `SAM1 000-MAIN`
- missed: `SAM1 100-PROCESS-TRANSACTIONS`
- missed: `SAM1 200-PROCESS-UPDATE-TRAN`
- missed: `SAM1 210-PROCESS-ADD-TRAN`
- missed: `SAM1 220-PROCESS-DELETE-TRAN`
- missed: `SAM1 299-REPORT-BAD-TRAN`
- missed: `SAM1 700-OPEN-FILES`
- missed: `SAM1 710-READ-TRAN-FILE`
- missed: `SAM1 720-POSITION-CUST-FILE`
- missed: `SAM1 721-COPY-RECORDS`
- missed: `SAM1 730-READ-CUSTOMER-FILE`
- missed: `SAM1 740-WRITE-CUSTOUT-FILE`
- missed: `SAM1 790-CLOSE-FILES`
- missed: `SAM1 800-INIT-REPORT`
- missed: `SAM1 830-REPORT-TRAN-PROCESSED`
- missed: `SAM1 850-REPORT-TRAN-STATS`
- missed: `SAM2 000-MAIN`
- missed: `SAM2 100-VALIDATE-TRAN`
- missed: `SAM2 200-PROCESS-TRAN`
- missed: `SAM2 300-PROCESS-CPU-CRUNCH`
- missed: `SAM2 310-CRUNCH-LOOP`
- not expected: `SAM1 (FILE-COPY)`
- not expected: `SAM1 (WORKING-STORAGE-COPY)`
- not expected: `SAM1 CLOSE-FILES`
- not expected: `SAM1 COPY-RECORDS`
- not expected: `SAM1 INIT-REPORT`
- not expected: `SAM1 MAIN`
- not expected: `SAM1 OPEN-FILES`
- not expected: `SAM1 POSITION-CUST-FILE`
- not expected: `SAM1 PROCESS-ADD-TRAN`
- not expected: `SAM1 PROCESS-DELETE-TRAN`
- not expected: `SAM1 PROCESS-TRANSACTIONS`
- not expected: `SAM1 PROCESS-UPDATE-TRAN`
- not expected: `SAM1 READ-CUSTOMER-FILE`
- not expected: `SAM1 READ-TRAN-FILE`
- not expected: `SAM1 REPORT-BAD-TRAN`
- not expected: `SAM1 REPORT-TRAN-PROCESSED`
- not expected: `SAM1 REPORT-TRAN-STATS`
- not expected: `SAM1 WRITE-CUSTOUT-FILE`
- not expected: `SAM2 (WORKING-STORAGE-COPY)`
- not expected: `SAM2 CRUNCH-LOOP`
- not expected: `SAM2 MAIN`
- not expected: `SAM2 PROCESS-CPU-CRUNCH`
- not expected: `SAM2 PROCESS-TRAN`
- not expected: `SAM2 VALIDATE-TRAN`

</details>

<details><summary>performs: 31 missed, 33 not expected</summary>

- missed: `SAM1 000-MAIN -> 100-PROCESS-TRANSACTIONS`
- missed: `SAM1 000-MAIN -> 700-OPEN-FILES`
- missed: `SAM1 000-MAIN -> 730-READ-CUSTOMER-FILE`
- missed: `SAM1 000-MAIN -> 790-CLOSE-FILES`
- missed: `SAM1 000-MAIN -> 800-INIT-REPORT`
- missed: `SAM1 000-MAIN -> 850-REPORT-TRAN-STATS`
- missed: `SAM1 100-PROCESS-TRANSACTIONS -> 200-PROCESS-UPDATE-TRAN`
- missed: `SAM1 100-PROCESS-TRANSACTIONS -> 210-PROCESS-ADD-TRAN`
- missed: `SAM1 100-PROCESS-TRANSACTIONS -> 220-PROCESS-DELETE-TRAN`
- missed: `SAM1 100-PROCESS-TRANSACTIONS -> 299-REPORT-BAD-TRAN`
- missed: `SAM1 100-PROCESS-TRANSACTIONS -> 710-READ-TRAN-FILE`
- missed: `SAM1 100-PROCESS-TRANSACTIONS -> 830-REPORT-TRAN-PROCESSED`
- missed: `SAM1 200-PROCESS-UPDATE-TRAN -> 299-REPORT-BAD-TRAN`
- missed: `SAM1 200-PROCESS-UPDATE-TRAN -> 720-POSITION-CUST-FILE`
- missed: `SAM1 210-PROCESS-ADD-TRAN -> 299-REPORT-BAD-TRAN`
- missed: `SAM1 210-PROCESS-ADD-TRAN -> 720-POSITION-CUST-FILE`
- missed: `SAM1 210-PROCESS-ADD-TRAN -> 740-WRITE-CUSTOUT-FILE`
- missed: `SAM1 220-PROCESS-DELETE-TRAN -> 299-REPORT-BAD-TRAN`
- missed: `SAM1 220-PROCESS-DELETE-TRAN -> 720-POSITION-CUST-FILE`
- missed: `SAM1 220-PROCESS-DELETE-TRAN -> 730-READ-CUSTOMER-FILE`
- missed: `SAM1 710-READ-TRAN-FILE -> 299-REPORT-BAD-TRAN`
- missed: `SAM1 710-READ-TRAN-FILE -> 721-COPY-RECORDS`
- missed: `SAM1 720-POSITION-CUST-FILE -> 721-COPY-RECORDS`
- missed: `SAM1 721-COPY-RECORDS -> 730-READ-CUSTOMER-FILE`
- missed: `SAM1 721-COPY-RECORDS -> 740-WRITE-CUSTOUT-FILE`
- missed: `SAM1 730-READ-CUSTOMER-FILE -> 299-REPORT-BAD-TRAN`
- missed: `SAM1 740-WRITE-CUSTOUT-FILE -> 299-REPORT-BAD-TRAN`
- missed: `SAM2 000-MAIN -> 100-VALIDATE-TRAN`
- missed: `SAM2 000-MAIN -> 200-PROCESS-TRAN`
- missed: `SAM2 000-MAIN -> 300-PROCESS-CPU-CRUNCH`
- missed: `SAM2 300-PROCESS-CPU-CRUNCH -> 310-CRUNCH-LOOP`
- not expected: `SAM1 COPY-RECORDS -> 730`
- not expected: `SAM1 COPY-RECORDS -> 740`
- not expected: `SAM1 MAIN -> 100`
- not expected: `SAM1 MAIN -> 700`
- not expected: `SAM1 MAIN -> 730`
- not expected: `SAM1 MAIN -> 790`
- not expected: `SAM1 MAIN -> 800`
- not expected: `SAM1 MAIN -> 850`
- not expected: `SAM1 POSITION-CUST-FILE -> 721`
- not expected: `SAM1 PROCESS-ADD-TRAN -> 299`
- not expected: `SAM1 PROCESS-ADD-TRAN -> 720`
- not expected: `SAM1 PROCESS-ADD-TRAN -> 740`
- not expected: `SAM1 PROCESS-ADD-TRAN -> TEST`
- not expected: `SAM1 PROCESS-DELETE-TRAN -> 299`
- not expected: `SAM1 PROCESS-DELETE-TRAN -> 720`
- not expected: `SAM1 PROCESS-DELETE-TRAN -> 730`
- not expected: `SAM1 PROCESS-TRANSACTIONS -> 200`
- not expected: `SAM1 PROCESS-TRANSACTIONS -> 210`
- not expected: `SAM1 PROCESS-TRANSACTIONS -> 220`
- not expected: `SAM1 PROCESS-TRANSACTIONS -> 299`
- not expected: `SAM1 PROCESS-TRANSACTIONS -> 710`
- not expected: `SAM1 PROCESS-TRANSACTIONS -> 830`
- not expected: `SAM1 PROCESS-UPDATE-TRAN -> 299`
- not expected: `SAM1 PROCESS-UPDATE-TRAN -> 720`
- not expected: `SAM1 READ-CUSTOMER-FILE -> 299`
- not expected: `SAM1 READ-TRAN-FILE -> 299`
- not expected: `SAM1 READ-TRAN-FILE -> 721`
- not expected: `SAM1 WRITE-CUSTOUT-FILE -> 299`
- not expected: `SAM2 CRUNCH-LOOP -> VARYING`
- not expected: `SAM2 MAIN -> 100`
- not expected: `SAM2 MAIN -> 200`
- not expected: `SAM2 MAIN -> 300`
- not expected: `SAM2 PROCESS-CPU-CRUNCH -> 310`

</details>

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
- **Jobs and steps.** Every step and the program it runs, in order. That includes the step that the INCLUDE member and the cataloged PROC add in INCLUDE.jcl.
- **Datasets.** Every DD that names a dataset, with its DISP, after:
  - SET symbols (`&HLQ..SAMPLE.CUSTFILE`);
  - a symbol that holds a keyword (`&BLK.`);
  - a quoted SET value with trailing blanks;
  - `/*` lines between the DDs of a step;
  - concatenated DDs.
- **Programs and datasets.** The four datasets SAM1 reads and writes are found through the DDs of the step that runs it.

What they get wrong:

1. **Paragraph names that start with digits.**
   - `000-MAIN` is read as a paragraph named `MAIN`, and `PERFORM 700-OPEN-FILES` as a PERFORM of `700`.
   - None of the 21 paragraphs and none of the 31 PERFORMs comes out right, yet `procedure_flow` still answers `strong`.
   - The CALL to SAM2 is said to come from `PROCESS-UPDATE-TRAN`.
   - Numbered paragraph names are the usual style in COBOL shops, so this matters most.
2. **An inline PERFORM read as a paragraph.** `PERFORM TEST AFTER VARYING ... END-PERFORM` is read as a PERFORM of a paragraph named `TEST`.
3. **COPY statements listed as paragraphs.** The COPY statements of the DATA DIVISION show up as paragraphs named `(FILE-COPY)` and `(WORKING-STORAGE-COPY)`.
4. **File names counted as datasets.** In the graph merged from COBOL and JCL, the COBOL graph's file nodes, named after the FD (`dataset:CUSTOMER-FILE`), stay next to the real datasets. SAM1 is therefore said to read and write eight datasets, four of which are FD names.
5. **Two jobs with the same name.** ALLOCATE.jcl and REXALLOC.jcl both define a job named ZDEALLC. The graph keeps the first and says so in a warning. The second job's DDs and datasets are not in the graph, so an impact query from `TSOUSER.SAMPLE.REXX` finds nothing.

Seen, but not scored:

- `ASAM1` (assembler) and `PSAM1` (PL/I) are reported as unresolved programs, which is right: no plugin reads those languages.
- `IBMZPLI`, IBM's PL/I compiler, is also reported as unresolved, where the COBOL compiler and the binder are recognised as system programs.
- PLIALLOC.jcl and RUNPSAM1.jcl end with a DOS end-of-file character (`^Z`), which is read as in-stream data, with an info message.

Items 1 to 3 are parsing errors, fixed in a change of their own that updates this page. Items 4 and 5 are limits of how the graph names things:

- **Item 4.** Without JCL, the FD name is all the COBOL graph knows of a file, so a program's files are datasets named after their FDs. Once JCL binds them to real datasets, the FD nodes stay as well.
- **Item 5.** A job is identified by its name, so two members with the same job name are one job in the graph, and the warning is all that shows the second.

