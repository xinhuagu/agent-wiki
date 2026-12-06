# Plan: contradictions that are worth trusting, and a first hour that works

Status: proposed. A0 to A5, B1 to B3 and B5 below are done; A0 was not part of the original plan.

Two weak points came out of a review of agent-wiki as it stands at v0.22.6:

1. **Contradiction detection is narrow.** It finds two kinds of statement and
   nothing else, so most real disagreements between pages go unseen.
2. **The first hour is hard.** A new user gets an empty directory, 16 tools and
   600 lines of tool documentation.

This document says what to build for each, in what order, and how to tell that
it is done. Part A and part B do not depend on each other.

## Part A: contradictions

### What exists

`detectContradictions` in `src/wiki.ts` extracts two kinds of claim with regular
expressions and compares them between pages that share a tag or link to each
other:

| Kind | Recognised | Limits |
|------|-----------|--------|
| Date | one of nine verbs (published, released, founded, created, introduced, launched, announced, born, died) followed by a year, a month and year, or an ISO date | Compared by year only. "Released 2021-03-01" and "released 2021-11-30" agree. |
| Number | a number followed by one of: `%`, fps, ms, s, mAP, AP, parameters, params, layers, million, billion, k | The unit list comes from machine-learning papers. Euros, days, users, versions, gigabytes are not seen. |

Around that, the machinery is complete: an index that search reads to lower
confidence, reconciliation pages that settle a contradiction per claim, export
as `x-agent-wiki-disputed-by`, and the worklist.

What is missing:

- **Anything that is not a date or a measured number.** "Supports batch mode" and
  "batch mode is not supported". "Owned by team A" and "owned by team B".
- **A way to record a contradiction that somebody noticed.** The only source of
  contradictions is the detector. A reader who sees two pages disagree has
  nowhere to put that.
- **Timing.** Detection runs in lint. A page that contradicts another is written
  without a word, and the finding appears whenever lint next runs.
- **Any measure of how good the detector is.** There is no labelled set, so
  nobody knows its precision, and a change to a pattern cannot be judged.

### The idea

Whether two sentences contradict each other is a question about meaning.
Answering it takes a language model. agent-wiki has none, and should not get
one: it would need a key, cost money per lint run, and make lint results
unrepeatable.

The caller is a language model. So the work is divided:

- **The server finds and keeps.** It proposes pairs of passages that are about
  the same thing, records what was decided about them, and applies the
  consequences (search, worklist, export). All of this is deterministic.
- **The agent judges.** It reads a proposed pair and says: these disagree, or
  they do not.

The deterministic detector stays, and gets better. It costs nothing to run and
catches the cases where being wrong matters most: numbers and dates.

### Phases

Ordered so that each one is useful alone.

**A0. Compare only statements about the same thing.** *Small.* Done.

Found after this plan was written. The detector compared any two pages that
shared a tag, whatever the statements were about. 200 pages for 200 different
products, one tag, no real disagreement: 38,232 contradictions, and every one of
those pages dropped from `strong` to `weak` in search. 5,000 such pages made lint
fail: the index was larger than a string can hold.

Now a date claim is about the words before its verb ("Product 3 was released"),
with "it" and "this paper" taken as the subject of the sentence before. A number is about its
own page, and about the other page when the sentence names it. The claim labels
did not change, so reconciliation pages still match. Detection stops at 10,000
open contradictions (settled ones do not count), search names at most three
counter pages, and a lint response lists 50. The rules are in
[tools.md](tools.md#contradictions).

The same 200 pages now give none. The A1 set should include sibling pages of this
kind among the tempting non-contradictions.

What A0 gave up, on purpose, because telling these apart from the sibling pages
needs a measure first (A1):

- Two pages that both leave the subject out and have different titles: "YOLO
  Origin" and "YOLO History", each with "Released in 2015." and "Released in
  2018.".
- A number about something named in the sentence that is neither page's title:
  "YOLOv3 achieves 57.9% mAP on COCO." on *Detector Survey* and "YOLOv3 achieves
  55.3% mAP on COCO." on *Detector Benchmarks*. Reading "YOLOv3" as the subject
  is easy; not reading "COCO" in "45% mAP on COCO" the same way on two papers'
  pages is the hard part. See A4, item 6.

**A1. A labelled set, and the detector's score on it.** *Small.* Done.

A fixture of page pairs, each labelled as contradiction or not, with the kind
(date, number, negation, attribute, none). Around 60 pairs, half of them not
contradictions and chosen to be tempting: the same number about different
things, the same fact in different units, a statement and its correction on a
reconciled pair, sibling pages that each state the same kind of fact about
themselves. Among the contradictions, the two kinds A0 misses. A test prints
precision and recall per kind and fails when precision falls below the recorded
baseline.

This comes first because every later phase changes what is detected, and
without it there is no telling whether a change helped.

Done when the test runs in CI and the baseline numbers are written into this
document.

*What was built.* 60 pairs in `src/__tests__/fixtures/contradiction-set.yaml`, 30
contradictions (10 date, 10 number, 5 negation, 5 attribute) and 30 that are not,
each with a one-line reason. Each pair is scored alone: its two pages, and a
reconciliation page where the case has one, are the whole wiki the detector sees.
`src/__tests__/contradiction-set.test.ts` prints the table below and fails when
any figure drops under it; lint findings now carry `kind` (`date` or `number`) so
that precision can be counted per rule.

*Baseline*, at the commit that added the set:

| Recall | found / labelled | | Precision | right / reported | |
|--------|-----------------:|--:|-----------|-----------------:|--:|
| date | 7 / 10 | 0.70 | date rule | 7 / 7 | 1.00 |
| number | 7 / 10 | 0.70 | number rule | 7 / 10 | 0.70 |
| negation | 0 / 5 | 0.00 | | | |
| attribute | 0 / 5 | 0.00 | | | |
| all | 14 / 30 | 0.47 | all | 14 / 17 | 0.82 |

Missed: the two kinds A0 gave up, two dates in the same year, "Turing" against
"Alan Turing", currency and days, and every negation and attribute case. The
number rule's three wrong reports were not expected when this plan was written,
and are now A4, item 7.

**A2. Recording a dispute.** *Medium.* Done.

`wiki_admin` `action: "dispute"` with `page_a`, `page_b`, `excerpt_a`,
`excerpt_b`, an optional `claim` label, `by` (an actor, as for `verify`) and
`note`.

- Each excerpt must occur in its page, word for word. This keeps a dispute
  attached to text and not to an impression.
- A recorded dispute behaves like a detected one everywhere: search lowers
  confidence, the worklist lists it under `reconcile`, export writes
  `x-agent-wiki-disputed-by`, and `reconcile` settles it.
- **It ends by itself.** When either excerpt no longer occurs in its page, the
  page has been changed at that point and the dispute is closed. Nobody has to
  remember to withdraw it.
- A dispute can be withdrawn explicitly (`action: "dispute"` with
  `withdraw: true`) when it was recorded by mistake.

Done when a dispute recorded between two pages that the detector does not flag
lowers the envelope of a search that hits either page, appears in the worklist,
survives a rebuild, and disappears after one of the two pages is corrected.

As built (`src/disputes.ts`, tested in `src/disputes.test.ts`): open decisions 1
and 2 were taken as proposed, so a dispute is a page,
`dispute-<a>-vs-<b>-<hash>.md`, and any caller may record one, with the actor on
the page and in the log. "Word for word" ignores whitespace, so an excerpt still
matches across a line break. There is one dispute per pair and claim; recording
it again replaces it, and recording a withdrawn one reopens it. Recorded
disputes carry `kind: "recorded"`, so they do not count in the A1 scores.

**A3. Telling the writer at once.** *Small.* Done.

The result of `wiki_write` gains `possible_conflicts`: what the detector finds
between the page just written and the pages related to it, and any recorded
dispute that names the page. The write is never refused. A conflict may be the
point of the write: the new page may be the correct one.

Done when writing a page that states a different year than a tagged neighbour
returns that neighbour and both excerpts in the same call, and a page with no
conflict returns the field empty or not at all.

As built (tested in `src/write-conflicts.test.ts`): the field is left out when
there is no conflict. The same check also keeps `.contradiction-index.json`
current for the page written or deleted, so search no longer waits for the next
lint to see a new conflict or to drop a corrected one. Detection reads only the
page and its related pages and compares only pairs that include it; a batch
shares one page map across its writes. On a 1,000-page wiki a single write
costs about 4 ms more and a batch of 20 writes about 50 ms more.

**A4. A wider deterministic detector.** *Medium.* Needs A1. Done.

In this order, each one kept only if precision on the labelled set holds:

1. Dates compared at the precision both sides give. Two ISO dates in the same
   year are different dates.
2. Units from configuration instead of a fixed list, with a general default set
   (currency, time spans, sizes, counts with a noun).
3. Version numbers: "requires Java 17" and "requires Java 21".
4. Negation of the same predicate between related pages: "supports X" and "does
   not support X". The riskiest of the four; it ships only if its precision on
   the set is as good as the date detector's.
5. Frontmatter: two pages of the same `type` that describe the same thing (same
   title or alias) and give different values for the same key.
6. A number about a name the sentence gives before it ("YOLOv3 achieves …"), when
   that name is not a page title. Candidates for a name: a token with a digit or
   an inner capital, or all capitals. Only before the number, so that "on COCO"
   after it does not make two papers' results one claim.
7. The number rule's own false reports, found by A1. Its key is the 30
   characters on either side of the number, so a condition further away is lost:
   the test set named at the end of a long sentence, a cold or warm cache given
   in the heading above. And years in that window are masked like any number, so
   "revenue grew 12% in 2023" and "revenue grew 8% in 2022" look like one claim.
   Keep years in the key, and read the whole sentence rather than a fixed window.
   This one raises precision, not recall.

Done when recall on the labelled set has improved by a margin recorded here and
precision has not dropped.

*As built* (`src/claims.ts`, tested in `src/claims.test.ts`; the rules are in
[tools.md](tools.md#contradictions)). All seven items, and three rules beside
date and number: `version`, `negation` and `attribute`.

- Item 2: the default units are percentages, time spans, sizes, counts,
  currencies and the old units; `lint.units` adds more, alone or as a multiple
  of a known unit. Numbers are also compared at the precision written, as dates
  are: "91%" and "91.2%" agree, "2 s" and "2500 ms" do not.
- Items 4 and 3 read the subject as the date rule does, and need it to be one
  thing on both pages: a name in the subject, a page the subject names, or two
  pages about the same thing. A page is about its title without trailing aspect
  words ("Refund Policy FAQ" is about the refund policy), which is also what
  found the two date and number cases A0 gave up.
- Item 4 needs the whole rest of the sentence to match, and the same tense. A
  plain statement ("Tool T supports batch mode") is only read against a negated
  one ("does not support batch mode"): without a parser that is the only safe
  way to tell where its verb is.
- Item 7: the number key is the whole sentence with years kept; two headings
  that differ but share a word ("cold cache", "warm cache") are taken as
  different conditions. Claim labels of numbers changed with it; the old labels
  still settle, so existing reconciliation pages keep working.
- What each page yields is cached with its parsed page, so a write reads the
  claims of the pages around it without reading them again. On 2,000 pages of
  35 sentences, the first lint takes about 1.4 s (1.2 s before A4) and a later
  one 0.4 s; a single write costs what it did before, about 40 ms.

The items were built together, not one at a time; precision is counted per
rule, so the rows below show each held on its own. Thirteen cases were added to
the set after the rules were written, so that they are not measured only on the
cases they were shaped on: four contradictions worded differently and nine
non-contradictions aimed at the new rules (sibling pages with "The cache is
disabled", "the API", "p99", a past and a present tense, a condition clause,
another currency, two projects' "Overview" pages). The last of these was
reported at first, and titles made only of generic words no longer identify a
page.

*Baseline after A4*, 73 pairs (34 contradictions, 39 not):

| Recall | found / labelled | | Precision | right / reported | |
|--------|-----------------:|--:|-----------|-----------------:|--:|
| date | 9 / 10 | 0.90 | date rule | 9 / 9 | 1.00 |
| number | 11 / 11 | 1.00 | number rule | 11 / 11 | 1.00 |
| negation | 7 / 7 | 1.00 | version rule | 2 / 2 | 1.00 |
| attribute | 3 / 6 | 0.50 | negation rule | 7 / 7 | 1.00 |
| | | | attribute rule | 1 / 1 | 1.00 |
| all | 30 / 34 | 0.88 | all | 30 / 30 | 1.00 |

Recall went from 0.47 to 0.88 and precision from 0.82 to 1.00. Still missed:
"Turing" against "Alan Turing", and three attributes stated in prose ("is owned
by Team A", "the default region is eu-west-1", "is written in Go"). Telling
those from "Tool T is fast" and "Tool T is open source" needs judgement, which
is what A5 hands to the agent.

**A5. Candidates for the agent to judge.** *Large.* Needs A2. Done.

`wiki_admin` `action: "dispute-candidates"` returns pairs of passages that are
likely to be about the same thing: from pages that share a tag, a link or an
alias, the paragraphs that score highest against each other with the existing
search index. Each pair comes with both passages in full, so the agent can
judge without further reads.

- The server does not judge. It ranks by how much two passages overlap.
- Output is bounded: a limit on pairs and on characters per passage.
- A verdict is recorded. "These disagree" is `action: "dispute"`. "These do not"
  is remembered with a hash of both passages, and the pair is not proposed again
  until one of the passages changes. Without this the same pairs come back on
  every call and the feature is unusable.

Done when, on the labelled set, the true contradictions that the detector
misses appear among the first candidates for their pages at a rate recorded
here, and a pair judged "no conflict" is not proposed a second time.

As built (`src/dispute-candidates.ts`, tested in `src/dispute-candidates.test.ts`):
a passage is a paragraph or a list item, with the heading it is under; headings,
tables, code and passages of fewer than four words are not. Pages are related
as for the detector (a shared tag or a link) or by a shared name (title or
alias, as `pageIdentities` reads them); generated, reconciliation and dispute
pages are not a side. The score is the cosine of the two passages' words (the
search tokenizer), each weighted by how rare it is among all passages. Pairs are
found through the words they share, leaving out words in more than 2% of
passages (at least 25), which keeps the search from comparing every passage with
every other. Pairs below 0.25 are not proposed: on the labelled set 0.25
proposes one true pair more than 0.3 for a fifth more candidates, and lower
proposes no more true pairs. Left out as well: pairs whose passages hold the
excerpts of a contradiction found, recorded, settled or withdrawn, and identical
passages.

A pair's id is a hash of both pages and both passages. `no_conflict: [ids]`
with `by` records the verdict in `.dispute-verdicts.json` in the workspace,
logs it, and returns the next candidates. Every id must be a current candidate,
or nothing is recorded. A verdict whose page or passage is gone is dropped the
next time verdicts are written. `dispute-candidates` is not among the core
actions of B3, which stay as specified; whether to add it is best decided with
open decision 4, once the core set has been used.

Scores on the labelled set, every case in one wiki (146 pages that nearly all
share a tag, so a page's own pair competes with all the others); the test fails
below them:

| Measure | Rate |
|---------|------|
| True pairs the detector misses, among the first 3 candidates for their page | 4 / 4 (3 first) |
| Every true pair, with the detector's pairs kept in (the ranking alone), among the first 3 | 32 / 34 (28 first) |

The two outside the first three: `date-subject-left-out`, whose passages
("Released in 2015.") are too short to be passages, and `negation-supports`,
fifth behind four pairs from other cases that say the same of other tools
("Tool Y supports batch mode"). There are 202 candidates in all for the 146
pages, 33 of them the case pairs that are labelled `none`: telling those apart
is the judging the server leaves to the agent. On 2,000 generated pages (18,000
passages) one call takes about 1 s (2 s the first time, when it also runs the
detector), and 0.14 s for one page.

### Not in this plan

- A language model inside the server.
- Refusing a write because of a conflict.
- Contradictions between a page and its own source. That is a different check
  (does the page say what the source says) and deserves its own plan.

## Part B: the first hour

### What exists

`agent-wiki init` creates an empty workspace. The MCP server exposes 16 tools;
`wiki_admin` alone has a dozen actions. `docs/tools.md` is about 600 lines. The
state of a workspace is spread over three reports: `lint`, `raw_coverage` and
`evidence-report`. The README opens with a feature table.

Nothing shows a newcomer what the tool is for. Its distinguishing features
(noticing that a source changed, that two pages disagree, that a review no
longer counts) only appear after a workspace has lived for a while.

### The idea

Three actions should cover nine uses out of ten: put material in, ask a
question, see what is due. Everything else stays, but not at the door.

### Phases

**B1. A workspace with something in it.** *Medium.* Done.

`agent-wiki init --demo` creates a small workspace in which each of the four
worklist kinds occurs once: a page whose source has changed, two pages that
disagree, a page reviewed and then rewritten, and a raw file nobody has read.
Around eight pages and five raw files, written for this purpose, on one small
invented subject.

After `init --demo`, three commands show what the tool does:

```bash
agent-wiki worklist                     # four things are due, and why
agent-wiki call wiki_search '{"query":"..."}'   # an answer that says it is disputed
agent-wiki call wiki_search '{"query":"something that is not there"}'   # an honest "not found"
```

The demo content is also the fixture for an end-to-end test, so it cannot rot.

Done when the three commands above, run in a fresh demo workspace, give the
output that the README shows.

As built (`src/demo.ts`, tested in `src/__tests__/demo.test.ts`): open decision 3
was taken as proposed; the subject is the nightly settlement batch of an invented
payment company. The demo uses `agent-wiki search` rather than `call
wiki_search`: the CLI search now goes through the same tool an agent calls, so
it prints how far the answer can be trusted and what to write when nothing
matches. The test compares the README's example output with what the commands
print, masking only dates and scores.

**B2. One command for the state of a workspace.** *Small.* Done.

`agent-wiki status` and `wiki_admin` `action: "status"`: pages and how many have
sources, raw files and how many are cited, what is due by kind, when lint last
ran, the version. One screen. It reads the reports that exist and computes
nothing new.

Done when every number in it can be traced to one of the existing reports and
agrees with it.

As built (`src/status.ts`, tested in `src/status.test.ts` against each report):
pages come from the evidence report's source coverage, raw files from
`raw_coverage`, what is due from the worklist summary, the last lint from
`wiki/log.md`. Raw files a page does not cite can outnumber the `ingest` items:
a newer version of a cited file is listed as the reason to rewrite that page,
not as something to ingest.

**B3. A short tool list for agents.** *Medium.* Done.

A setting, `tools: core`, under which the server lists six tools: `raw_ingest`,
`raw_read`, `wiki_read`, `wiki_write`, `wiki_search`, and `wiki_admin` with
`worklist`, `status`, `lint`, `verify`, `reconcile` and `dispute` only. The full
list remains the default, so nothing changes for existing setups.

Fewer tools means fewer wrong tool choices and a smaller prompt. The handlers
are untouched; only what is listed changes.

Done when a server started with `tools: core` lists six tools, a call to a tool
outside the list is refused with a message that names the setting, and the
skill documentation has a version for the core set.

As built (tested in `src/tool-set.test.ts` through a real MCP client): `tools:
core` in `.agent-wiki.yaml`, or `AGENT_WIKI_TOOLS=core` in the server's
environment, which an MCP client configuration can set without touching the
file. Under it `wiki_admin` lists only the six actions' lines of its
description and their parameters. A call to anything else, legacy tool names
and `batch` included, is refused before it reaches a handler. The `agent-wiki`
CLI is not limited: the setting is about what an agent is offered. The skill's
core version is `skills/agent-wiki/references/core-tools.md`, and a test keeps
its tool and action list equal to the server's.

**B4. Messages that say what to do.** *Medium.*

Go through every lint message and every error the tools return, and bring them
to the form the worklist uses: what is the matter, in plain words, and what to
do next. "Sealed hash of raw/report.pdf does not match" becomes "raw/report.pdf
was changed after this page was written. Read it again and rewrite the page."
Field names stay available in the structured output for programs.

Done when no lint message and no error requires knowing an internal term to act
on it, checked by a list in this document of every message before and after.

**B5. A README that starts with an example.** *Small.* Needs B1. Done.

The README opens with the demo: install, `init --demo`, the three commands,
their output. Then what makes the tool different, in three sentences. The
feature table moves down. `docs/tools.md` gets a short first section, "the five
tools you need", in front of the reference.

Done when someone who has not seen the project can say after one screen what it
is for.

## Order

| Step | Why here |
|------|----------|
| A1 | Makes every later change to detection measurable |
| A2, A3 | The two smallest changes with an immediate effect |
| B1, B2 | The demo needs the worklist that exists; A2 makes its contradiction richer but is not required |
| B5 | Needs the demo |
| A4 | Needs A1 |
| B3, B4 | Independent; any time |
| A5 | Largest, and needs A2 |

## Open decisions

1. **Where a recorded dispute lives.**
   - (a) As a small page, `dispute-<hash>.md`, like reconciliation pages.
   - (b) In the frontmatter of both pages.
   - (c) In a dot-file next to the contradiction index.

   Proposal: (a). It is visible, it can carry the note, it survives a rebuild
   and an export without extra work, and it follows the pattern reconciliation
   already set. (b) changes two pages for a statement about their relation and
   would move `generated` questions onto them. (c) is invisible and does not
   travel with the wiki.

2. **Who may record a dispute.** Any caller, with the actor recorded and the
   action logged, as for `verify`. The alternative, humans only, would stop
   agents from doing the judging that A5 is built on.

3. **The subject of the demo workspace.** Proposal: a small invented payment
   batch system (jobs, files, a schedule, an owner), because it shows the kind
   of knowledge the tool is best at: operational facts that change and must be
   traced. The alternative is a neutral subject such as a fictional product
   manual.

4. **Whether `tools: core` becomes the default later.** Not in this plan. It
   would change what existing setups see. Worth deciding after the core set has
   been used for a while.

5. **Precision threshold for A4.** Proposal: no new pattern ships below the
   precision the date detector reaches on the labelled set. A contradiction
   warning that is often wrong teaches people to ignore all of them.
