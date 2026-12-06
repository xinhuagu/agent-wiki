# OKF v0.3 Compatibility Plan

Status: phases 0 to 4 are done. Of phase 5, the public description of the
extension keys is written; raising it upstream is open.

This plan makes `agent-wiki` able to read and write bundles of the
**Open Knowledge Format (OKF) v0.3**, the specification published by Google
Cloud in June 2026 and maintained since November 2026 at
[open-knowledge-format/open-knowledge-format](https://github.com/open-knowledge-format/open-knowledge-format).

It replaces phases 3 to 5 of [`okf-adoption-plan.md`](okf-adoption-plan.md).

## Why

There are two things called OKF.

- **Upstream OKF** is a bundle format: a directory of Markdown files with YAML
  frontmatter, where `type` is the only required key. v0.2 added provenance and
  trust fields, v0.3 added conformance rules and an extension model.
- **agent-wiki's own "OKF v0.1"** (`agent-wiki.yaml`, `format-check`,
  `evidence/okf-report.json`) was written a week after the upstream release and
  shares the name, but not the format. It describes a whole workspace: immutable
  `raw/`, mutable `wiki/`, policies, a conformance report.

Someone who reads "OKF reference implementation" in the README today expects the
upstream format and will not find it. The decision taken here:

> agent-wiki becomes an OKF v0.3 consumer and producer. What it has beyond the
> spec (sealed source hashes, source drift, contradictions, evidence envelopes)
> is expressed as OKF extension keys, not as a second format with the same name.

The upstream spec leaves room for exactly this. §12.2 lists "validity windows,
source drift signals, and a `refuted` verification event" as deferred and says to
use extension keys until the community agrees on a form. agent-wiki already
ships two of those three.

## What upstream OKF v0.3 requires

Section numbers refer to the upstream `SPEC.md`.

- **Conformance (§11.1)** is deliberately weak: every frontmatter block parses as
  a YAML mapping, and `index.md` / `log.md` follow §8 and §9 when present.
- **Concepts (§3.2)**: a `.md` file with a non-empty `type` that is not
  `index.md` or `log.md`. Other `.md` files are skipped. Dot-files are not part
  of the bundle.
- **Links (§6.1)**: only standard Markdown links count. `[[wikilinks]]` are
  explicitly not links.
- **Paths (§6)**: a leading `/` resolves from the bundle root, anything else from
  the directory of the file. Nothing outside the bundle root may be read.
- **Provenance (§5.1)**: `sources` is a list of mappings, each with a required
  `resource`. An entry without it is ignored.
- **Trust (§5.2, §5.3)**: `generated: { by, at }` and `verified: [{ by, at }]`.
  The trust tier counts only verifications at or after `generated.at`.
- **Lifecycle (§5.4, §5.5)**: `status` (`draft` | `stable` | `deprecated`),
  `superseded_by`, and `stale_after` as an absolute instant.
- **Extensions (§4.1)**: unknown keys are allowed at every level, consumers must
  not reject them, and a producer that rewrites a file must keep them. Keys that
  start with `x-` are reserved for producers.
- **Bundle metadata (§8.1)**: `okf_version`, `title`, `description`, `license` in
  the frontmatter of the bundle-root `index.md`.

## Where agent-wiki stands

Checked by reading the spec against a freshly generated workspace. The upstream
validator (`skills/okf-generate/scripts/validate.py`) has not been run against
agent-wiki output yet; that is part of phase 3.

| Area | agent-wiki today | OKF v0.3 | Gap |
|------|------------------|----------|-----|
| Page frontmatter | YAML mapping with `type`, `title`, `tags` | `type` required, rest optional | None |
| Concept ID | page path without `.md` | same | None |
| Links | `[[slug]]`, `[[slug\|alias]]` | Markdown links only | Wikilinks are invisible to an OKF consumer: no graph |
| `sources` | list of strings (`raw/report.md`, URLs) | list of mappings with `resource` | String entries are ignored by an OKF consumer: no provenance |
| Sealed hashes | `sources_sha` map (since #57) | not defined | Needs an extension key |
| `index.md` | frontmatter with `type: index`, wikilink entries | root may carry bundle metadata; entries are Markdown links | Different entry syntax, no `okf_version` |
| `log.md` | frontmatter, one Markdown table | no frontmatter, `## YYYY-MM-DD` groups | Not conformant with §9 |
| `timeline.md` | has `type: timeline` | not a reserved name | Would be read as a concept |
| Authorship and review | `created`, `updated` | `generated`, `verified`, trust tiers | No `generated`, no way to record a review |
| Staleness | relative, from lint config | absolute `stale_after` | Different model |
| Lifecycle | none per page | `status`, `superseded_by` | Not present |
| Contradictions, drift | workspace dot-files (`.contradiction-index.json`, `.source-drift-index.json`) | deferred (§12.2) | Dot-files are outside the bundle, so this state is not portable |
| Bundle metadata | `agent-wiki.yaml` manifest | root `index.md` frontmatter | Different place |
| Attested computations (§10) | none | optional | Out of scope; keys must survive a round trip |

The native `wiki/` directory already passes rule 1 of §11.1. It fails rule 2
because of `log.md`. Passing conformance is the small part. Being *useful* to an
OKF consumer needs the links and the `sources` shape.

## Design

### Native storage does not change

agent-wiki keeps `wiki/` + `raw/`, wikilinks, and string `sources`. Compatibility
is reached in two ways:

1. the reader accepts OKF shapes as well as its own (phase 1), and
2. an exporter writes a conformant bundle (phase 3).

Rewriting every existing wiki to Markdown links would break every user for a
format that is at v0.3 and still allows breaking changes before 1.0 (§12).

### Exported bundle layout

```
<bundle>/
  index.md                 # bundle metadata + listing, generated in §8 form
  log.md                   # converted to §9 form
  <page>.md ...            # wiki pages, same relative paths
  <dir>/index.md           # per directory, no frontmatter
  references/raw/...       # cited raw files with their .meta.yaml sidecars;
                           # raw Markdown as <name>.md.txt (see phase 3)
```

`timeline.md` and `evidence-report.md` are not exported: both are derived and
would otherwise be read as concepts.

### Frontmatter mapping

| agent-wiki | OKF v0.3 on export | Notes |
|------------|--------------------|-------|
| `type`, `title`, `tags` | same | |
| `sources: [raw/x.md]` | `sources: [{ resource: /references/raw/x.md }]` | In-bundle path |
| `sources: [https://…]` | `sources: [{ resource: https://… }]` | |
| `sources_sha[entry]` | `x-agent-wiki-sha256` inside that `sources` entry | Extensions are allowed inside entries (§4.1) |
| `derived_from: [a.md]` | extra `sources` entries with `resource: /a.md` | Becomes a graph edge (§6.4) |
| `updated` | `generated.at` | Approximation: `updated` also moves on trivial edits |
| (producer) | `generated.by: agent-wiki/<version>` | See open decision 5 |
| `created` | `x-agent-wiki-created` | |
| `synthesis`, `unsupported`, `legacyUnsupported` | `x-agent-wiki-synthesis`, `x-agent-wiki-unsupported`, … | Not mapped to `status`; see open decision 4 |
| `reconciles`, `reconciled_claims`, `decisions` | `x-agent-wiki-reconciles`, … | Per-claim decisions do not deprecate a page, so no `superseded_by` |
| manifest `name`, `description`, `license` | root `index.md`: `title`, `description`, `license`, `okf_version: "0.3"` | |
| manifest `wiki_policy.stale_after_days` | `stale_after` = `updated` + days | Only when the policy is set. The spec says not to invent a review date |

State that lives in workspace dot-files is computed at export time and written
onto the concept, so it travels with the bundle:

| agent-wiki state | Extension key on the concept |
|------------------|------------------------------|
| open contradictions | `x-agent-wiki-disputed-by: [/other.md]` |
| source drift | `x-agent-wiki-source-drift: [{ resource, reason, newer }]` |

### Links

- Export: `[[slug]]` becomes `[Title](relative/path.md)`, `[[slug|alias]]` becomes
  `[alias](relative/path.md)`. An unresolved wikilink becomes plain text and is
  listed in the export report (changed in phase 3, see there).
- Read: the link extractor recognises Markdown links to in-bundle `.md` files in
  addition to wikilinks. `wiki_graph`, lint (orphans, broken links) and
  auto-linking then see one graph whichever syntax a page uses. An imported
  bundle is not rewritten.

### Reading OKF shapes (consumer rules, §11.2)

- `sources` entries may be strings or mappings; a mapping contributes its
  `resource`. One mapping without the list dash is a list of one.
- A scalar `tags` is one tag. Null, empty string and empty list mean absent.
- `index.md` and `log.md` are never concepts, whatever their frontmatter.
- Unknown keys are kept on every write. `wiki_write` already keeps unknown
  top-level keys; nested ones need a test.
- A path that resolves outside the bundle root is external and is not read.
- `status: deprecated` and a past `stale_after` lower the search envelope the way
  contradictions and source drift do. An unparseable `stale_after` is never
  treated as fresh.
- The trust tier (unverified, machine-confirmed, human-reviewed) is computed
  from current `verified` events and shown in read results. It does not raise
  envelope confidence in the first version.

### Per-claim provenance

The old plan had `evidence/claim-provenance.json`. OKF already has a mechanism:
a footnote whose label is the `id` of a `sources` entry (§5.1). agent-wiki adopts
that and drops the separate file.

### The name

agent-wiki's own format stops being called "OKF". Proposed: the
**agent-wiki package profile**, defined as "an OKF v0.3 bundle plus the
`x-agent-wiki-*` extension keys and a `raw/` evidence layer". The manifest keeps
working: `format: agent-wiki-okf` stays accepted for existing workspaces.

## Phases

### Phase 0: naming and documentation

- README and both OKF documents say what upstream OKF is and how agent-wiki
  relates to it.
- The existing manifest, `format-check` and report are renamed in prose.

Done when a reader of the README can tell in one screen that agent-wiki reads and
writes upstream OKF, and what it adds.

### Phase 1: tolerant reader

- `sources` as strings or mappings; single-item coercions.
- Markdown links counted as links.
- `status`, `superseded_by`, `stale_after` read and reflected in the envelope.
- Trust tier computed and shown.
- Round-trip preservation of unknown and nested keys.

Done when the four upstream sample bundles (`acme_retail`, `crypto_bitcoin`,
`ga4`, `stackoverflow`) can be placed in `wiki/` and searched, read, linted and
graphed without errors, and a `wiki_write` to one of their concepts loses no key.

Result: done. The four bundles load with every file parsed, no broken links and
no orphans; lint reports only missing sources on concepts that have none. The
regression test uses a small hand-written v0.3 bundle rather than a vendored
copy of the upstream ones (open decision 7). Not covered here: rebuilding the
index rewrites every `index.md` in agent-wiki's own form (root bundle metadata is
kept); making that output follow §8 belongs to open decision 6.

### Phase 2: import

- `agent-wiki import --format okf <dir|archive>`.
- Checks §11.1 before copying; refuses paths that leave the bundle root.
- Reports what was imported: concepts, skipped files, warnings.

Done when importing a sample bundle into an empty workspace gives the same search
and graph results as phase 1, and a malformed bundle is refused with the rule it
breaks.

Result: done. The four upstream sample bundles import with every copied file
byte-identical, no findings, no broken links and no orphans. Also exposed as
`wiki_admin` `action: "import"`. Decisions taken on the way:

- The bundle root becomes the wiki root. Importing below a subdirectory would
  change what a leading `/` means, so it is not offered.
- The bundle's root `log.md` is not imported: agent-wiki appends its own
  operation log to that file in a different form. The bundle's history is
  therefore lost on import. Carrying it over belongs to open decision 6.
- Archives: `.zip` only. A tarball has to be unpacked first.
- A wiki holds one bundle root.

### Phase 3: export

- `agent-wiki export --format okf --out <dir>`, with the mapping above.
- CI runs the upstream validator on the exported fixture with `--strict`.
- Round-trip test: export, import into an empty workspace, export again; the two
  bundles are equal.

Done when the upstream validator reports no errors and no warnings on an exported
workspace that includes grounded, synthesis, reconciliation and drifted pages.

Result: done. Also exposed as `wiki_admin` `action: "export"`. CI exports the test
fixture and runs the upstream validator on it with `--strict`, at a pinned commit
of the spec repository. What turned out differently from the design above, each
because the validator (or the round trip) required it:

- **Unresolved wikilinks become plain text, not links.** The validator warns
  about a link whose target is not in the bundle (W115), so a bundle with
  dangling links does not pass `--strict`. The export report lists them.
- **Raw Markdown is copied as `<name>.md.txt`.** Every `.md` file in a bundle is
  either a concept or a warning (W120), and a raw file with a `type` in its
  frontmatter would become a concept. The bytes are unchanged, so the sealed
  hash still matches. Other raw files keep their names. If raw/ already has a
  file called `<name>.md.txt`, the Markdown file goes to `<name>.md.raw.txt`.
- **`derived_from` entries are marked.** They become `sources` entries with
  `x-agent-wiki-relation: derived_from`, so they can be told apart from cited
  evidence when the bundle is read back.
- **Extension keys are read back.** When agent-wiki writes such a page it moves
  the keys to their native names, so the file is native again. A page that carries `x-agent-wiki-synthesis`,
  `x-agent-wiki-reconciles` and so on is read as if it had the native key. Without
  this an exported reconciliation page stopped settling its contradiction after
  the import.
- **Pages already in OKF form are copied byte for byte.** Only a page with
  something to translate is re-serialised. Exporting an imported bundle
  therefore gives the bundle back.
- **The round trip is equal except for `log.md`.** The log is the history of the
  workspace that was exported, and an import does not carry it over (see phase
  2), so the second bundle has the second workspace's log.
- **`stale_after` and `generated.at`** come from `updated`. A page without
  `updated` gets neither.

Carried state on import: `x-agent-wiki-source-drift` is read back. The importing
workspace has no seal to check the page against, so the finding of the exporting
workspace stays in force (lint reports it, search lowers the envelope) until the
page is written again. `x-agent-wiki-disputed-by` is not read back, because the
importing workspace detects contradictions itself from the same pages.

Not done here: the native `log.md` and `index.md` keep their forms (open decision
6).

### Phase 4: trust

- `wiki_write` records `generated`.
- A way to record a review, which appends a `verified` event.
- The trust tier takes part in the evidence envelope.

Done when a page reviewed by a human and then rewritten by an agent drops from
human-reviewed to unverified, as §5.3 requires.

Result: done.

- `wiki_write` writes `generated: { by, at }`. `by` is the new `actor` argument
  or `agent-wiki/<version>` (open decision 5: both, the tool by default). `at`
  moves only when the body changes beyond whitespace and `[[wikilink]]` markup
  (code and Markdown links are compared exactly), so
  auto-linking and frontmatter edits do not invalidate a review (§5.2).
- `agent-wiki verify <page> --by <actor>` and `wiki_admin` `action: "verify"`
  append a `verified` event and change nothing else.
- Both fields belong to the server. `wiki_write` ignores what the submitted
  frontmatter says about them, so a write cannot add or drop a review.
- Envelope: trust never raises confidence. `wiki_search` takes `min_trust`;
  when the top cited page is below it, `strong` becomes `weak`. A review that
  predates the last change is named in the rationale and marked
  `review_lapsed` on the result, without lowering confidence: such a page is
  not worse than one nobody ever reviewed.
- A page without `generated` whose text does not change on a write stays
  without it: how that text was made is not known.

Not done: there is no check that the caller of `verify` is who the actor says.
OKF calls the tiers advisory (§5.3); every review is written to the operation
log.

### Phase 5: upstream

- Describe the `x-agent-wiki-*` keys for source drift and contradictions in a
  short public document.
- Raise them upstream as input to the items §12.2 defers.

This is the phase where agent-wiki can contribute something the spec does not
have yet.

Result: the document is written, [`okf-extensions.md`](okf-extensions.md). It
defines every `x-agent-wiki-*` key and says, for source drift and contradictions,
what a field in the specification would have to cover. Raising it upstream is
the owner's decision and has not been done.

## Open decisions

These need the owner's call before the phase that depends on them.

1. **Name of the agent-wiki profile** (phase 0). Proposed: "agent-wiki package
   profile". The point is only that it is not called OKF.
2. **Native link syntax** (phase 1). Proposed: keep wikilinks, read both, convert
   on export. The alternative, switching native storage to Markdown links,
   removes the conversion but breaks existing wikis.
3. **Raw files in an export** (phase 3). Proposed: copy cited raw files to
   `references/raw/`. A raw Markdown file that itself has frontmatter with `type`
   would then be read as a concept; the exporter lists such files in its report.
   The alternative is to export only URLs and hashes, which keeps the bundle
   small and loses portability of the evidence.
4. **`unsupported` pages and `status`** (phase 3). Proposed: do not map to
   `status: draft`. "No sources" and "not yet reviewed" are different statements.
5. **`generated.by`** (phase 3 and 4). Proposed: `agent-wiki/<version>`, the tool
   that wrote the file. The alternative is an actor passed by the caller, which
   says more and can be wrong.
6. **Native `log.md` and `index.md`** (after phase 3). Changing them to the §8 and
   §9 forms would make an unexported `wiki/` directory conformant by itself. It
   changes generated files that users may have tooling around.
7. **Upstream fixtures** (phase 1). The sample bundles are Apache 2.0. Either
   vendor a copy under `test/fixtures/` or fetch them in CI.

8. **A Markdown parser instead of the hand-written link scanner** (any time).
   Phase 1 reads Markdown links with a scanner in `src/okf-compat.ts`, because
   the project has no Markdown parser dependency. It covers inline, reference
   and shortcut links, destinations in angle brackets or with balanced
   parentheses, backslash escapes, and code that must be skipped: fenced (by
   length and character, also inside blockquotes and list items), indented, and
   code spans, including across a line break. It is not a CommonMark
   implementation, and review of #62 kept finding further edge cases, two per
   round. The decision taken for now: stop there and merge.

   The alternative is to parse the page body with a real parser and walk the
   link nodes.

   - Candidates: `micromark` with `mdast-util-from-markdown` (CommonMark and,
     with its extension, the GFM tables and footnotes OKF §4.2 names), or
     `markdown-it`.
   - Gain: links, reference definitions and every kind of code are found by
     construction, so this class of bug ends. The parser also gives exact
     positions, which the graph's snippets and the exporter (phase 3: rewriting
     `[[wikilinks]]` as Markdown links) both need. The same pass could read
     OKF footnotes for per-claim provenance.
   - Cost: one more runtime dependency in a package that so far parses pages
     with regular expressions; a parse of every page on every index build, so
     it needs measuring on a large wiki; `[[wikilinks]]` are not Markdown and
     still need their own handling.
   - What stays the same: `extractLinks` and `scanLinks` keep their signatures,
     so only the inside of `okf-compat.ts` changes, and the existing tests are
     the acceptance suite.

   Reasons to pick it up: phase 3 turns out to need positions the scanner
   cannot give reliably, or a real bundle hits one of the gaps below.

   Known gaps of the scanner at the time of merging:
   - A fence opened inside a blockquote and never closed should end where the
     blockquote ends. The scanner keeps it open to the end of the page, so
     links after such a quote are missed. (Reported in the last review round of
     #62, not fixed.)
   - Link text with brackets nested more than one level deep.
   - HTML blocks and inline HTML are read as text.
   - Setext headings, tables and other block structure are not interpreted;
     only code is told apart from prose.

## Not in scope

- Attested computations (§10): keys are preserved, nothing is executed.
- Serving bundles to Google Knowledge Catalog or any other catalog.
- Changing the evidence envelope contract.
- Chasing each pre-1.0 spec revision as it lands. Each new upstream version gets
  its own small issue.

## Relation to the earlier adoption plan

| Earlier plan | Now |
|--------------|-----|
| Phase 0 to 2: docs, manifest, `format-check`, package report | Stay, renamed (phase 0 here) |
| Phase 3: evidence export files | Replaced by extension keys on concepts and OKF footnotes |
| Phase 4: export and import | Phases 2 and 3 here, targeting upstream OKF |
| Phase 5: compatibility and governance | Follows upstream versioning (§12) |

## References

- OKF v0.3 specification: https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md
- OKF v0.3 announcement: https://cloud.google.com/blog/products/data-analytics/introducing-okf-v0-3
- Upstream validator: `skills/okf-generate/scripts/validate.py` in the spec repository
- Earlier plan: [`okf-adoption-plan.md`](okf-adoption-plan.md)
- Format thesis: [`open-knowledge-format.md`](open-knowledge-format.md)
