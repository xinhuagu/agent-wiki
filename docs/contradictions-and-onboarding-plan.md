# Plan: contradictions that are worth trusting, and a first hour that works

Status: done. A0 to A5 and B1 to B5 below are done; A0 was not part of the original plan.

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
was first taken as proposed, with a payment batch as the subject. It was later
changed to something more familiar and less sensitive: the operations notes of an
invented photo-sharing app (a nightly backup in two jobs, an upload size limit, a
backup format, the team that owns it). The demo uses `agent-wiki search` rather than `call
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

**B4. Messages that say what to do.** *Medium.* Done.

Go through every lint message and every error the tools return, and bring them
to the form the worklist uses: what is the matter, in plain words, and what to
do next. "Sealed hash of raw/report.pdf does not match" becomes "raw/report.pdf
was changed after this page was written. Read it again and rewrite the page."
Field names stay available in the structured output for programs.

Done when no lint message and no error requires knowing an internal term to act
on it, checked by a list in this document of every message before and after.

As built: the list is [Messages before and after](#messages-before-and-after-b4)
at the end of this document. Every lint message now names the file, says what
is wrong and why it matters, and its suggestion is the next step: the tool and
the arguments to call, or the frontmatter to add. A suggestion mentions
`apply_fixes` exactly when `apply_fixes` fixes the issue. Two claims of
`apply_fixes` were not true: an orphan page is no longer marked fixable (nothing
fixed it), and a raw file without `.meta.yaml` now is fixed: its record is
written from the file as it is. Programs keep the structured fields (`category`,
`page`, `autoFixable`, and `otherPage` on a contradiction, which the server used
to read out of the message text). `src/messages.test.ts` raises one issue of
each kind and checks the form; the tests of each check pin the wording.

Errors that only name a missing or unknown argument and list the values it
takes (`"page" is required`, `unknown kind "x". Expected: rewrite | reconcile |
review | ingest`) already say what to do and are unchanged, as are the OKF
manifest checks of `format-check`, which name the field and the value to use.
Not reachable from a tool and left as they are: the COBOL parser's syntax
error, the field-lineage evaluation harness, and two internal invariants
(search without a page loader, the evidence trend window).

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
   manual. Decided later: an everyday subject instead of a payment system, the
   nightly backup of an invented photo-sharing app, with the same kind of
   operational facts.

4. **Whether `tools: core` becomes the default later.** Not in this plan. It
   would change what existing setups see. Worth deciding after the core set has
   been used for a while.

5. **Precision threshold for A4.** Proposal: no new pattern ships below the
   precision the date detector reaches on the labelled set. A contradiction
   warning that is often wrong teaches people to ignore all of them.

## Messages before and after (B4)

`<page>`, `<file>` and the like stand for the values filled in.

### Lint

| Check | Before | After |
|-------|--------|-------|
| No frontmatter | Missing YAML frontmatter. *Add frontmatter with title, type, tags, and sources* | The page has no frontmatter (the block between --- lines at the top), so it has no title, type or sources. *Run lint with apply_fixes: true to add a title, type and tags, then add the raw files it is written from as sources: [raw/...].* |
| No title | Missing or auto-generated title. *Add a meaningful title in frontmatter* | The page has no title of its own; it is shown under its file name. *Add title: &lt;what the page is about&gt; to its frontmatter and write it again.* |
| Orphan | Orphan page — no other pages link here. *Add [[&lt;slug&gt;]] to related pages or index.md* (marked fixable; nothing fixed it) | No other page links here, so the page is found only by search. *Link it from a related page with [[&lt;slug&gt;]].* (not marked fixable) |
| Broken Markdown link | Broken link: /&lt;link&gt;.md. *Create &lt;link&gt;.md or fix the link* | The link to &lt;link&gt;.md leads to no page. *Create &lt;link&gt;.md, or change the link to a page that exists.* |
| Broken wikilink | Broken link: [[&lt;link&gt;]]. *Did you mean: &lt;pages&gt;? Or create &lt;link&gt;.md* | The link [[&lt;link&gt;]] leads to no page. *If one of &lt;pages&gt; is meant, link that; otherwise create &lt;path&gt;.* |
| No sources | No sources listed — claims are not traceable to raw documents. *Add sources to frontmatter linking to raw/ files or URLs* | The page names no sources, so nothing in it can be traced back to a raw file. *Add sources: [raw/&lt;file&gt;] to its frontmatter for the raw files it is written from, or synthesis: true if it only combines other pages.* |
| Synthesis source gone | Synthesis source missing: &lt;page&gt;. *The page this synthesis derives from no longer exists. Review and update.* | &lt;page&gt;, which this page is derived from, no longer exists. *Check what this page took from it: rewrite or remove that part, and take it out of derived_from.* |
| Stale | Stale content — last modified &lt;n&gt; days ago. *Review and update if needed* | The page has not changed for &lt;n&gt; days. *Check it against its sources. If it still holds, nothing needs doing; lint.check_stale_days (now &lt;d&gt;) sets when this is reported.* |
| Contradiction | Contradiction with [[&lt;b&gt;]]: &lt;claim&gt; (about "&lt;subject&gt;"). *"&lt;a says&gt;" vs "&lt;b says&gt;" — review and resolve* | Disagrees with &lt;b&gt; about "&lt;subject&gt;" (&lt;claim&gt;): this page says "&lt;a says&gt;", &lt;b&gt; says "&lt;b says&gt;". *Check both against their sources, then settle it with wiki_admin action reconcile, page_a &lt;a&gt;, page_b &lt;b&gt;, and the page that is right as winner.* |
| Source drift | Cited source &lt;file&gt; has changed since this page was written. *Check the page against the current source, then write it again to re-seal* | &lt;file&gt;, which this page cites, has changed since this page was written. *Read the current source, correct the page and write it again; the write records the source as it is now.* (likewise "has a newer version (&lt;file&gt;) added after this page was written", "no longer exists") |
| Raw file changed | Raw file corrupted — SHA-256 mismatch. *Re-download the original source* | raw/&lt;file&gt; was changed after it was added: its content no longer matches the fingerprint (SHA-256) recorded then. Pages that cite it may describe what it said before. *Files in raw/ must not change. Put the original back (from version control, or from where it came); to keep the new content instead, add it under a new name with raw_ingest and rewrite the pages that cite it.* |
| Raw file without record | Raw file has no metadata sidecar (.meta.yaml). *Use raw_add to properly register this file* (marked fixable; nothing fixed it) | raw/&lt;file&gt; has no record of where it came from: it was put into raw/ directly, not with raw_ingest, so its fingerprint and source were never recorded. *Run lint with apply_fixes: true to record it as it is now, or move it out of raw/ and add it with raw_ingest to record where it came from.* (apply_fixes now writes the record) |

### `format-check` findings about the workspace

| Finding | Before | After |
|---------|--------|-------|
| Raw files changed | &lt;n&gt; raw file(s) failed SHA-256 integrity verification. *Restore the original raw files or re-ingest them as new immutable versions.* | &lt;n&gt; raw file(s) were changed after they were added: their content no longer matches the fingerprint (SHA-256) recorded then. *Lint names them. Put the originals back, or add the new content under a new name with raw_ingest and rewrite the pages that cite it.* |
| Raw files without record | &lt;n&gt; raw file(s) are missing .meta.yaml sidecars. *Re-ingest these files through raw_ingest so source metadata and hashes are recorded.* | &lt;n&gt; raw file(s) have no record of where they came from (no .meta.yaml next to them): they were put into raw/ directly, not with raw_ingest. *Run lint with apply_fixes: true to record them as they are now, or add them again with raw_ingest to record where they came from.* |
| Raw files not cited | &lt;n&gt; primary raw source(s) are not referenced by any wiki page. *Use raw_coverage to pick the next source to compile into wiki pages.* | &lt;n&gt; raw file(s) are cited by no wiki page yet. *wiki_admin action worklist lists them as ingest items, most useful first; write a page from each and cite it in sources.* |
| Pages without sources | &lt;n&gt; wiki page(s) are marked unsupported. *Add sources, mark true synthesis pages with synthesis: true, or keep them only if package policy allows unsupported pages.* | &lt;n&gt; wiki page(s) name no sources, so nothing in them can be traced back to a raw file. *Add sources: [raw/...] for the raw files each is written from, or synthesis: true if it only combines other pages. evidence_policy.allow_unsupported_pages in the manifest decides whether this is an error.* |
| Older pages without sources | &lt;n&gt; wiki page(s) are legacy-unsupported. *Resolve legacy pages by adding sources or marking legitimate synthesis.* | &lt;n&gt; wiki page(s) written before sources were required still name no sources. *Add sources: [raw/...] for the raw files each is written from, or synthesis: true if it only combines other pages.* |
| Pages put in directly | &lt;n&gt; wiki page(s) could not be classified as system, grounded, synthesis, unsupported, or legacyUnsupported. *Add sources, set synthesis: true, or review frontmatter.* | &lt;n&gt; wiki page(s) name no sources and are not marked as synthesis; they were probably put into wiki/ directly rather than written with wiki_write. *Add sources: [raw/...] for the raw files each is written from, or synthesis: true if it only combines other pages; lint lists them.* |
| Stale pages | &lt;n&gt; wiki page(s) are older than the configured staleness window. *Review and refresh stale pages or adjust lint.check_stale_days in runtime config.* | &lt;n&gt; wiki page(s) have not changed for longer than lint.check_stale_days allows. *Check them against their sources; if they still hold, nothing needs doing. Lint lists them, and lint.check_stale_days in .agent-wiki.yaml sets the age.* |
| Generated pages missing | One or more generated system pages are missing. *Run wiki_admin action:rebuild to regenerate index.md, timeline.md, and log.md.* | index.md, timeline.md or log.md is missing from wiki/; agent-wiki generates them. *Run wiki_admin action rebuild to generate them again.* |
| No evidence report | Evidence report has not been generated. *Run wiki_admin action:evidence-report with write:true, or rebuild with evidence_report:true.* | wiki/evidence-report.md, the summary of what the pages rest on, has not been written yet. *Run wiki_admin action evidence-report with write: true, or rebuild with evidence_report: true.* |

### Errors

| Where | Before | After |
|-------|--------|-------|
| Any path: empty | Path must be a non-empty string | A path is required, relative to wiki/ or raw/, e.g. "notes/cutoff.md". |
| Any path: absolute | Absolute paths are not allowed: "&lt;path&gt;" | "&lt;path&gt;" is an absolute path. Give the path relative to wiki/ or raw/, e.g. "notes/cutoff.md". |
| Any path: null byte | Path contains null bytes | The path contains a null byte. Give a plain path relative to wiki/ or raw/. |
| Any path: `..` | Path traversal detected: "&lt;path&gt;" escapes the allowed directory | "&lt;path&gt;" leads outside the folder it has to stay in (wiki/ or raw/). Give a path inside it, without "..". |
| `raw_ingest` add, fetch: name taken | Raw file already exists: &lt;file&gt;. Raw files are immutable. | raw/&lt;file&gt; already exists, and files in raw/ never change. To add a newer copy, call raw_ingest again with auto_version: true (it is stored next to it as a new version); to add a different file, give another filename. |
| `raw_ingest` add: source_path not allowed | sourcePath "&lt;path&gt;" is outside allowed directories. Allowed: [&lt;dirs&gt;]. Configure security.allowed_source_dirs in .agent-wiki.yaml to widen access. | source_path "&lt;path&gt;" is outside the folders files may be copied from (&lt;dirs&gt;). Copy the file into one of them, or pass its text as content, or add its folder to security.allowed_source_dirs in .agent-wiki.yaml. (the folder import says the same) |
| `raw_ingest` add: source_path missing | Either content or a valid sourcePath is required | source_path "&lt;path&gt;" does not exist on this machine. Check the path, or pass the text as content. |
| `raw_ingest` add: neither given | Either content or a valid sourcePath is required | Nothing to add: give content (the text of the file) or source_path (a file on this machine). |
| `raw_ingest` add: empty folder | No files found in directory "&lt;dir&gt;" matching pattern "&lt;glob&gt;" | No files found in the folder "&lt;dir&gt;" matching "&lt;glob&gt;". Check the path and the pattern. |
| `raw_ingest` fetch: HTTP error | Download failed: HTTP &lt;status&gt; — &lt;url&gt; | Download failed: &lt;url&gt; answered HTTP &lt;status&gt;. Check the URL; if the site needs a login, download the file yourself and add it with raw_ingest mode add. |
| `raw_ingest` fetch: no body | Empty response body | &lt;url&gt; sent no content. Try again later, or download the file yourself and add it with raw_ingest mode add. |
| `raw_ingest` Confluence, Jira: no token | … Pass a different env var name via the tool's authEnv parameter if your deployment uses a custom convention. | … Set it in the environment the server runs in, or pass auth_env with the name of the variable that holds the token. (`authEnv` is not the parameter's name) |
| `raw_ingest` Confluence, Jira: host | Host "&lt;host&gt;" is not in the allowed list: [&lt;hosts&gt;]. Configure atlassian.allowed_hosts in .agent-wiki.yaml. | &lt;host&gt; is not one of the Atlassian hosts this workspace may read from (&lt;hosts&gt;). Add it to atlassian.allowed_hosts in .agent-wiki.yaml if it is yours. |
| `raw_ingest` Confluence, Jira: API error | Confluence API &lt;status&gt; — &lt;endpoint&gt; | The same, followed by what to do for the status: 401 the token was not accepted, and the forms it takes; 403 the account may not read this; 404 check the URL; 429 wait a minute; 5xx try again later. |
| `raw_ingest` Confluence: too many pages | Reached max page limit (&lt;n&gt;). Configure atlassian.max_pages to increase. | The page tree has more than &lt;n&gt; pages, the limit set by atlassian.max_pages in .agent-wiki.yaml. Raise it, or import a page lower in the tree. |
| `raw_read` | Raw file not found: &lt;file&gt; | raw/&lt;file&gt; does not exist. Give the name relative to raw/, as raw_ingest returned it or a page's sources name it. |
| `wiki_read`, `wiki_delete`, `batch` | Page not found: &lt;page&gt; | No page &lt;page&gt; in wiki/. Give the path relative to wiki/; wiki_search finds a page by what it is about. |
| `wiki_write`: folder index | Cannot write to reserved path: &lt;page&gt;. Nested */index.md is auto-generated by wiki_rebuild. | &lt;page&gt; is generated from the pages in its folder and rewritten on every rebuild. Write to another page in that folder; it will be listed there. |
| `wiki_write`: no sources, refused | wiki_write rejected: \`&lt;page&gt;\` has no \`sources\` and no \`synthesis: true\`. Either add … (Evidence-first phase 2b is enabled — see docs/evidence-envelope.md.) | &lt;page&gt; was not written: this workspace accepts only pages that say what they rest on (evidence.reject_unsupported_writes), and it names no sources. Add sources: [raw/...] for the raw files it is written from, or synthesis: true if it only combines other pages. |
| `wiki_write`: older page, refused | wiki_write rejected: \`&lt;page&gt;\` is tagged \`legacyUnsupported\` and updating it requires resolving its evidence status. … | &lt;page&gt; was not written: this workspace accepts only pages that say what they rest on, and this page, written before that rule, still names no sources (legacyUnsupported). Add sources: [raw/...] …, or synthesis: true …. Reading the page is unaffected. |
| `wiki_delete`: generated page | Cannot delete system page: &lt;page&gt; | &lt;page&gt; is generated by agent-wiki (an index, the log or the timeline) and cannot be deleted; it is rewritten from the other pages. |
| `wiki_admin verify`: no page | verify: page not found: &lt;page&gt; | verify: page not found: &lt;page&gt;. Give the path relative to wiki/, as wiki_search or the worklist shows it. |
| `wiki_admin verify`: no frontmatter | verify: &lt;page&gt; has no frontmatter to record a review in. | The same, then: Run lint with apply_fixes: true to add one, or write the page with a title and its sources first. |
| `wiki_admin reconcile`: no page | wiki_admin reconcile: no such page "&lt;page&gt;" | The same, then: Give the path relative to wiki/, as the worklist or lint names it. |
| `wiki_admin reconcile`: page taken | wiki_admin reconcile: &lt;file&gt; exists and does not belong to &lt;a&gt; / &lt;b&gt;; not overwriting it | wiki_admin reconcile: &lt;file&gt;, where this decision would be written, already exists and is about other pages; it was left alone. Rename or move that page, then reconcile again. |
| `wiki_admin dispute`: no page | wiki_admin dispute: no such page "&lt;page&gt;" | The same, then: Give the path relative to wiki/, as wiki_search or the worklist shows it. |
| `wiki_admin dispute`: page taken | wiki_admin dispute: &lt;file&gt; exists and is not the dispute between &lt;a&gt; and &lt;b&gt;; not overwriting it | wiki_admin dispute: &lt;file&gt;, where this dispute would be written, already exists and is about other pages; it was left alone. Rename or move that page, then record the dispute again. |
| `wiki_admin dispute` withdraw: none | wiki_admin dispute: no dispute is recorded between &lt;a&gt; and &lt;b&gt; about "&lt;claim&gt;" | The same, then: Give the claim it was recorded with (without one: "recorded dispute"). |
| `code_parse`, `code_query` trace: not in raw/ | Cannot read raw/&lt;file&gt; | raw/&lt;file&gt; does not exist or is not a text file. Add the source with raw_ingest first; the code tools read it from raw/. |
| `code_query`: not parsed | Parsed normalized model not found for "&lt;file&gt;". Run code_parse on that source file first. | &lt;file&gt; has not been parsed yet. Run code_parse on it first. |
| `code_query`: parsed form unreadable | Failed to parse normalized model for "&lt;file&gt;": &lt;error&gt; | The parsed form of &lt;file&gt; cannot be read (&lt;error&gt;). Run code_parse on it again to rebuild it. (likewise for the field lineage and the code graph) |
| `code_query` impact: no graph | Compiled knowledge graph not found for "cobol". Run code_parse on one or more COBOL files, or run wiki_rebuild after parsing. | No code graph for COBOL yet: no COBOL file has been parsed. Run code_parse on one or more COBOL files first. |
| `code_query` impact: unknown node | Node not found in compiled graph: &lt;name&gt; | Nothing named "&lt;name&gt;" in the code graph. Give a program, copybook, dataset, job or step as the source spells it (or its id, such as program:PAYROLL), and run code_parse on the file that defines it if it is new. |
| `code_query` impact: several nodes | Ambiguous node_id "&lt;id&gt;" matched multiple nodes: &lt;ids&gt; / Logical name "&lt;name&gt;" is ambiguous. Use a canonical node ID or pass kind. Matches: &lt;ids&gt; | node_id "&lt;id&gt;" names more than one thing: &lt;ids&gt;. Pass kind, or one of these ids. / "&lt;name&gt;" names more than one thing: &lt;ids&gt;. Pass kind, or one of these ids as node_id. |
| `code_query` procedure_flow: unknown | Procedure not found in parsed model: &lt;name&gt; | No section or paragraph named "&lt;name&gt;" in this program. It has: &lt;up to 20 names&gt;. |
