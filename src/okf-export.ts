/**
 * Export a workspace as an Open Knowledge Format v0.3 bundle (phase 3 of
 * docs/okf-compat-plan.md).
 *
 * Native storage is not changed. The exporter reads `wiki/` and `raw/` and writes a new
 * directory in which
 *   - `[[wikilinks]]` are Markdown links (§6.1),
 *   - `sources` entries are mappings with a `resource` (§5.1), and cited raw files travel
 *     with the bundle under `references/raw/`,
 *   - agent-wiki's own frontmatter keys are OKF keys or `x-agent-wiki-*` extension keys,
 *   - `index.md` and `log.md` have the §8 and §9 forms.
 *
 * A page that needs none of this is copied byte for byte, so exporting an imported bundle
 * gives the bundle back.
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import yaml from "js-yaml";
import { AGENT_WIKI_EXTENSION_KEYS, parseOkfTimestamp, replaceWikilinks, resolveBundlePath } from "./okf-compat.js";
import { OKF_SPEC_VERSION, checkOkfBundle, readFrontmatter, type OkfFinding } from "./okf-import.js";
import { OKF_MANIFEST_FILENAME } from "./okf.js";
import { rawPathOfSource, safePath, type Wiki } from "./wiki.js";
import { VERSION } from "./version.js";

/** Where cited raw files go inside the bundle. */
export const OKF_RAW_DIR = "references/raw";

/** Root pages that are derived from the others and would be read as concepts. */
const DERIVED_ROOT_PAGES = new Set(["timeline.md", "evidence-report.md"]);

const EXTENSION_KEYS = AGENT_WIKI_EXTENSION_KEYS;

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export interface OkfExportOptions {
  /** Replace an earlier export in the output directory. Default: refuse a non-empty directory. */
  overwrite?: boolean;
  /** Value of `generated.by`. Default: `agent-wiki/<version>`. */
  generatedBy?: string;
}

export interface OkfExportReport {
  ok: boolean;
  out: string;
  bundle: {
    okf_version: string;
    title: string;
    description?: string;
    license?: string;
    conformant: boolean;
    concepts: number;
    other_markdown: number;
    assets: number;
    raw_files: number;
  };
  /** Files written, relative to the output directory. */
  written: string[];
  /** Workspace files that are not in the bundle, and why. */
  skipped: Array<{ path: string; reason: string }>;
  /** Wikilinks rewritten as Markdown links. */
  links_converted: number;
  /** Wikilinks with no page to point at; written as plain text. */
  links_unresolved: Array<{ page: string; link: string }>;
  refused?: string;
  findings: OkfFinding[];
}

interface PageFile {
  rel: string;
  text: string;
  /** Parsed frontmatter, or null when the file has none or it does not parse. */
  data: Record<string, unknown> | null;
  /** Everything after the closing `---` line (the whole text without frontmatter). */
  body: string;
}

function isBlank(v: unknown): boolean {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

function listOf(v: unknown): unknown[] {
  if (isBlank(v)) return [];
  return Array.isArray(v) ? v : [v];
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/** Split a page into frontmatter and body without touching either. */
function readPage(rel: string, text: string): PageFile {
  const fm = readFrontmatter(text);
  if (fm.state !== "ok") return { rel, text, data: null, body: text };
  const lines = text.split("\n");
  let end = 1;
  while (lines[end]!.replace(/\r$/, "") !== "---") end++;
  return { rel, text, data: fm.data, body: lines.slice(end + 1).join("\n") };
}

function walk(dir: string, rel = ""): { files: string[]; skipped: Array<{ path: string; reason: string }> } {
  const files: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const childRel = rel === "" ? name : `${rel}/${name}`;
    if (name.startsWith(".")) {
      skipped.push({ path: childRel, reason: "dot-paths are not part of a bundle (§3.2)" });
      continue;
    }
    const st = lstatSync(join(dir, childRel));
    if (st.isSymbolicLink()) {
      skipped.push({ path: childRel, reason: "symbolic links are not exported" });
    } else if (st.isDirectory()) {
      const sub = walk(dir, childRel);
      files.push(...sub.files);
      skipped.push(...sub.skipped);
    } else if (st.isFile()) {
      files.push(childRel);
    }
  }
  return { files, skipped };
}

/** The real path of `p`: links resolved for the part that exists, the rest appended. */
function canonical(p: string): string {
  let existing = resolve(p);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(existing.slice(parent.length).replace(/^[\\/]+/, ""));
    existing = parent;
  }
  try {
    existing = realpathSync(existing);
  } catch { /* keep the lexical path */ }
  return rest.length > 0 ? join(existing, ...rest) : existing;
}

/** A path from the bundle root as a `resource` or path value: leading slash, segments encoded (§6.2). */
function bundlePath(rel: string): string {
  return `/${linkDestination(rel)}`;
}

/** A path as a Markdown link destination: no characters that end or confuse the link. */
function linkDestination(path: string): string {
  return path
    .split("/")
    .map((seg) => seg.replace(/[%\s()<>#?"\\]/g, (c) => encodeURIComponent(c).replace(/[()]/g, (p) => `%${p.charCodeAt(0).toString(16)}`)))
    .join("/");
}

function linkText(text: string): string {
  return text.replace(/([\[\]\\])/g, "\\$1").replace(/\s+/g, " ").trim();
}

function toTimestamp(value: unknown): string | null {
  const ms = parseOkfTimestamp(value);
  return ms === null ? null : new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

/**
 * The bundle path of a raw file. Markdown evidence is renamed so it is not read as a
 * concept: `report.md` becomes `report.md.txt`. A destination must be free: no file of
 * the wiki is exported to it (a workspace that holds an imported bundle has its own
 * `references/raw/`), and no other raw file would be copied to it. Otherwise the next
 * name is taken (`report.md.raw.txt`, `proof.raw.pdf`, then `.raw2`, …). Decided from
 * what is on disk, not from the order in which pages cite the files.
 */
function rawBundlePath(rawDir: string, wikiFiles: Set<string>, rawRel: string): string {
  const clean = posix.normalize(rawRel.replace(/\\/g, "/")).replace(/^\/+/, "");
  const markdown = /\.md$/i.test(clean);
  const ext = markdown ? "" : posix.extname(clean);
  const stem = clean.slice(0, clean.length - ext.length);
  for (let i = 0; ; i++) {
    const mark = i === 0 ? "" : i === 1 ? ".raw" : `.raw${i}`;
    const name = markdown ? `${clean}${mark}.txt` : `${stem}${mark}${ext}`;
    // Another raw file that is exported under its own name already owns that name.
    const ownedByOtherRaw = name !== clean && !/\.md$/i.test(name) && existsSync(join(rawDir, name));
    if (!ownedByOtherRaw && !wikiFiles.has(`${OKF_RAW_DIR}/${name}`)) return `${OKF_RAW_DIR}/${name}`;
  }
}

function dumpFrontmatter(data: Record<string, unknown>): string {
  return yaml.dump(data, { lineWidth: -1, noRefs: true, sortKeys: false, quotingType: '"' });
}

function sameValue(a: unknown, b: unknown): boolean {
  return yaml.dump(a ?? null, { noRefs: true }) === yaml.dump(b ?? null, { noRefs: true });
}

/**
 * Export the workspace of `wiki` to `outDir` as an OKF v0.3 bundle. Nothing in the
 * workspace is changed, apart from the contradiction and source-drift indexes, which are
 * refreshed first so the bundle carries the current state.
 */
export function exportOkfBundle(wiki: Wiki, outDir: string, opts: OkfExportOptions = {}): OkfExportReport {
  // Real paths, so that a symbolic link on the way cannot hide that the output directory
  // is the workspace (clearing an earlier export would then delete the wiki itself).
  const out = canonical(outDir);
  const wikiDir = canonical(wiki.config.wikiDir);
  const rawDir = canonical(wiki.config.rawDir);
  const generatedBy = opts.generatedBy ?? `agent-wiki/${VERSION}`;

  const report: OkfExportReport = {
    ok: false,
    out,
    bundle: { okf_version: OKF_SPEC_VERSION, title: "", conformant: false, concepts: 0, other_markdown: 0, assets: 0, raw_files: 0 },
    written: [],
    skipped: [],
    links_converted: 0,
    links_unresolved: [],
    findings: [],
  };

  // ── Where the bundle may go ─────────────────────────────────────
  for (const inside of [wikiDir, rawDir]) {
    if (out === inside || out.startsWith(inside + sep)) {
      report.refused = "the output directory is inside the workspace's wiki/ or raw/ directory";
      return report;
    }
  }
  if (wikiDir.startsWith(out + sep) || rawDir.startsWith(out + sep)) {
    report.refused = "the output directory contains the workspace";
    return report;
  }
  if (existsSync(out)) {
    if (!lstatSync(out).isDirectory()) {
      report.refused = "the output path exists and is not a directory";
      return report;
    }
    const existing = readdirSync(out);
    if (existing.length > 0) {
      if (!opts.overwrite) {
        report.refused = "the output directory is not empty; pass overwrite to replace an earlier export";
        return report;
      }
      // Only a directory that is recognisably a bundle is cleared.
      const rootIndex = join(out, "index.md");
      const fm = existsSync(rootIndex) ? readFrontmatter(readFileSync(rootIndex, "utf-8")) : { state: "absent" as const };
      if (fm.state !== "ok" || fm.data.okf_version === undefined) {
        report.refused = "the output directory is not empty and is not an OKF bundle (no root index.md with okf_version); it is not cleared";
        return report;
      }
      for (const name of existing) rmSync(join(out, name), { recursive: true, force: true });
    }
  }

  // ── What is in the workspace ────────────────────────────────────
  const tree = walk(wikiDir);
  report.skipped.push(...tree.skipped);
  const pages: PageFile[] = [];
  const assets: string[] = [];
  let nativeLog: string | null = null;
  let rootIndexData: Record<string, unknown> = {};
  for (const rel of tree.files) {
    if (!rel.toLowerCase().endsWith(".md")) {
      assets.push(rel);
      continue;
    }
    const lower = rel.toLowerCase();
    const name = lower.slice(lower.lastIndexOf("/") + 1);
    if (lower === "index.md") {
      rootIndexData = readPage(rel, readFileSync(join(wikiDir, rel), "utf-8")).data ?? {};
      continue; // regenerated below
    }
    if (lower === "log.md") {
      nativeLog = readFileSync(join(wikiDir, rel), "utf-8");
      continue; // converted below
    }
    if (DERIVED_ROOT_PAGES.has(lower)) {
      report.skipped.push({ path: rel, reason: "derived from the other pages; would be read as a concept" });
      continue;
    }
    if (name === "index.md") continue; // directory indexes are regenerated
    const page = readPage(rel, readFileSync(join(wikiDir, rel), "utf-8"));
    if (name === "log.md" && readFrontmatter(page.text).state !== "absent") {
      report.skipped.push({ path: rel, reason: "a log.md has no frontmatter in OKF (§9); rename the page to export it" });
      continue;
    }
    pages.push(page);
  }

  // ── Bundle metadata (§8.1) ──────────────────────────────────────
  let manifest: Record<string, unknown> = {};
  try {
    const loaded = yaml.load(readFileSync(join(wiki.config.workspace, OKF_MANIFEST_FILENAME), "utf-8"));
    if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) manifest = loaded as Record<string, unknown>;
  } catch { /* no manifest, or one that does not parse: export without it */ }
  // A wiki that holds an imported bundle keeps that bundle's metadata on its root index.
  const carried = rootIndexData.okf_version !== undefined ? rootIndexData : {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
  const title = str(carried.title) ?? str(manifest.name) ?? "Knowledge Base";
  const description = str(carried.description) ?? str(manifest.description);
  const license = str(carried.license) ?? str(manifest.license);
  const rootMeta: Record<string, unknown> = { okf_version: OKF_SPEC_VERSION, title };
  if (description) rootMeta.description = description;
  if (license) rootMeta.license = license;
  for (const [k, v] of Object.entries(carried)) if (k.startsWith("x-")) rootMeta[k] = v;
  report.bundle.title = title;
  if (description) report.bundle.description = description;
  if (license) report.bundle.license = license;
  const policy = manifest.wiki_policy as Record<string, unknown> | undefined;
  const staleAfterDays = typeof policy?.stale_after_days === "number" && policy.stale_after_days > 0 ? policy.stale_after_days : null;

  // ── State that lives outside the pages ──────────────────────────
  let disputes: Record<string, Array<{ page: string }>> = {};
  let drift: Record<string, Array<{ source: string; reason: string; newerVersion?: string }>> = {};
  try { disputes = wiki.refreshContradictionIndex().pages; } catch { disputes = wiki.contradictionIndex()?.pages ?? {}; }
  try { drift = wiki.refreshSourceDriftIndex().pages; } catch { drift = wiki.sourceDriftIndex()?.pages ?? {}; }

  // ── Link resolution, as wiki_graph does it: exact path, then a unique basename ──
  const pagePaths = new Set(pages.map((p) => p.rel));
  const wikiFiles = new Set(tree.files);
  const linkable = new Set<string>([...pagePaths, "index.md", "log.md"]);
  // Every directory with a page gets an index.md below; a link to one of those resolves.
  for (const rel of pagePaths) {
    if (rel.toLowerCase().endsWith("/log.md")) continue;
    for (let d = posix.dirname(rel); d !== "." && d !== ""; d = posix.dirname(d)) linkable.add(`${d}/index.md`);
  }
  const byBasename = new Map<string, string[]>();
  for (const rel of pagePaths) {
    const base = rel.slice(rel.lastIndexOf("/") + 1, -3);
    byBasename.set(base, [...(byBasename.get(base) ?? []), rel]);
  }
  const titles = new Map<string, string>();
  for (const p of pages) {
    const t = str(p.data?.title);
    titles.set(p.rel, t ?? p.rel.slice(p.rel.lastIndexOf("/") + 1, -3));
  }
  const resolveWikilink = (target: string): string | null => {
    const slug = target.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\.md$/i, "");
    if (linkable.has(`${slug}.md`)) return `${slug}.md`;
    const candidates = byBasename.get(slug);
    return candidates && candidates.length === 1 ? candidates[0]! : null;
  };
  /** `count`: false for text that is not a page body (a dispute excerpt), which the
   *  report's link counts leave out. */
  const convertLinks = (body: string, fromRel: string, count = true): string =>
    replaceWikilinks(body, (rawTarget, alias) => {
      const hash = rawTarget.indexOf("#");
      const target = hash === -1 ? rawTarget : rawTarget.slice(0, hash);
      // The fragment is part of the destination: a space in it would end the link.
      const anchor = hash === -1 ? "" : `#${linkDestination(rawTarget.slice(hash + 1).trim())}`;
      const dest = resolveWikilink(target);
      if (dest === null) {
        if (count) report.links_unresolved.push({ page: fromRel, link: rawTarget });
        return alias ?? rawTarget; // a link to nothing would be a broken link in the bundle
      }
      if (count) report.links_converted++;
      const rel = posix.relative(posix.dirname(fromRel), dest) || posix.basename(dest);
      return `[${linkText(alias ?? titles.get(dest) ?? target)}](${linkDestination(rel)}${anchor})`;
    });

  // ── Raw files the bundle needs ──────────────────────────────────
  const rawNeeded = new Map<string, string>(); // raw-relative path → bundle path
  const needRaw = (rawRel: string): string => {
    const clean = posix.normalize(rawRel.replace(/\\/g, "/")).replace(/^\/+/, "");
    const dest = rawBundlePath(rawDir, wikiFiles, clean);
    rawNeeded.set(clean, dest);
    return bundlePath(dest);
  };
  /** A cited location as an OKF `resource`: a URL, or a path from the bundle root. */
  /**
   * A native string citation as an OKF `resource`: a URL as it is, a raw file as its path
   * in the bundle, a wiki page as a path from the bundle root. Raw files are found the way
   * wiki_write finds them when it seals a page: `raw/report.pdf`, `./raw/report.pdf` and
   * the bare `report.pdf` all name raw/report.pdf.
   */
  const toResource = (entry: string): string => {
    const s = entry.trim();
    if (HAS_SCHEME.test(s) || s.startsWith("//") || s.startsWith("/")) return s;
    const norm = s.replace(/\\/g, "/").replace(/^\.\//, "");
    const rawRel = rawPathOfSource(s);
    if (rawRel !== null) {
      const inRaw = existsSync(join(rawDir, rawRel)) && lstatSync(join(rawDir, rawRel)).isFile();
      // An explicit raw/ prefix names the raw layer even when the file is gone (reported).
      if (inRaw || norm.startsWith("raw/")) return needRaw(rawRel);
    }
    if (pagePaths.has(norm)) return bundlePath(norm);
    if (pagePaths.has(`${norm}.md`)) return bundlePath(`${norm}.md`);
    return s;
  };

  const mapFrontmatter = (page: PageFile): Record<string, unknown> => {
    const src = page.data!;
    const outFm: Record<string, unknown> = {};
    const sealed = (src.sources_sha && typeof src.sources_sha === "object" && !Array.isArray(src.sources_sha)
      ? src.sources_sha
      : {}) as Record<string, unknown>;
    const mapSources = (): unknown[] => {
      const entries: unknown[] = [];
      const seen = new Set<string>();
      for (const entry of listOf(src.sources)) {
        if (typeof entry === "string") {
          const mapped: Record<string, unknown> = { resource: toResource(entry) };
          if (typeof sealed[entry] === "string") mapped["x-agent-wiki-sha256"] = sealed[entry];
          entries.push(mapped);
          seen.add(String(mapped.resource));
        } else if (entry && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).resource === "string") {
          const e = entry as Record<string, unknown>;
          const original = e.resource as string;
          const inBundle = resolveBundlePath(original, page.rel);
          // A mapping may still cite the raw layer the native way ({ resource: raw/proof.pdf });
          // wiki_write seals those too. It is raw evidence when nothing in the wiki is at
          // the path the resource resolves to from this page (§6.2) and raw/ has the file.
          const inWiki = inBundle !== null && wikiFiles.has(inBundle);
          const mappedRaw = !inWiki && !original.trim().startsWith("/") ? toResource(original) : original;
          if (mappedRaw !== original && mappedRaw.startsWith(`/${OKF_RAW_DIR}/`)) {
            const mapped: Record<string, unknown> = { ...e, resource: mappedRaw };
            if (typeof sealed[original] === "string" && mapped["x-agent-wiki-sha256"] === undefined) {
              mapped["x-agent-wiki-sha256"] = sealed[original];
            }
            entries.push(mapped);
            seen.add(mappedRaw);
          } else {
            // Already an OKF entry: its resource resolves from this page and is kept.
            entries.push(entry);
            seen.add(inBundle === null ? original : bundlePath(inBundle));
          }
        } else {
          entries.push(entry);
        }
      }
      for (const d of listOf(src.derived_from)) {
        if (typeof d !== "string" || d.trim() === "") continue;
        const norm = d.trim().replace(/\\/g, "/").replace(/^\/+/, "");
        const resource = bundlePath(resolveWikilink(norm) ?? (norm.toLowerCase().endsWith(".md") ? norm : `${norm}.md`));
        if (seen.has(resource)) {
          // Cited and derived from: the entry that is already there gets the marker.
          const at = entries.findIndex((e) => {
            if (!e || typeof e !== "object" || Array.isArray(e)) return false;
            const r = (e as Record<string, unknown>).resource;
            if (typeof r !== "string") return false;
            const inBundle = resolveBundlePath(r, page.rel);
            return r === resource || (inBundle !== null && bundlePath(inBundle) === resource);
          });
          if (at !== -1 && (entries[at] as Record<string, unknown>)["x-agent-wiki-relation"] === undefined) {
            entries[at] = { ...(entries[at] as Record<string, unknown>), "x-agent-wiki-relation": "derived_from" };
          }
          continue;
        }
        seen.add(resource);
        entries.push({ resource, "x-agent-wiki-relation": "derived_from" });
      }
      return entries;
    };

    let sourcesWritten = false;
    for (const [key, value] of Object.entries(src)) {
      if (key === "sources" || key === "derived_from") {
        if (!sourcesWritten) {
          const mapped = mapSources();
          if (mapped.length > 0) outFm.sources = mapped;
          else if (key === "sources") outFm.sources = value;
          sourcesWritten = true;
        }
      } else if (key === "sources_sha" || key === "updated") {
        // merged into `sources` entries and `generated.at`
      } else if (key === "disputes" && Array.isArray(value)) {
        // Each excerpt is quoted from its page, whose wikilinks become Markdown links below;
        // converted the same way, it still occurs in the page, so the dispute stays open.
        outFm[EXTENSION_KEYS[key]!] = value.map((side) => {
          const s = side as Record<string, unknown> | null;
          if (!s || typeof s !== "object" || typeof s.page !== "string" || typeof s.excerpt !== "string") return side;
          return { ...s, excerpt: convertLinks(s.excerpt, s.page.replace(/\\/g, "/"), false) };
        });
      } else if (key === "decisions" && Array.isArray(value)) {
        // A decision quotes the kept passage from its winner and the other from the page it
        // superseded; converted as those pages are, they still match a dispute's excerpts.
        outFm[EXTENSION_KEYS[key]!] = value.map((decision) => {
          const d = decision as Record<string, unknown> | null;
          if (!d || typeof d !== "object") return decision;
          const out = { ...d };
          for (const [field, page] of [["kept_excerpt", d.winner], ["superseded_excerpt", d.superseded]] as const) {
            const excerpt = d[field];
            if (typeof excerpt === "string" && typeof page === "string") out[field] = convertLinks(excerpt, page.replace(/\\/g, "/"), false);
          }
          return out;
        });
      } else if (EXTENSION_KEYS[key]) {
        outFm[EXTENSION_KEYS[key]!] = value;
      } else {
        outFm[key] = value;
      }
    }

    const updated = toTimestamp(src.updated);
    if (updated && isBlank(src.generated)) outFm.generated = { by: generatedBy, at: updated };
    if (staleAfterDays !== null && updated && isBlank(src.stale_after)) {
      outFm.stale_after = new Date(Date.parse(updated) + staleAfterDays * 86_400_000).toISOString().replace(/\.000Z$/, "Z");
    }
    const disputedBy = [...new Set((disputes[page.rel] ?? []).map((d) => bundlePath(d.page.replace(/\\/g, "/"))))].sort();
    if (disputedBy.length > 0) outFm["x-agent-wiki-disputed-by"] = disputedBy;
    // Drift that this page already carries from an earlier export (it has no seal of its
    // own to check) is kept as it is; only drift found against this workspace's raw/ is written.
    const carriesDrift = isBlank(src.sources_sha) && !isBlank(src["x-agent-wiki-source-drift"]);
    const drifted = carriesDrift ? [] : drift[page.rel] ?? [];
    if (drifted.length > 0) {
      outFm["x-agent-wiki-source-drift"] = drifted.map((d) => ({
        resource: toResource(d.source),
        reason: d.reason,
        ...(d.newerVersion ? { newer: needRaw(d.newerVersion.replace(/^raw\//, "")) } : {}),
      }));
    }
    return outFm;
  };

  // ── Write ───────────────────────────────────────────────────────
  const write = (rel: string, content: string | Buffer) => {
    const target = safePath(out, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    report.written.push(rel);
  };
  mkdirSync(out, { recursive: true });

  const descriptions = new Map<string, string>();
  const types = new Map<string, string>();
  for (const page of pages) {
    const body = convertLinks(page.body, page.rel);
    if (page.data === null) {
      write(page.rel, body);
      continue;
    }
    const mapped = mapFrontmatter(page);
    const d = str(mapped.description);
    if (d) descriptions.set(page.rel, d.replace(/\s+/g, " "));
    const t = str(mapped.type);
    if (t) types.set(page.rel, t);
    // Nothing to translate: the file is already in OKF form and is copied as it is.
    if (body === page.body && sameValue(mapped, page.data)) write(page.rel, page.text);
    else write(page.rel, `---\n${dumpFrontmatter(mapped)}---\n${body}`);
  }

  for (const rel of assets) {
    const target = safePath(out, rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(wikiDir, rel), target);
    report.written.push(rel);
  }

  const written = new Set(report.written);
  for (const [rawRel, dest] of [...rawNeeded.entries()].sort()) {
    let source: string;
    try {
      source = safePath(rawDir, rawRel);
    } catch {
      report.findings.push({ level: "warning", code: "AW04", path: dest, message: `cited raw path raw/${rawRel} leaves raw/; not copied` });
      continue;
    }
    if (written.has(dest)) {
      report.findings.push({ level: "warning", code: "AW04", path: dest, message: `raw/${rawRel} not copied: the wiki already has a file at this path` });
      continue;
    }
    // raw/ may hold a link to somewhere else; a bundle is made to be shared, so only
    // files that really are inside raw/ go into it.
    const reallyInRaw = (file: string): boolean => {
      try {
        const real = realpathSync(file);
        return real.startsWith(rawDir + sep) && lstatSync(real).isFile();
      } catch {
        return false;
      }
    };
    if (existsSync(source) && !reallyInRaw(source)) {
      report.findings.push({ level: "warning", code: "AW04", path: dest, message: `raw/${rawRel} is reached through a symbolic link that leaves raw/; not copied` });
      continue;
    }
    if (!existsSync(source) || !lstatSync(source).isFile()) {
      report.findings.push({ level: "warning", code: "AW04", path: dest, message: `cited raw file raw/${rawRel} does not exist; the bundle has no copy of it` });
      continue;
    }
    const target = safePath(out, dest);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    report.written.push(dest);
    written.add(dest);
    report.bundle.raw_files++;
    const sidecar = `${source}.meta.yaml`;
    // Next to the copy, under the raw file's own name unless that had to change.
    const natural = dest === `${OKF_RAW_DIR}/${rawRel}` || dest === `${OKF_RAW_DIR}/${rawRel}.txt`;
    const sidecarDest = natural ? `${OKF_RAW_DIR}/${rawRel}.meta.yaml` : `${dest}.meta.yaml`;
    if (existsSync(sidecar) && reallyInRaw(sidecar) && !written.has(sidecarDest)) {
      copyFileSync(sidecar, safePath(out, sidecarDest));
      report.written.push(sidecarDest);
      written.add(sidecarDest);
    }
  }

  // ── index.md per directory (§8) ─────────────────────────────────
  const dirs = new Map<string, string[]>(); // directory → pages directly in it
  for (const rel of pagePaths) {
    const name = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
    if (name === "log.md") continue;
    let dir = posix.dirname(rel);
    if (dir === ".") dir = "";
    dirs.set(dir, [...(dirs.get(dir) ?? []), rel]);
    for (let up = dir; up !== ""; ) {
      up = up.includes("/") ? up.slice(0, up.lastIndexOf("/")) : "";
      if (!dirs.has(up)) dirs.set(up, []);
    }
  }
  if (!dirs.has("")) dirs.set("", []);
  const countBelow = (dir: string) => [...pagePaths].filter((p) => p.startsWith(`${dir}/`) && !p.toLowerCase().endsWith("/log.md")).length;
  for (const [dir, direct] of dirs) {
    const lines: string[] = [];
    const subdirs = [...dirs.keys()]
      .filter((d) => d !== "" && d !== dir && (dir === "" ? !d.includes("/") : d.startsWith(`${dir}/`) && !d.slice(dir.length + 1).includes("/")))
      .sort();
    if (subdirs.length > 0) {
      lines.push("# Subdirectories", "");
      for (const sub of subdirs) {
        const name = sub.slice(sub.lastIndexOf("/") + 1);
        const n = countBelow(sub);
        lines.push(`* [${linkText(name)}](${linkDestination(name)}/index.md) - ${n} ${n === 1 ? "page" : "pages"}`);
      }
      lines.push("");
    }
    const groups = new Map<string, string[]>();
    for (const rel of direct) {
      const type = types.get(rel) ?? "Other";
      groups.set(type, [...(groups.get(type) ?? []), rel]);
    }
    for (const type of [...groups.keys()].sort((a, b) => (a === "Other" ? 1 : b === "Other" ? -1 : a.localeCompare(b)))) {
      lines.push(`# ${type}`, "");
      for (const rel of groups.get(type)!.sort()) {
        const desc = descriptions.get(rel);
        lines.push(`* [${linkText(titles.get(rel)!)}](${linkDestination(posix.basename(rel))})${desc ? ` - ${desc}` : ""}`);
      }
      lines.push("");
    }
    if (lines.length === 0) lines.push("# Contents", "", "This bundle has no pages yet.", "");
    const body = lines.join("\n");
    if (dir === "") write("index.md", `---\n${dumpFrontmatter(rootMeta)}---\n\n${body}`);
    else write(`${dir}/index.md`, body);
  }

  // ── log.md (§9) ─────────────────────────────────────────────────
  write("log.md", convertLog(nativeLog, (text) => convertLinks(text, "log.md"), linkable));

  // ── Check what was written, with the same rules the importer applies ──
  report.written.sort();
  const check = checkOkfBundle(out);
  report.findings.push(...check.findings);
  report.bundle.conformant = check.conformant;
  report.bundle.concepts = check.concepts.length;
  report.bundle.other_markdown = check.otherMarkdown.length;
  report.bundle.assets = check.assets.length;
  report.ok = check.conformant;
  if (!check.conformant) report.refused = "the exported bundle is not conformant with OKF v0.3 (§11.1); see findings";
  return report;
}

const NATIVE_LOG_ROW = /^\|\s*(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?(?:\s*(UTC|Z))?)?\s*\|(.*)\|\s*$/;

/**
 * agent-wiki's operation log (frontmatter and one table) in the §9 form: no frontmatter,
 * entries grouped under `## YYYY-MM-DD`, newest first. A log that is already in that form
 * (no frontmatter, no table) is kept.
 */
function convertLog(native: string | null, links: (text: string) => string, linkable: Set<string>): string {
  const heading = "# Update Log\n";
  if (native === null) return heading;
  const page = readPage("log.md", native);
  const rows: Array<{ date: string; line: string }> = [];
  for (const line of page.body.split("\n")) {
    const m = line.match(NATIVE_LOG_ROW);
    if (!m) continue;
    const cells = m[4]!.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
    const [operation = "", target = "", ...rest] = cells;
    const summary = links(rest.join(" | ").trim());
    const kind = operation === "" ? "Update" : operation.charAt(0).toUpperCase() + operation.slice(1);
    const where =
      target === "" || target === "—" || target === "-"
        ? ""
        : linkable.has(target)
          ? ` ([${linkText(target)}](${linkDestination(target)}))`
          : ` (\`${target.replace(/`/g, "'")}\`)`;
    const time = m[2] ? ` at ${m[2]} UTC` : "";
    rows.push({ date: m[1]!, line: `* **${kind}**${time}: ${summary === "" ? "(no summary)" : summary}${where}` });
  }
  if (rows.length === 0) {
    return page.data === null && page.body.trim() !== "" ? native : heading;
  }
  const byDate = new Map<string, string[]>();
  for (const row of rows) byDate.set(row.date, [...(byDate.get(row.date) ?? []), row.line]);
  const out = [heading];
  for (const date of [...byDate.keys()].sort().reverse()) {
    out.push(`## ${date}`, ...byDate.get(date)!.reverse(), "");
  }
  return out.join("\n");
}
