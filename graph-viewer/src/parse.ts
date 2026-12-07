import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep, posix } from "node:path";
import matter from "gray-matter";
import type { ParsedPage } from "./types.js";

const LINK_RE = /\[\[([^\]]+)\]\]/g;

/** Recursively list .md files under `dir`, returning paths relative to `root` using forward slashes. */
export function listMarkdownFiles(dir: string, root: string = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...listMarkdownFiles(full, root));
    } else if (stat.isFile() && entry.endsWith(".md")) {
      out.push(relative(root, full).split(sep).join(posix.sep));
    }
  }
  return out;
}

/** Extract `[[slug]]` or `[[slug|alias]]` targets from body text. */
export function extractLinks(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(LINK_RE)) {
    const target = m[1]!.split("|")[0]!.trim();
    if (target) out.push(target);
  }
  return out;
}

/** Parse a single Markdown file into a ParsedPage. `relPath` uses forward slashes. */
export function parsePage(relPath: string, raw: string): ParsedPage {
  const parsed = matter(raw);
  const fm = parsed.data as Record<string, unknown>;
  const body = parsed.content;

  const slug = relPath.endsWith(".md") ? relPath.slice(0, -3) : relPath;
  const base = slug.includes("/") ? slug.slice(slug.lastIndexOf("/") + 1) : slug;
  const topic = slug.includes("/") ? slug.slice(0, slug.indexOf("/")) : "";

  const text = (v: unknown): string | undefined =>
    v instanceof Date ? v.toISOString() : v === undefined || v === null || v === "" ? undefined : String(v);
  return {
    path: relPath,
    slug,
    basename: base,
    title: (fm.title as string) ?? base,
    type: fm.type as string | undefined,
    tags: readTags(fm.tags),
    sources: readSources(fm.sources),
    topic,
    links: extractLinks(body),
    status: text(fm.status),
    supersededBy: text(fm.superseded_by),
    staleAfter: text(fm.stale_after),
    reviewedBy: reviewedBy(fm),
    synthesis: fm.synthesis === true || fm["x-agent-wiki-synthesis"] === true || fm.type === "synthesis",
  };
}

// What agent-wiki reads these fields as (src/okf-compat.ts, kept in step by hand: the
// viewer imports nothing from core). Where a field is a list, one item is a list of one.
function isAbsent(v: unknown): boolean {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}
function asList(v: unknown): unknown[] {
  if (isAbsent(v)) return [];
  return Array.isArray(v) ? v : [v];
}

/** `tags` as strings: a scalar is one tag, not split at commas. */
export function readTags(value: unknown): string[] {
  return asList(value)
    .filter((t) => !isAbsent(t) && typeof t !== "object")
    .map(String);
}

/** `sources` as paths or URLs: a scalar is one source, an object its `resource`. */
export function readSources(value: unknown): string[] {
  const out: string[] = [];
  for (const entry of asList(value)) {
    if (isAbsent(entry)) continue;
    if (typeof entry === "object") {
      const resource = (entry as Record<string, unknown>).resource;
      if (typeof resource === "string" && resource.trim() !== "") out.push(resource.trim());
      continue;
    }
    const s = String(entry).trim();
    if (s !== "") out.push(s);
  }
  return out;
}

/** The person who last verified the page since `generated.at` (OKF §5.2, §5.3): a
 *  `verified` event by `human:<id>` at or after the page's last change. */
function reviewedBy(fm: Record<string, unknown>): string | undefined {
  const at = (v: unknown): number | null => {
    const t = v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : NaN;
    return Number.isFinite(t) ? t : null;
  };
  const generated = fm.generated && typeof fm.generated === "object" ? at((fm.generated as Record<string, unknown>).at) : null;
  const events = Array.isArray(fm.verified) ? fm.verified : fm.verified && typeof fm.verified === "object" ? [fm.verified] : [];
  let latest: { by: string; at: number } | undefined;
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    const by = (e as Record<string, unknown>).by;
    const when = at((e as Record<string, unknown>).at);
    if (typeof by !== "string" || !by.trim().startsWith("human:") || when === null) continue;
    if (generated !== null && when < generated) continue; // verified before the last change
    if (!latest || when >= latest.at) latest = { by: by.trim(), at: when };
  }
  return latest?.by;
}

/** Read and parse every .md file under `wikiDir`. */
export function readWikiPages(wikiDir: string): ParsedPage[] {
  const paths = listMarkdownFiles(wikiDir);
  const out: ParsedPage[] = [];
  for (const rel of paths) {
    const raw = readFileSync(join(wikiDir, rel), "utf8");
    out.push(parsePage(rel, raw));
  }
  return out;
}
