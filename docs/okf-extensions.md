# agent-wiki extension keys for OKF v0.3

agent-wiki exports a workspace as an [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format)
v0.3 bundle. Whatever OKF has a field for is written with that field. The rest is
written under extension keys with the prefix `x-agent-wiki-`, as §4.1 of the
specification asks producers to do.

This document defines those keys. It is written for two readers: someone who
receives a bundle that agent-wiki exported and wants to know what the keys mean,
and someone who is working out how OKF itself could express the same things.
§12.2 of the specification defers two of them, source drift signals and typed
relationships between concepts, and says to use extension keys until there is
agreement on one form. The keys below are one form that is implemented and in use.

A consumer that does not know these keys loses nothing it had before. They are
ordinary extension keys, and the bundle that agent-wiki's own build exports is
checked on every change with the specification's validator in strict mode.

## Summary

| Key | Where | Meaning |
|-----|-------|---------|
| [`x-agent-wiki-source-drift`](#source-drift) | concept | Cited evidence has changed since the concept was written |
| [`x-agent-wiki-sha256`](#sealed-sources) | `sources` entry | Hash of the cited file when the concept was written |
| [`x-agent-wiki-disputed-by`](#contradictions) | concept | Other concepts that state something else |
| [`x-agent-wiki-reconciles`, `-reconciled-claims`, `-decisions`](#reconciliation) | concept | A recorded decision between two disputing concepts |
| [`x-agent-wiki-disputes`, `-dispute`](#recorded-disputes) | concept | A disagreement someone recorded between two concepts |
| [`x-agent-wiki-relation`](#derivation) | `sources` entry | The entry is a concept this one was derived from |
| [`x-agent-wiki-synthesis`, `-unsupported`, `-legacy-unsupported`](#grounding) | concept | How the concept is grounded |
| `x-agent-wiki-created` | concept | When the page was first written (`generated.at` is the last change) |

Paths in these keys follow §6.2: a leading `/` means the bundle root, and each
segment is percent-encoded.

## Source drift

**The problem.** A concept is written from a source. Later the source changes.
The concept still reads well, still has its `sources`, and may still carry a
human review, but it now describes a document that no longer says that.
`stale_after` does not cover this: it is a date somebody chose in advance, not
an observation that the ground has moved.

**Sealing.** To notice drift, the producer has to know what the source looked
like. When agent-wiki writes a concept, it records the SHA-256 of every cited
file it can read, inside the `sources` entry:

<a id="sealed-sources"></a>

```yaml
sources:
  - resource: /references/raw/q3-report.pdf
    x-agent-wiki-sha256: 883a4cbc4435cdb0709436968a643027bbf229fee1ffee4ae1173cb8bd3fd05c
  - resource: https://example.com/q3      # not sealed: nothing local to hash
```

- The hash is of the file's bytes when the concept was last written. It is
  renewed on every write of the concept.
- An entry without the key is not sealed. Nothing can be said about drift for it.
- The copy under `references/raw/` in an exported bundle is the file as it is at
  export time. It matches the hash exactly when there is no drift.

**The signal.** When a sealed source no longer matches, the concept carries:

```yaml
x-agent-wiki-source-drift:
  - resource: /references/raw/q3-report.pdf
    reason: changed
```

Each item has:

| Field | Required | Meaning |
|-------|----------|---------|
| `resource` | yes | The `sources` entry concerned, by its `resource` |
| `reason` | yes | `changed`, `missing` or `superseded` |
| `newer` | no | With `superseded`: the path of the newer version |

| `reason` | Meaning |
|----------|---------|
| `changed` | The file exists and its content differs from the sealed hash |
| `missing` | The file is gone |
| `superseded` | The file is unchanged, but a newer version of the same document was added after the concept was written (`report_v2.xlsx` next to `report.xlsx`) |

**Rules for producers.**

- Write the key only from an observation: a hash that was compared, a file that
  was looked for. Do not write it from age or from a guess.
- Remove the key when the concept is written again. Writing is the author's
  re-check against the current source, and it re-seals.
- The key is absent when there is no drift. An empty list means the same.

**Rules for consumers.**

- Treat a concept with the key as *not confirmed against its current sources*.
  It is not wrong, and it is not deprecated. agent-wiki lowers the confidence of
  an answer that rests on such a concept from strong to weak and names the
  source.
- A consumer that has the source files and the hashes can check for itself and
  need not rely on the key. A consumer that has only the bundle cannot, and for
  it the key is the only way the finding travels. For that reason agent-wiki
  keeps a received finding in force until the concept is rewritten.
- Drift is independent of the trust tier (§5.3). A concept can be
  human-reviewed and drifted at once: the review was of the text against the
  source as it was.

**Relation to the specification.** §12.2 names "source drift signals" as
deferred. Two smaller pieces would cover what the keys above do:

1. an optional content hash on a `sources` entry, and
2. a concept-level list of sources that have moved on, with a reason.

A `refuted` verification event, deferred in the same sentence, is a different
thing: it records that somebody checked and found the concept wrong. Drift
records that nobody has checked since the source changed.

## Contradictions

**The problem.** Two concepts in one bundle say different things about the same
fact: one gives a release year of 2015, the other 2018. Each is well-formed and
sourced. A consumer that retrieves only one of them answers with confidence and
has no way to know there is a second opinion in the same bundle.

**The signal.** Each concept in an open contradiction names the others:

```yaml
x-agent-wiki-disputed-by:
  - /yolo-history.md
```

- The value is a list of paths to concepts in the bundle.
- The relation is symmetric: if A lists B, B lists A.
- The key says *that* the concepts disagree, not about what. The claim itself is
  in the text of the two concepts.
- A contradiction that has been decided (see below) is not listed.

**Rules for consumers.**

- When an answer rests on a concept with the key, read the listed concepts too,
  or say that the bundle disagrees with itself on this point. agent-wiki lowers
  the confidence of such an answer from strong to weak and names the other
  concept.
- A consumer with its own way of detecting contradictions should prefer its own
  result, since it reflects the concepts as they are now. agent-wiki does this:
  it does not read the key back, it detects again.

**How agent-wiki detects.** By comparing statements of the same shape (a date, a
number with a unit) between concepts that share a tag or link to each other. The
method is not part of this definition. The key only carries the result.

<a id="reconciliation"></a>

**Recording a decision.** When someone decides which of two concepts is right,
agent-wiki writes a third concept that records the decision. Neither of the two
is edited. The deciding concept carries:

```yaml
x-agent-wiki-reconciles:
  - yolo-history.md
  - yolo-origin.md
x-agent-wiki-reconciled-claims:
  - released in year
x-agent-wiki-decisions:
  - claim: released in year
    subject: yolo
    winner: yolo-origin.md
    superseded: yolo-history.md
    kept_excerpt: released in 2015
    superseded_excerpt: released in 2018
    note: The original paper is dated 2015.
    decided_at: "2026-12-06T03:06:12.852Z"
```

- `x-agent-wiki-reconciles`: the two concepts the decision is about.
- `x-agent-wiki-reconciled-claims`: the claims it covers. A new disagreement
  between the same two concepts is not covered and is reported again.
- `x-agent-wiki-decisions`: one item per claim, with what was kept, what was set
  aside, and why. `subject` is what the claim is about, when it names a thing: one
  claim can stand for statements about two things ("requires java ?" for Service A
  and for Service B), and the decision settles only the one it names. A decision
  without `subject` settles the claim whatever it is about. For a recorded dispute,
  the decision settles it only while `kept_excerpt` and `superseded_excerpt` are the
  dispute's two passages.

The losing concept is not given `status: deprecated` or `superseded_by`. A
decision is about one claim. The rest of that concept may be right, and
deprecating it would withdraw all of it.

<a id="recorded-disputes"></a>

**Recording a dispute.** Detection compares dates, numbers, required versions,
negations and frontmatter values. When someone sees a disagreement it misses
("keeps its index in Postgres" against "keeps its index in S3"), agent-wiki
records it in a concept of its own:

```yaml
x-agent-wiki-disputes:
  - page: tool-t-limits.md
    excerpt: Tool T keeps its index in S3.
  - page: tool-t.md
    excerpt: Tool T keeps its index in Postgres.
x-agent-wiki-dispute:
  claim: index store
  recorded_by: human:ana
  recorded_at: "2026-12-06T10:00:00.000Z"
  note: The 2.0 release notes name Postgres.
```

- `x-agent-wiki-disputes`: the two concepts, each with the passage that is
  disputed. The dispute holds only while both passages are still in their
  concepts.
- `x-agent-wiki-dispute`: what is disputed, and who recorded it (an OKF actor),
  when and why. A dispute withdrawn as a mistake has `withdrawn: {by, at, note}`
  and no longer holds.
- The two concepts are listed in each other's `x-agent-wiki-disputed-by` while
  the dispute holds, as for a detected contradiction. A decision settles it the
  same way, with the dispute's `claim` in `x-agent-wiki-reconciled-claims`.

**Relation to the specification.** OKF has no statement that two concepts
conflict. `superseded_by` is the nearest field, and it means something else:
this concept is replaced as a whole. Typed relationships between concepts are
deferred in §12.2; "disputes" and "decides between" are two relationship types
that an agent-maintained corpus needs early, because agents add concepts faster
than anyone reads them side by side.

## Derivation

A synthesis concept is written from other concepts, not from outside sources.
Those concepts are listed in `sources`, where §6.4 makes them graph edges, and
marked so that they can be told apart from cited evidence:

<a id="derivation"></a>

```yaml
sources:
  - resource: /yolo-origin.md
    x-agent-wiki-relation: derived_from
  - resource: /yolo-history.md
    x-agent-wiki-relation: derived_from
```

`derived_from` is the only value in use. An entry without the key is evidence.

## Grounding

<a id="grounding"></a>

| Key | Meaning |
|-----|---------|
| `x-agent-wiki-synthesis: true` | The concept combines other concepts and is not expected to cite outside sources |
| `x-agent-wiki-unsupported: true` | The concept has no sources and is not a synthesis |
| `x-agent-wiki-legacy-unsupported: true` | The same, for a concept written before sources were required |

These are not mapped to `status`. "Has no sources" and "is a draft" are
different statements: a draft may be fully sourced, and an unsourced page may be
what the author considers finished.

## What agent-wiki does with the keys on import

| Key | On import |
|-----|-----------|
| `-source-drift` | In force until the concept is rewritten: reported by lint, lowers answer confidence |
| `-sha256` | Kept in the file; not checked, because the importing workspace has no original to compare with |
| `-disputed-by` | Not read; contradictions are detected again |
| `-reconciles`, `-reconciled-claims`, `-decisions` | Read: the decision still settles its contradiction |
| `-disputes`, `-dispute` | Read: the dispute holds while both passages are unchanged |
| `-relation` | Read: the concept is derived from the marked entries |
| `-synthesis`, `-unsupported`, `-legacy-unsupported`, `-created` | Read as the native fields |

When agent-wiki itself rewrites an imported concept, it moves these keys back to
its native field names. The next export writes them as extension keys again.

## Stability

The keys are defined by the agent-wiki version that wrote the bundle, which is
recorded in `generated.by` (`agent-wiki/<version>`). They may change while OKF
is below 1.0. If OKF adopts a field for any of them, agent-wiki will write that
field and keep reading the extension key.

## See also

- [`okf-compat-plan.md`](okf-compat-plan.md): how agent-wiki reads and writes OKF v0.3
- [`tools.md`](tools.md): the export and import commands, source drift, contradictions
- [OKF v0.3 specification](https://github.com/open-knowledge-format/open-knowledge-format), §4.1 (extension keys), §5 (provenance and trust), §12.2 (deferred items)
