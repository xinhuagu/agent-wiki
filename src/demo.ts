/**
 * `agent-wiki init --demo`: a small workspace in which a newcomer sees in a few commands what
 * the tool is for: a source changes under a page, and search stops vouching for the page.
 *
 * The subject is invented: the nightly settlement batch of Kestrel Pay, a payment company
 * that does not exist. It has the kind of knowledge agent-wiki is built for: operational
 * facts that change and have to be traced to where they came from.
 *
 * What is due once it is built, and how it comes about:
 *
 *   reconcile  settlement-cutoff.md and settlement-history.md give different years for
 *              when the settlement cutoff was introduced. Their sources disagree too.
 *   review     bank-file-format.md was reviewed by a person and has been rewritten since.
 *   ingest     raw/incident-2026-10-14.md was added and no page cites it.
 *
 * And the one the reader brings about: inbox/setl-schedule.md is a newer batch schedule.
 * `agent-wiki raw-add inbox/setl-schedule.md` adds it as raw/setl-schedule_v2.md; from then
 * on setl01-posting-job.md, which was written from the old schedule, searches as weak and
 * is on the worklist for a rewrite.
 *
 * The content is also the fixture of an end-to-end test (src/__tests__/demo.test.ts), so
 * the README's example output cannot drift from what the commands print.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Wiki, isSystemPage } from "./wiki.js";
import { handleTool } from "./server.js";

interface DemoPage {
  path: string;
  title: string;
  type: string;
  tags: string[];
  sources: string[];
  body: string;
}

const RAW_FIRST: Array<{ name: string; description: string; content: string }> = [
  {
    name: "setl-runbook.md",
    description: "Settlement Ops runbook for the nightly settlement batch",
    content: `# Runbook: nightly settlement batch (SETL)

Owner: Settlement Ops. Kestrel Pay is a fictional company.

The batch settles the day's card payments with the acquiring banks. It runs every night in
two jobs:

1. SETL01 posts the day's captured card payments to the merchant ledger.
2. SETL02 builds the bank file from the ledger and sends it to the clearing bank.

SETL02 starts only when SETL01 has finished without errors. If SETL01 fails, page the
Settlement Ops on-call and do not start SETL02 by hand.

Payments captured after the cutoff, 23:00 Europe/Berlin, settle the next night.
The settlement cutoff was introduced in 2021, when the second clearing bank was added.

The bank file is fixed-width text, one record per merchant, with a header and a trailer
record. The clearing bank rejects a file whose trailer total does not match its records.
`,
  },
  {
    name: "setl-schedule.md",
    description: "Batch schedule, valid from 2026-01-01",
    content: `# Batch schedule (valid from 2026-01-01)

| Job    | Start (UTC) | Depends on |
|--------|-------------|------------|
| SETL01 | 01:00       | -          |
| SETL02 | after SETL01 | SETL01    |
`,
  },
  {
    name: "cutoff-memo-2019.md",
    description: "Memo announcing the settlement cutoff for large merchants",
    content: `# Memo: a settlement cutoff for large merchants

From 1 July 2019, payments captured after 23:00 Europe/Berlin settle on the next night.
This applies to merchants with more than 10,000 payments a day.
The settlement cutoff was introduced in 2019 to stop the bank file from missing the clearing
bank's window.
`,
  },
];

/** Left in inbox/ for the reader to add: a newer version of raw/setl-schedule.md. */
const INBOX: Array<{ name: string; content: string }> = [
  {
    name: "setl-schedule.md",
    content: `# Batch schedule (valid from 2026-11-01)

SETL01 moves earlier to give SETL02 more time before the clearing bank's window.

| Job    | Start (UTC) | Depends on |
|--------|-------------|------------|
| SETL01 | 00:30       | -          |
| SETL02 | after SETL01 | SETL01    |
`,
  },
];

/** Added after the pages were written: a report nobody has read. */
const RAW_LATER: Array<{ name: string; description: string; content: string }> = [
  {
    name: "incident-2026-10-14.md",
    description: "Incident report: SETL02 sent no bank file on 2026-10-14",
    content: `# Incident 2026-10-14: no bank file sent

SETL02 did not send the bank file. SETL01 had finished late because a merchant sent its
captures twice, and the duplicate records doubled the posting time. The clearing bank's
window closed before SETL02 started. Payments settled one night late.

Follow-up: SETL01 rejects a capture whose payment ID it has already posted.
`,
  },
];

const PAGES: DemoPage[] = [
  {
    path: "settlement-batch.md",
    title: "Nightly Settlement Batch",
    type: "overview",
    tags: ["settlement"],
    sources: ["raw/setl-runbook.md"],
    body: `The nightly settlement batch settles each day's card payments with the clearing banks.
It runs as two jobs, [[setl01-posting-job]] and then [[setl02-bank-file-job]], and is owned
by [[settlement-ops]]. Payments captured after the [[settlement-cutoff]] wait a night.

Kestrel Pay is a fictional company; this workspace is the agent-wiki demo.`,
  },
  {
    path: "setl01-posting-job.md",
    title: "SETL01 Posting Job",
    type: "concept",
    tags: ["settlement", "jobs"],
    sources: ["raw/setl-schedule.md"],
    body: `SETL01 posts the day's captured card payments to the merchant ledger. It starts at
01:00 UTC every night. [[setl02-bank-file-job]] waits for it to finish.`,
  },
  {
    path: "setl02-bank-file-job.md",
    title: "SETL02 Bank File Job",
    type: "concept",
    tags: ["settlement", "jobs"],
    sources: ["raw/setl-runbook.md"],
    body: `SETL02 builds the bank file from the merchant ledger and sends it to the clearing bank.
It starts only when [[setl01-posting-job]] has finished without errors; nobody starts it by
hand. The file's layout is described in [[bank-file-format]].`,
  },
  {
    path: "settlement-cutoff.md",
    title: "Settlement Cutoff",
    type: "concept",
    tags: ["settlement", "cutoff"],
    sources: ["raw/cutoff-memo-2019.md"],
    body: `Payments captured after 23:00 Europe/Berlin settle on the next night.

The settlement cutoff was introduced in 2019, at first for large merchants, so that the bank
file would reach the clearing bank before its window closed.`,
  },
  {
    path: "settlement-history.md",
    title: "Settlement History",
    type: "event",
    tags: ["settlement", "cutoff"],
    sources: ["raw/setl-runbook.md"],
    body: `How the settlement batch came to be as it is.

- The batch was split into two jobs, SETL01 and SETL02, so that a failed posting run
  cannot send a bank file.
- The settlement cutoff was introduced in 2021, when the second clearing bank was added.`,
  },
  {
    path: "bank-file-format.md",
    title: "Bank File Format",
    type: "concept",
    tags: ["settlement", "bank-file"],
    sources: ["raw/setl-runbook.md"],
    body: `The bank file is fixed-width text: a header record, one record per merchant, and a
trailer record with the total of all merchant records.`,
  },
  {
    path: "settlement-ops.md",
    title: "Settlement Ops",
    type: "person",
    tags: ["settlement", "team"],
    sources: ["raw/setl-runbook.md"],
    body: `The team that owns the nightly settlement batch. When SETL01 fails, their on-call is
paged; SETL02 is not started by hand.`,
  },
  {
    path: "glossary.md",
    title: "Settlement Glossary",
    type: "note",
    tags: ["settlement", "glossary"],
    sources: ["raw/setl-runbook.md"],
    body: `- **Capture**: a card payment the merchant has asked to be paid out.
- **Posting**: writing captured payments to the merchant ledger ([[setl01-posting-job]]).
- **Bank file**: what is sent to the clearing bank ([[bank-file-format]]).
- **Cutoff**: the time after which a capture settles the next night ([[settlement-cutoff]]).`,
  },
];

/** The page a person reviewed, and the text it was rewritten with afterwards. */
const REVIEWED = {
  path: "bank-file-format.md",
  by: "human:dana",
  rewrittenBody: `The bank file is fixed-width text: a header record, one record per merchant, and a
trailer record with the total of all merchant records. The clearing bank rejects the whole
file when the trailer total does not match the merchant records.`,
};

export const DEMO_QUERIES = {
  /** Hits setl01-posting-job.md, which inbox/setl-schedule.md makes out of date. */
  changing: "SETL01 posting job",
  /** Hits two pages that disagree. */
  disputed: "settlement cutoff",
  /** Hits nothing. */
  missing: "refund policy",
};

function pageText(p: DemoPage, body = p.body): string {
  const fm = [
    "---",
    `title: ${p.title}`,
    `type: ${p.type}`,
    `tags: [${p.tags.join(", ")}]`,
    `sources: [${p.sources.join(", ")}]`,
    "---",
  ];
  return `${fm.join("\n")}\n# ${p.title}\n\n${body}\n`;
}

/** Wait until the clock has moved on, so that "after" is strictly after. */
async function tick(): Promise<void> {
  const start = Date.now();
  while (Date.now() <= start) await new Promise((r) => setTimeout(r, 2));
}

export interface DemoResult {
  configRoot: string;
  workspace: string;
  pages: string[];
  raw: string[];
  /** Files left for the reader to add, relative to the workspace. */
  inbox: string[];
}

/**
 * Create the demo workspace at `target` (and `workspace`, when the data lives apart from
 * the config). Refuses a directory that already has pages or raw files.
 */
export async function createDemo(target: string, workspace?: string): Promise<DemoResult> {
  // The workspace the wiki will use, as Wiki.loadConfig resolves it: --workspace, else
  // AGENT_WIKI_WORKSPACE, else the target. The checks below must look where the demo writes.
  const ws = resolve(workspace || process.env.AGENT_WIKI_WORKSPACE || target);
  const apart = ws === resolve(target) ? undefined : ws;
  for (const dir of [join(ws, "wiki"), join(ws, "raw")]) {
    const taken = existsSync(dir) && readdirSync(dir, { recursive: true }).some((f) => {
      const name = String(f).replace(/\\/g, "/");
      return dir.endsWith("raw") ? !name.endsWith(".meta.yaml") && !name.startsWith(".") : name.endsWith(".md") && !isSystemPage(name);
    });
    if (taken) throw new Error(`${dir} already has content; the demo is created only in an empty workspace`);
  }
  for (const f of INBOX) {
    const file = join(ws, "inbox", f.name);
    if (existsSync(file)) throw new Error(`${file} already exists; the demo is created only in an empty workspace`);
  }
  Wiki.init(target, apart);
  // Name the workspace even when it is the target, so AGENT_WIKI_WORKSPACE does not move it.
  const wiki = new Wiki(target, ws);

  for (const r of RAW_FIRST) wiki.rawAdd(r.name, { content: r.content, description: r.description });
  for (const p of PAGES) wiki.write(p.path, pageText(p));

  // A person reviews one page; later an agent rewrites it, so the review is of an earlier text.
  wiki.verify(REVIEWED.path, REVIEWED.by);
  await tick();
  const reviewed = PAGES.find((p) => p.path === REVIEWED.path)!;
  wiki.write(REVIEWED.path, pageText(reviewed, REVIEWED.rewrittenBody));

  // New material arrives after the pages were written.
  await tick();
  const raw = RAW_FIRST.map((r) => r.name);
  for (const r of RAW_LATER) {
    const added = wiki.rawAdd(r.name, { content: r.content, description: r.description });
    for (const doc of Array.isArray(added) ? added : [added]) raw.push(doc.path);
  }
  // In the workspace, where raw-add may copy from by default (security.allowed_source_dirs).
  mkdirSync(join(ws, "inbox"), { recursive: true });
  for (const f of INBOX) writeFileSync(join(ws, "inbox", f.name), f.content);

  await handleTool(wiki, "wiki_admin", { action: "rebuild" });
  return { configRoot: target, workspace: ws, pages: PAGES.map((p) => p.path), raw, inbox: INBOX.map((f) => `inbox/${f.name}`) };
}
