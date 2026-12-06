/**
 * Importing an Open Knowledge Format (OKF) v0.3 bundle into a wiki.
 *
 * OKF is the upstream specification
 * (https://github.com/open-knowledge-format/open-knowledge-format, SPEC.md); section
 * numbers (§) refer to it. The error codes follow the upstream validator
 * (skills/okf-generate/scripts/validate.py) where the two check the same rule, so a
 * finding here can be looked up there.
 *
 * Two steps, both exported:
 *   - checkOkfBundle: walk a directory and decide conformance (§11.1). Reads only.
 *   - importOkfBundle: check, then copy the bundle's files into wiki/ byte for byte.
 *
 * Nothing is converted. The reader in okf-compat.ts understands OKF shapes in place.
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import AdmZip from "adm-zip";
import matter from "gray-matter";
import yaml from "js-yaml";
import { okfLifecycle, parseOkfTimestamp, resolveBundlePath } from "./okf-compat.js";
import { safePath, type Wiki } from "./wiki.js";

/** The OKF version this importer was written against. */
export const OKF_SPEC_VERSION = "0.3";

/** Refuse archives that expand beyond these bounds. */
const MAX_ARCHIVE_ENTRIES = 50_000;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

export interface OkfFinding {
  /** `error` breaks conformance (§11.1) and stops an import; the rest never do. */
  level: "error" | "warning" | "info";
  /** Upstream validator code (E002, W120, …) or an agent-wiki one (AW…). */
  code: string;
  /** Path relative to the bundle root, forward slashes. */
  path: string;
  /** 1-based line, where one applies. */
  line?: number;
  message: string;
}

export interface OkfBundleCheck {
  /** Absolute path of the bundle root that was checked. */
  root: string;
  /** Bundle metadata from the root index.md (§8.1), as far as present. */
  okfVersion?: string;
  title?: string;
  description?: string;
  license?: string;
  /** True when no finding is an error. */
  conformant: boolean;
  /** Markdown files with a non-empty `type` (§3.2). */
  concepts: string[];
  /** Other Markdown files: no frontmatter, or no `type`. */
  otherMarkdown: string[];
  /** index.md and log.md files, at any level (§3.1). */
  reserved: string[];
  /** Files that do not end in .md. */
  assets: string[];
  /** Entries that are not part of the bundle: dot-paths and symbolic links. */
  skipped: Array<{ path: string; reason: string }>;
  findings: OkfFinding[];
}

type FrontmatterState =
  | { state: "absent" }
  | { state: "ok"; data: Record<string, unknown> }
  | { state: "duplicate"; key: string; line: number }
  | { state: "invalid"; reason: string };

/**
 * Split off and parse a frontmatter block the way §4 defines it: the file starts with a
 * line that is exactly `---`, and the block ends at the next such line.
 */
export function readFrontmatter(text: string): FrontmatterState {
  const lines = text.replace(/^﻿/, "").split("\n");
  if (lines.length === 0 || lines[0]!.replace(/\r$/, "") !== "---") return { state: "absent" };
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.replace(/\r$/, "") !== "---") continue;
    const block = lines.slice(1, i).join("\n");
    let data: unknown;
    try {
      data = yaml.load(block);
    } catch (e) {
      const err = e as { reason?: string; message?: string; mark?: { line?: number } };
      const reason = err.reason ?? err.message ?? "invalid YAML";
      if (/duplicated mapping key/i.test(reason)) {
        const line = (err.mark?.line ?? 0) + 2; // mark is 0-based inside the block
        const key = (block.split("\n")[err.mark?.line ?? 0] ?? "").split(":")[0]!.trim();
        return { state: "duplicate", key, line };
      }
      return { state: "invalid", reason: `invalid YAML (${reason})` };
    }
    if (data === null || data === undefined) return { state: "ok", data: {} };
    if (typeof data !== "object" || Array.isArray(data)) {
      return { state: "invalid", reason: "frontmatter is not a YAML mapping" };
    }
    return { state: "ok", data: data as Record<string, unknown> };
  }
  return { state: "invalid", reason: "the closing --- line is missing" };
}

/** Root pages agent-wiki writes itself on a rebuild (index.md and log.md are handled as reserved files). */
const GENERATED_ROOT_PAGES = new Set(["timeline.md", "evidence-report.md"]);

function isBlank(v: unknown): boolean {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

function listOf(v: unknown): unknown[] {
  if (isBlank(v)) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * Where the bundle root is inside `dir`. An archive often wraps the bundle in one folder,
 * so a chain of single subdirectories is followed, but only a root index.md at its end
 * proves it was a wrapper. Without that proof the folder is part of the bundle's own
 * paths (a bundle may hold nothing but `tables/orders.md`) and `dir` stays the root.
 */
function findBundleRoot(dir: string): string {
  let current = dir;
  for (let depth = 0; depth < 4; depth++) {
    if (existsSync(join(current, "index.md"))) return current;
    const entries = readdirSync(current, { withFileTypes: true }).filter((e) => !e.name.startsWith("."));
    if (entries.length !== 1 || !entries[0]!.isDirectory()) return dir;
    current = join(current, entries[0]!.name);
  }
  return existsSync(join(current, "index.md")) ? current : dir;
}

/**
 * Check a directory as an OKF bundle. Decides conformance by §11.1 (frontmatter parses as
 * a YAML mapping; index.md and log.md follow §8 and §9) and reports, as warnings, the
 * values an OKF consumer would ignore or read differently from what the author meant.
 */
export function checkOkfBundle(dir: string, now: number = Date.now()): OkfBundleCheck {
  const root = findBundleRoot(resolve(dir));
  const check: OkfBundleCheck = {
    root,
    conformant: true,
    concepts: [],
    otherMarkdown: [],
    reserved: [],
    assets: [],
    skipped: [],
    findings: [],
  };
  const add = (level: OkfFinding["level"], code: string, path: string, message: string, line?: number) => {
    check.findings.push({ level, code, path, message, ...(line !== undefined ? { line } : {}) });
  };

  const files: string[] = [];
  const walk = (abs: string, rel: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.name.startsWith(".")) {
        check.skipped.push({ path: childRel, reason: "dot-path: not part of the bundle (§3.2)" });
        continue;
      }
      const childAbs = join(abs, entry.name);
      // lstat, so a link is seen as a link: nothing is followed out of the bundle root.
      const stat = lstatSync(childAbs);
      if (stat.isSymbolicLink()) {
        check.skipped.push({ path: childRel, reason: "symbolic link: not followed (§3.2)" });
      } else if (stat.isDirectory()) {
        walk(childAbs, childRel);
      } else if (stat.isFile()) {
        files.push(childRel);
      }
    }
  };
  walk(root, "");

  // Two paths that differ only by case are one file on macOS and Windows.
  const byLower = new Map<string, string>();
  for (const f of files) {
    const other = byLower.get(f.toLowerCase());
    if (other) add("warning", "AW01", f, `differs only by case from ${other}; on a case-insensitive file system one overwrites the other (§6)`);
    else byLower.set(f.toLowerCase(), f);
  }

  if (!files.includes("index.md")) {
    add("warning", "W125", "", `add a bundle-root index.md with okf_version: "${OKF_SPEC_VERSION}" (§8.1)`);
  }

  for (const rel of files) {
    if (!rel.toLowerCase().endsWith(".md")) {
      check.assets.push(rel);
      continue;
    }
    const name = rel.split("/").pop()!;
    const text = readFileSync(join(root, rel), "utf-8");
    const fm = readFrontmatter(text);

    if (name === "index.md") {
      check.reserved.push(rel);
      if (rel !== "index.md") {
        if (fm.state !== "absent") add("error", "E004", rel, "an index.md below the bundle root has no frontmatter (§8)", 1);
        continue;
      }
      if (fm.state === "duplicate") add("error", "E007", rel, `frontmatter repeats the key '${fm.key}'; keys must be unique (§4)`, fm.line);
      else if (fm.state === "invalid") add("error", "E002", rel, `frontmatter does not parse as a YAML mapping: ${fm.reason} (§4)`, 1);
      else if (fm.state === "absent" || isBlank(fm.data.okf_version)) {
        add("warning", "W125", rel, `add okf_version: "${OKF_SPEC_VERSION}" to the root index.md (§8.1)`, 1);
      }
      if (fm.state === "ok") {
        const meta = fm.data;
        if (!isBlank(meta.okf_version)) {
          check.okfVersion = String(meta.okf_version);
          if (typeof meta.okf_version !== "string") {
            add("warning", "W117", rel, `quote okf_version as a string, for example "${OKF_SPEC_VERSION}" (§8.1)`, 1);
          }
          if (check.okfVersion !== OKF_SPEC_VERSION) {
            add("info", "AW02", rel, `bundle declares okf_version ${check.okfVersion}; read on a best-effort basis as ${OKF_SPEC_VERSION} (§12)`, 1);
          }
        }
        if (typeof meta.title === "string") check.title = meta.title;
        if (typeof meta.description === "string") check.description = meta.description;
        if (typeof meta.license === "string") check.license = meta.license;
      }
      continue;
    }

    if (name === "log.md") {
      check.reserved.push(rel);
      if (fm.state !== "absent") add("error", "E006", rel, "log.md has no frontmatter (§9)", 1);
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!.replace(/\r$/, "");
        if (!line.startsWith("## ")) continue;
        const heading = line.slice(3).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(heading)) {
          add("error", "E005", rel, `a log.md date heading must be YYYY-MM-DD (§9); found '${heading}'`, i + 1);
        }
      }
      continue;
    }

    if (fm.state === "duplicate") {
      add("error", "E007", rel, `frontmatter repeats the key '${fm.key}'; keys must be unique (§4)`, fm.line);
      check.otherMarkdown.push(rel);
      continue;
    }
    if (fm.state === "invalid") {
      add("error", "E002", rel, `frontmatter does not parse as a YAML mapping: ${fm.reason} (§4)`, 1);
      check.otherMarkdown.push(rel);
      continue;
    }
    if (fm.state === "absent") {
      check.otherMarkdown.push(rel);
      add("warning", "W120", rel, "not a concept: the file has no frontmatter (§3.2)", 1);
      continue;
    }
    const meta = fm.data;
    if (isBlank(meta.type)) {
      check.otherMarkdown.push(rel);
      add("warning", "W120", rel, "not a concept: the frontmatter has no non-empty type (§3.2)", 1);
      continue;
    }
    check.concepts.push(rel);

    // Values a consumer ignores or reads as "not current"; none of them breaks conformance.
    listOf(meta.sources).forEach((entry, i) => {
      if (entry && typeof entry === "object" && isBlank((entry as Record<string, unknown>).resource)) {
        add("warning", "W106", rel, `sources[${i}] needs a resource; consumers ignore it (§5.1)`, 1);
      }
    });
    listOf(meta.verified).forEach((entry, i) => {
      const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      if (isBlank(e.by) || parseOkfTimestamp(e.at) === null) {
        add("warning", "W104", rel, `verified[${i}] needs by and at; consumers ignore it (§5.2)`, 1);
      }
    });
    const lc = okfLifecycle(meta, rel, now);
    if (lc.status !== undefined && !["draft", "stable", "deprecated"].includes(lc.status)) {
      add("warning", "W105", rel, `status is draft, stable, or deprecated; consumers treat '${lc.status}' as not current (§5.4)`, 1);
    }
    if (lc.staleness === "malformed") {
      add("warning", "W101", rel, `stale_after does not parse, so consumers never treat the concept as fresh (§5.5); found '${lc.staleAfter}'`, 1);
    } else if (lc.staleness === "stale") {
      add("info", "I201", rel, `the concept is stale: stale_after ${lc.staleAfter} has passed (§5.5)`, 1);
    }
    if (typeof meta.superseded_by === "string") {
      if (lc.status !== "deprecated") {
        add("warning", "W123", rel, "superseded_by has a meaning only with status: deprecated (§5.4)", 1);
      } else {
        const target = resolveBundlePath(meta.superseded_by, rel);
        if (target === null) add("warning", "W116", rel, `superseded_by '${meta.superseded_by}' points outside the bundle; it is not followed (§6)`, 1);
        else if (!files.includes(target)) add("warning", "W116", rel, `superseded_by '${meta.superseded_by}' does not resolve to a file in the bundle (§6.2)`, 1);
      }
    }
  }

  check.conformant = !check.findings.some((f) => f.level === "error");
  return check;
}

/**
 * Unpack a zip archive into a fresh temporary directory. Entries that would land outside
 * it, and symbolic links, are refused rather than written.
 */
function extractZip(archive: string): string {
  const zip = new AdmZip(archive);
  const entries = zip.getEntries();
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`archive has ${entries.length} entries; the limit is ${MAX_ARCHIVE_ENTRIES}`);
  }
  let total = 0;
  for (const e of entries) total += e.header.size;
  if (total > MAX_ARCHIVE_BYTES) {
    throw new Error(`archive expands to ${total} bytes; the limit is ${MAX_ARCHIVE_BYTES}`);
  }
  const out = mkdtempSync(join(tmpdir(), "agent-wiki-okf-"));
  try {
    for (const e of entries) {
      const name = e.entryName.replace(/\\/g, "/");
      if (name.startsWith("/") || /^[a-zA-Z]:/.test(name) || name.split("/").includes("..")) {
        throw new Error(`archive entry leaves the archive root: ${e.entryName}`);
      }
      // Unix mode lives in the high 16 bits of the external attributes; 0o120000 is a symlink.
      if ((((e.header.attr ?? 0) >>> 16) & 0o170000) === 0o120000) continue;
      const target = resolve(out, name);
      if (target !== out && !target.startsWith(out + sep)) {
        throw new Error(`archive entry leaves the archive root: ${e.entryName}`);
      }
      if (e.isDirectory) {
        mkdirSync(target, { recursive: true });
      } else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, e.getData());
      }
    }
  } catch (err) {
    rmSync(out, { recursive: true, force: true });
    throw err;
  }
  return out;
}

export interface OkfImportOptions {
  /** Replace files that already exist in wiki/. Default: refuse the import instead. */
  overwrite?: boolean;
  /** Check and report, copy nothing. */
  dryRun?: boolean;
  /**
   * Wiki paths that code-analysis plugins write or delete on a rebuild. A bundle file at
   * one of them would be replaced or removed right after the import, so it is skipped.
   */
  generatedPaths?: Iterable<string>;
  /** For tests: the instant staleness is judged against. */
  now?: number;
}

export interface OkfImportReport {
  /** True when the bundle was imported, or, in a dry run, could be. */
  ok: boolean;
  dryRun: boolean;
  source: string;
  bundle: {
    okf_version?: string;
    title?: string;
    description?: string;
    license?: string;
    conformant: boolean;
    concepts: number;
    other_markdown: number;
    assets: number;
  };
  /** Paths written under wiki/ (or that would be). */
  imported: string[];
  /** Bundle entries not copied, with the reason. */
  skipped: Array<{ path: string; reason: string }>;
  /** Files already present in wiki/ that the import would replace. */
  conflicts: string[];
  /** Why the import was refused; absent when ok. */
  refused?: string;
  findings: OkfFinding[];
}

/**
 * Import an OKF bundle from a directory or a .zip archive into `wiki/`.
 *
 * The bundle root becomes the wiki root, so paths with a leading slash keep their meaning.
 * A bundle that is not conformant (§11.1) is refused and nothing is written. So is one
 * whose files already exist in the wiki, unless `overwrite` is set.
 *
 * Not copied: the root log.md (agent-wiki keeps its own operation log there) and every
 * index.md below the root (agent-wiki regenerates directory indexes). The root index.md is
 * not copied as a file either; its bundle metadata is merged into the wiki's index.md,
 * where a rebuild keeps it.
 *
 * The caller rebuilds the index afterwards.
 */
export function importOkfBundle(wiki: Wiki, source: string, opts: OkfImportOptions = {}): OkfImportReport {
  const dryRun = opts.dryRun === true;
  const abs = resolve(source);
  if (!existsSync(abs)) throw new Error(`import: no such file or directory: ${source}`);

  let dir = abs;
  let cleanup: string | null = null;
  if (lstatSync(abs).isFile()) {
    if (!abs.toLowerCase().endsWith(".zip")) {
      throw new Error("import: an archive must be a .zip file; unpack a tarball first and import the directory");
    }
    dir = extractZip(abs);
    cleanup = dir;
  }

  try {
    const check = checkOkfBundle(dir, opts.now);
    const report: OkfImportReport = {
      ok: false,
      dryRun,
      source: abs,
      bundle: {
        ...(check.okfVersion !== undefined ? { okf_version: check.okfVersion } : {}),
        ...(check.title !== undefined ? { title: check.title } : {}),
        ...(check.description !== undefined ? { description: check.description } : {}),
        ...(check.license !== undefined ? { license: check.license } : {}),
        conformant: check.conformant,
        concepts: check.concepts.length,
        other_markdown: check.otherMarkdown.length,
        assets: check.assets.length,
      },
      imported: [],
      skipped: [...check.skipped],
      conflicts: [],
      findings: check.findings,
    };

    if (!check.conformant) {
      const errors = check.findings.filter((f) => f.level === "error").length;
      report.refused = `the bundle is not conformant with OKF v${OKF_SPEC_VERSION} (§11.1): ${errors} error(s), see findings`;
      return report;
    }

    const toCopy: string[] = [];
    const pluginPaths = new Set([...(opts.generatedPaths ?? [])].map((p) => p.toLowerCase()));
    for (const rel of [...check.concepts, ...check.otherMarkdown, ...check.assets]) {
      // agent-wiki regenerates these pages on every rebuild; a copy would be lost at once
      if (GENERATED_ROOT_PAGES.has(rel.toLowerCase())) {
        report.skipped.push({ path: rel, reason: `agent-wiki generates its own ${rel.toLowerCase()} at the wiki root` });
        report.findings.push({
          level: "warning", code: "AW03", path: rel,
          message: `not imported: agent-wiki generates ${rel.toLowerCase()} at the wiki root; rename the file in the bundle to keep it`,
        });
      } else if (pluginPaths.has(rel.toLowerCase())) {
        report.skipped.push({ path: rel, reason: "a code-analysis plugin generates or removes this page on every rebuild" });
        report.findings.push({
          level: "warning", code: "AW03", path: rel,
          message: "not imported: a code-analysis plugin generates or removes this page on every rebuild; rename the file in the bundle to keep it",
        });
      } else {
        toCopy.push(rel);
      }
    }
    for (const rel of check.reserved) {
      if (rel === "index.md") {
        report.skipped.push({ path: rel, reason: "bundle metadata merged into the wiki's index.md; the listing is regenerated" });
      } else if (rel === "log.md") {
        report.skipped.push({ path: rel, reason: "agent-wiki keeps its own operation log at log.md" });
      } else if (rel.endsWith("/index.md")) {
        report.skipped.push({ path: rel, reason: "directory indexes are regenerated by agent-wiki" });
      } else {
        toCopy.push(rel); // a log.md below the root is an ordinary page here
      }
    }
    toCopy.sort();

    const wikiDir = wiki.config.wikiDir;
    // A file where the bundle needs a directory (or the reverse) cannot be settled by
    // overwrite; find these before anything is written so an import is all or nothing.
    const blocked: string[] = [];
    for (const rel of toCopy) {
      const target = safePath(wikiDir, rel);
      const parts = rel.split("/");
      let blocker: string | null = null;
      for (let i = 1; i < parts.length && !blocker; i++) {
        const ancestor = parts.slice(0, i).join("/");
        const st = lstatSync(join(wikiDir, ancestor), { throwIfNoEntry: false });
        if (st && !st.isDirectory()) blocker = `${rel} (wiki/${ancestor} is a file, the bundle needs a directory)`;
      }
      if (blocker) {
        blocked.push(blocker);
        continue;
      }
      const own = lstatSync(target, { throwIfNoEntry: false });
      if (own && !own.isFile()) blocked.push(`${rel} (wiki/${rel} is not a regular file)`);
      else if (own) report.conflicts.push(rel);
    }
    if (blocked.length > 0) {
      report.refused = `${blocked.length} path(s) cannot be created in wiki/: ${blocked.slice(0, 5).join("; ")}${blocked.length > 5 ? "; …" : ""}`;
      return report;
    }
    // One wiki holds one bundle root: another bundle's metadata would replace the first's.
    // Importing the same bundle again is a question of file conflicts, handled below.
    const indexPath = join(wikiDir, "index.md");
    const existingIndex = existsSync(indexPath) ? matter(readFileSync(indexPath, "utf-8")) : { data: {} as Record<string, unknown>, content: "" };
    const otherBundle =
      existingIndex.data.okf_version !== undefined &&
      check.reserved.includes("index.md") &&
      String(existingIndex.data.title ?? "") !== String(check.title ?? "");
    if (otherBundle && !opts.overwrite) {
      report.refused =
        `wiki/index.md already carries the metadata of an OKF bundle ("${String(existingIndex.data.title ?? "untitled")}"); ` +
        `pass overwrite to replace it`;
      return report;
    }
    if (report.conflicts.length > 0 && !opts.overwrite) {
      report.refused = `${report.conflicts.length} file(s) already exist in wiki/; pass overwrite to replace them`;
      return report;
    }

    report.imported = toCopy;
    report.ok = true;
    if (dryRun) return report;

    for (const rel of toCopy) {
      const target = safePath(wikiDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(check.root, rel), target);
    }

    // Bundle metadata (§8.1) goes onto the wiki's root index.md. A rebuild keeps every key
    // there that is not its own, and takes the title when okf_version is present.
    if (check.reserved.includes("index.md")) {
      const fm = readFrontmatter(readFileSync(join(check.root, "index.md"), "utf-8"));
      if (fm.state === "ok" && Object.keys(fm.data).length > 0) {
        const merged = { ...existingIndex.data, ...fm.data };
        writeFileSync(indexPath, matter.stringify(existingIndex.content, merged));
      }
    }
    return report;
  } finally {
    if (cleanup) rmSync(cleanup, { recursive: true, force: true });
  }
}
