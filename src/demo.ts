/**
 * `agent-wiki init --demo`: a small workspace in which a newcomer sees in a few commands what
 * the tool is for: a source changes under a page, and search stops vouching for the page.
 *
 * The subject is invented: the operations notes of Kestrel, a photo-sharing app that does
 * not exist. It has the kind of knowledge agent-wiki is built for: operational facts that
 * change and have to be traced to where they came from.
 *
 * What is due once it is built, and how it comes about:
 *
 *   rewrite    nightly-backup.md says snapshots are kept for 14 days; the runbook it cites
 *              says 30.
 *   reconcile  upload-size-limit.md and upload-history.md give different years for when
 *              the upload size limit was introduced. Their sources disagree too.
 *   review     backup-format.md was reviewed by a person and has been rewritten since.
 *   ingest     raw/incident-2026-10-14.md was added and no page cites it.
 *
 * And the one the reader brings about: inbox/backup-schedule.md is a newer backup schedule.
 * `agent-wiki raw-add inbox/backup-schedule.md` adds it as raw/backup-schedule_v2.md; from
 * then on snapshot-job.md, which was written from the old schedule, searches as weak and is
 * on the worklist for a rewrite.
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
    name: "ops-runbook.md",
    description: "Platform team runbook for the nightly backup",
    content: `# Runbook: nightly backup

Owner: Platform team. Kestrel is a fictional photo-sharing app.

The backup protects every album and photo that users have uploaded. It runs every night in
two jobs:

1. The snapshot job takes a snapshot of the photo database.
2. The offsite copy job copies the snapshot to storage in a second region.

The offsite copy job starts only when the snapshot job has finished without errors. If the
snapshot job fails, page the Platform on-call and do not start the copy by hand.

Uploads larger than 50 MB are refused.
The upload size limit was introduced in 2021, when video uploads were added.

A snapshot is a compressed archive with a manifest, one file per album, and a checksum file.
The restore tool rejects a snapshot whose checksum file does not match its album files.

Snapshots are kept for 30 days.
`,
  },
  {
    name: "backup-schedule.md",
    description: "Backup schedule, valid from 2026-01-01",
    content: `# Backup schedule (valid from 2026-01-01)

| Job          | Start (UTC)        | Depends on    |
|--------------|--------------------|---------------|
| Snapshot     | 01:00              | -             |
| Offsite copy | after the snapshot | Snapshot      |
`,
  },
  {
    name: "upload-limit-memo-2019.md",
    description: "Memo announcing an upload size limit for free accounts",
    content: `# Memo: an upload size limit for free accounts

From 1 July 2019, free accounts cannot upload files larger than 50 MB.
The upload size limit was introduced in 2019 to keep the nightly snapshot inside its
window.
`,
  },
];

/** Left in inbox/ for the reader to add: a newer version of raw/backup-schedule.md. */
const INBOX: Array<{ name: string; content: string }> = [
  {
    name: "backup-schedule.md",
    content: `# Backup schedule (valid from 2026-11-01)

The snapshot job moves earlier to give the offsite copy more time before morning traffic.

| Job          | Start (UTC)        | Depends on    |
|--------------|--------------------|---------------|
| Snapshot     | 00:30              | -             |
| Offsite copy | after the snapshot | Snapshot      |
`,
  },
];

/** Added after the pages were written: a report nobody has read. */
const RAW_LATER: Array<{ name: string; description: string; content: string }> = [
  {
    name: "incident-2026-10-14.md",
    description: "Incident report: no offsite copy was made on 2026-10-14",
    content: `# Incident 2026-10-14: no offsite copy

The offsite copy job did not run. The snapshot job had finished late because a bulk import
added the same albums twice, and the duplicate albums doubled the snapshot time. Morning
traffic started before the copy could. The second region was one night behind.

Follow-up: the import refuses an album it has already imported.
`,
  },
];

const PAGES: DemoPage[] = [
  {
    path: "nightly-backup.md",
    title: "Nightly Backup",
    type: "overview",
    tags: ["backup"],
    sources: ["raw/ops-runbook.md"],
    body: `The nightly backup protects every album and photo users have uploaded to Kestrel.
It runs as two jobs, [[snapshot-job]] and then [[offsite-copy-job]], and is owned by the
[[platform-team]]. Uploads over the [[upload-size-limit]] are refused.

Snapshots are kept for 14 days.

Kestrel is a fictional app; this workspace is the agent-wiki demo.`,
  },
  {
    path: "snapshot-job.md",
    title: "Snapshot Job",
    type: "concept",
    tags: ["backup", "jobs"],
    sources: ["raw/backup-schedule.md"],
    body: `The snapshot job takes a snapshot of the photo database. It starts at 01:00 UTC
every night. [[offsite-copy-job]] waits for it to finish.`,
  },
  {
    path: "offsite-copy-job.md",
    title: "Offsite Copy Job",
    type: "concept",
    tags: ["backup", "jobs"],
    sources: ["raw/ops-runbook.md"],
    body: `The offsite copy job copies the night's snapshot to storage in a second region.
It starts only when [[snapshot-job]] has finished without errors; nobody starts it by
hand. What a snapshot contains is described in [[backup-format]].`,
  },
  {
    path: "upload-size-limit.md",
    title: "Upload Size Limit",
    type: "concept",
    tags: ["uploads", "limits"],
    sources: ["raw/upload-limit-memo-2019.md"],
    body: `Uploads larger than 50 MB are refused.

The upload size limit was introduced in 2019, at first for free accounts, so that the
nightly snapshot would finish inside its window.`,
  },
  {
    path: "upload-history.md",
    title: "Upload History",
    type: "event",
    tags: ["uploads", "limits"],
    sources: ["raw/ops-runbook.md"],
    body: `How uploads came to work as they do.

- Photos and videos share one upload path, so that a failed upload never leaves half an
  album behind.
- The upload size limit was introduced in 2021, when video uploads were added.`,
  },
  {
    path: "backup-format.md",
    title: "Backup Format",
    type: "concept",
    tags: ["backup", "format"],
    sources: ["raw/ops-runbook.md"],
    body: `A snapshot is a compressed archive: a manifest, one file per album, and a checksum
file that covers all album files.`,
  },
  {
    path: "platform-team.md",
    title: "Platform Team",
    type: "person",
    tags: ["backup", "team"],
    sources: ["raw/ops-runbook.md"],
    body: `The team that owns the nightly backup. When the snapshot job fails, their on-call
is paged; the offsite copy is not started by hand.`,
  },
  {
    path: "glossary.md",
    title: "Backup Glossary",
    type: "note",
    tags: ["backup", "glossary"],
    sources: ["raw/ops-runbook.md"],
    body: `- **Snapshot**: a copy of the photo database at one moment ([[snapshot-job]]).
- **Offsite copy**: the snapshot stored in a second region ([[offsite-copy-job]]).
- **Checksum file**: what a restore checks the album files against ([[backup-format]]).
- **Upload limit**: the largest file a user can upload ([[upload-size-limit]]).`,
  },
];

/** The page a person reviewed, and the text it was rewritten with afterwards. */
const REVIEWED = {
  path: "backup-format.md",
  by: "human:dana",
  rewrittenBody: `A snapshot is a compressed archive: a manifest, one file per album, and a checksum
file that covers all album files. The restore tool rejects the whole snapshot when the
checksum file does not match the album files.`,
};

export const DEMO_QUERIES = {
  /** Hits snapshot-job.md, which inbox/backup-schedule.md makes out of date. */
  changing: "snapshot job",
  /** Hits nightly-backup.md, which says otherwise than the runbook it cites. */
  wrong: "how long are snapshots kept",
  /** Hits two pages that disagree. */
  disputed: "upload size limit",
  /** Hits nothing. */
  missing: "dark mode",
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
