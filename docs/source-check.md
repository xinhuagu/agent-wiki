# Source check: does a page say what its sources say?

A page lists the raw files it was written from in `sources`. Sealing ([Source drift](tools.md#source-drift)) notices when one of those files changes after the page was written. It cannot notice a page that was wrong from the start: the agent misread the runbook, copied a figure from the wrong row, or remembered a year instead of reading it. The source check reads each page against the raw files it cites and says where they differ.

It has no model of its own. It reads the page and each source with the rules the contradiction detector uses between pages ([Contradictions](tools.md#contradictions), `src/claims.ts`), so what it reports can be seen in the two texts.

## What it finds

**Mismatch.** The page and a source state the same thing with different values:

| Kind | Page | Source |
|------|------|--------|
| number | Snapshots are kept for 14 days. | Snapshots are kept for 30 days. |
| date | Fernwood Maps was launched in 2017. | Fernwood Maps was launched in 2018. |
| version | Quill Editor requires Node 18 to build. | Quill Editor requires Node 20 to build. |
| negation | Orbit Calendar supports recurring events. | Orbit Calendar does not support recurring events. |

"The same thing" is the same claim key the detector groups statements by: for a number, the sentence with the number taken out and its unit read as a dimension, so "1.5 s" and "1500 ms" agree and "2 hours" and "90 minutes" do not; for a date, the verb and what it is about; for a version, what requires what; for a negation, the whole rest of the sentence. A sentence with "it" or "they" is about what the sentence before is about, and a sentence that names nothing is about the page's subject, in the page and in its sources alike.

Only one source has to agree. A page that follows the 2025 limits and also cites the 2023 limits is not wrong; that two sources disagree is not this check's business.

A statement under a condition heading ("On Linux", "For admins") is compared only with statements under the same condition. A source that gives a figure, a year, a required version or a statement once per section ("## Aero 3 … ## Aero 4 …") is compared only in the sections that name the page's subject, and in statements that name it themselves ("## History: Kestrel was released in 2018"); when none does, that source speaks of other things and is left out. Each source is read so on its own: two sources without sections that each state the figure are two statements of it. A page and its source each have a title of their own (`# Nightly Backup`, `# Runbook: nightly backup`): a statement right under a title stands in no section.

**Not in sources.** The page states a year, a measured number or a required version that none of its sources contains in any words: "The battery lasts 12 hours", when the spec sheet gives no battery life in hours. A source contains a value when

- a year: it appears as a number of its own anywhere in the source;
- a measured number: the source has a number of the same dimension that agrees at the precision written ("about 10 hours" and "9.6 hours"), or a number with no unit that agrees in some unit of the dimension (the 40 under a table header "Duration (minutes)");
- a version: it appears as a number at least as precise ("20" or "20.11" for "20").

The source is searched as written, code included: "Build Kestrel with `Node 20`" contains Node 20, though a sentence with code in it is no claim to compare.

Such a value may still be right: a total the page adds up, a figure from a source the page forgot to cite. It is listed for someone to check, not for correcting.

## When it reports what

| Finding | Reported when |
|---------|---------------|
| mismatch | always, against the sources that could be read |
| not in sources | only when every source the page cites was read and the page is not a synthesis |

A source cannot be read when it is a URL, when the file is gone, or when it is a document whose text has not been extracted yet. A figure may come from that one, so absence is not concluded. A synthesis (`synthesis: true` or `type: synthesis`) draws conclusions of its own.

The check does not judge:

- pages generated from code (`type: code`): the code parser wrote them from the code;
- reconciliation and dispute pages: they quote both sides;
- system pages and pages without `sources`.

## Where it shows

| Where | What |
|-------|------|
| `wiki_write` result | `source_mismatches` (`claim`, `kind`, `page_says`, `source`, `source_says`) and `not_in_sources` (`kind`, `value`, `page_says`), at most 20 each, and a sentence in `next`. The write is never refused. |
| `wiki_search`, `wiki_search_read` | A cited page with a mismatch drops `strong` to `weak`; the rationale says `Source mismatch:` with both sentences. A value from nowhere does not downgrade search. |
| Worklist | A mismatch is a `rewrite` item, above a changed source and below a missing one; on a page whose source also drifted, it joins that item. A value from nowhere is a `review` item, gone once someone records a review of the page as it is now (`wiki_admin` `verify`). |
| Lint | `source-mismatch` (warning) and `not-in-sources` (info), one issue per page for the second. |
| Status | Through the worklist counts. |

The findings are kept in `.source-check-index.json` in the workspace. `wiki_write` and `wiki_delete` update the entry of their page; `lint`, `rebuild` and the worklist check every page. Search reads the index only.

## Documents

PDF, DOCX, XLSX and PPTX sources are read from text extracted once per file content and kept in `.source-text-cache/<sha256>.txt`, keyed by the hash of the file's bytes as they are, not as its sidecar recorded them, which ignores itself in Git. `wiki_write` extracts the documents its page cites, `lint` and `rebuild` those of every page; `rebuild` also drops kept text no page cites any more. A spreadsheet or CSV file is read one cell at a time, and each sheet as a section of its own, so that "Free" and "Uploads larger than 50 MB are refused" in one row are not read as one sentence. An HTML source (a fetched page, a Confluence page) is read as its text: each paragraph, list item and table cell a sentence, each heading a section, inline markup taken out without cutting the sentence, code in backticks, entities read. A document that yields no text (a scanned PDF) counts as a source that could not be read.

At most the first 524,288 characters (512 Ki) of a source's text are read, and no more of the file than that takes, so a large log or CSV costs no more than its start. Past that, mismatches are still reported from what was read, and absence is not concluded.

## Turning it off

```yaml
lint:
  check_sources: false
```

Off, nothing is checked, lint empties the index, and search stops reporting what it found before.

## Measured

`src/__tests__/fixtures/source-check-set.yaml` holds 45 labelled cases: a page, the text of its sources, and the findings expected. They cover the rules above and the cases where the check must stay quiet: units converted, a rounded figure, the figure in a table, the year in other words, one of several sections, another condition, sources that disagree among themselves, a synthesis, a source that could not be read, a value in a code block, a question (of a figure or of a year).

`src/__tests__/source-check-set.test.ts` fails when recall for any kind of finding, or precision for either finding, falls below the baseline:

| Measure | Baseline |
|---------|----------|
| recall, each of mismatch:date, mismatch:number, mismatch:version, mismatch:negation, not-in-sources:date, not-in-sources:number, not-in-sources:version | 1 |
| precision, mismatch and not-in-sources | 1 |

A labelled set written alongside the rules measures that the rules do what they were meant to; it says little about pages written by others. Add a case for every false finding met in a real wiki, then improve the rule.

## Known limits

- A statement said in other words is not compared: "Snapshots are deleted after a month" and "Snapshots are kept for 30 days" are two claims to the check. Not-in-sources then says whether the figure is anywhere in the source.
- A section of a source that names another model is only recognised as such when the source gives the claim in more than one section. A source with a single "## Aero 3" section is compared with an "Aero 5" page.
- Not-in-sources finds a value anywhere in the source, also where it means something else: "20" in "Node 20" counts for "20 minutes". This keeps the finding quiet when in doubt.
- Scanned PDFs have no text to extract; they stay unread, so a page that cites one gets no not-in-sources finding.
