/**
 * Core Wiki engine — pure data layer, zero LLM dependency.
 *
 * Architecture (Karpathy LLM Wiki pattern):
 *
 *   raw/     — Immutable source documents. Write-once, never modified.
 *              Each file has a .meta.yaml sidecar with provenance.
 *
 *   wiki/    — Mutable Markdown layer. Three kinds of files:
 *              1. System: index.md, log.md, timeline.md (auto-maintained)
 *              2. Entity pages: concept-*, person-*, artifact-*, etc.
 *              3. Synthesis pages: synthesis-* (distilled from multiple pages)
 *
 *   schemas/ — Entity templates (person, concept, event, etc.)
 *
 * Key principles:
 *   - Raw files are IMMUTABLE — the source of truth
 *   - Wiki pages are MUTABLE — compiled knowledge, continuously refined
 *   - Self-checking: lint detects contradictions, broken links, stale claims
 *   - Knowledge compounds: every write improves the whole
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync, rmdirSync, statSync, copyFileSync, appendFileSync, rmSync, openSync, readSync, closeSync } from "node:fs";
import { join, relative, resolve, basename, extname, dirname, posix, isAbsolute, sep } from "node:path";
import { createHash } from "node:crypto";
import matter from "gray-matter";
import { moveToNativeKeys, withNativeKeys, extractLinks, isExactLink, isOkfReservedFile, readSources, readTags, isOkfActor, okfTrust, parseOkfTimestamp, readVerified, sameContent, type OkfTrust } from "./okf-compat.js";
import yaml from "js-yaml";
import { VERSION } from "./version.js";
import { SearchEngine, type SearchResult, type SearchConfig, DEFAULT_SEARCH_CONFIG } from "./search.js";
import { extractText, extractDocument, guessMime, htmlText } from "./extraction.js";
import { appendUnsupportedWriteEvent, appendWriteEvent } from "./evidence-write-log.js";
import { claimTokens, mentionsName } from "./claim-text.js";
import { rawSlot, rawVersionOf } from "./raw-version.js";
export { claimTokens, dateClaimSubject, resolveReferent } from "./claim-text.js";
import {
  affirmedClaims, frontmatterValues, negatedIndex, pageIdentities, pageSubject,
  sameDate, sameMeasure, sameThing, sameVersion, scopesDiffer, textClaims, unitTable,
  type ConfiguredUnit, type NumberClaim, type PageClaims, type PolarClaim, type Sentence, type UnitTable, type VersionClaim,
} from "./claims.js";
import type { AtlassianConfig, ConfluenceImportResult, ImportOptions, JiraImportResult, NewRawVersion } from "./atlassian.js";
import { DEFAULT_FETCH_POLICY, guardedFetch, writeBodyCapped, type FetchPolicy } from "./fetch-guard.js";
import { EmbeddingUnavailableError } from "./embeddings.js";
import { checkAgainstSources, tableAsText, htmlProse, type NotInSources, type SourceMismatch, type SourceText } from "./source-check.js";

// ── Types ─────────────────────────────────────────────────────────

export interface WikiPage {
  path: string;          // relative to wiki/, e.g. "concept-gil.md"
  title: string;
  type?: string;         // person | concept | event | artifact | synthesis | ...
  tags: string[];
  sources: string[];     // traceability back to raw/ or URLs
  content: string;       // body without frontmatter
  frontmatter: Record<string, unknown>;
  links: string[];       // [[page]] references extracted from body
  created?: string;      // ISO timestamp
  updated?: string;      // ISO timestamp
  derivedFrom?: string[]; // for synthesis pages — which pages were combined
}

export interface RawDocument {
  path: string;          // relative to raw/, e.g. "paper.pdf"
  sourceUrl?: string;    // where it was downloaded from
  downloadedAt: string;  // ISO timestamp
  sha256: string;        // content hash — integrity check
  size: number;          // bytes
  mimeType?: string;     // best-guess MIME
  description?: string;  // human-readable note
  tags?: string[];       // categorization
  importOptions?: ImportOptions; // how a Confluence or Jira import fetched it
  /** A parsed artifact: the SHA-256 of the raw file it was parsed from, as a page citing that file seals it. */
  sourceSha256?: string;
}

/** What fetching raw files again from where they came from found (rawRefresh). */
export interface RawRefreshResult {
  /** The files fetched again: the latest version of each. */
  checked: string[];
  /** New versions, each with the version it follows: the source changed upstream. */
  updated: NewRawVersion[];
  unchanged: string[];
  failed: Array<{ path: string; error: string }>;
}

export interface LintIssue {
  severity: "error" | "warning" | "info";
  page: string;
  /** For a contradiction: the other page of the pair. */
  otherPage?: string;
  message: string;
  suggestion?: string;
  autoFixable: boolean;
  category?: "contradiction" | "orphan" | "broken-link" | "missing-source" | "stale" | "structure" | "integrity" | "source-drift" | "source-mismatch" | "not-in-sources";
}

export interface LintReport {
  pagesChecked: number;
  rawChecked: number;
  issues: LintIssue[];
  contradictions: Contradiction[];
  /** Detected contradictions that a reconciliation page settles; not listed above. */
  reconciledContradictions?: number;
  /** Set when detection stopped at MAX_DETECTED_CONTRADICTIONS; the list is incomplete. */
  contradictionsTruncated?: boolean;
}

export interface Contradiction {
  claim: string;         // what's being contradicted
  /** How it was found: a date claim ("released in 2019"), a measured number, a required
   *  version ("requires Java 17"), a statement and its negation ("supports batch mode",
   *  "does not support batch mode"), a frontmatter value, or a dispute somebody recorded
   *  with wiki_admin action:dispute. */
  kind?: "date" | "number" | "version" | "negation" | "attribute" | "recorded";
  /** What both statements are about, in lower case: "yolo", "product 3". */
  subject?: string;
  pageA: string;         // first page
  excerptA: string;      // text from page A
  pageB: string;         // conflicting page
  excerptB: string;      // text from page B
  severity: "error" | "warning";
}

/** One open contradiction as seen from one of its two pages. */
export interface ContradictionIndexEntry {
  /** The page that says something else, relative to wiki/. */
  page: string;
  claim: string;
  /** What this page says. */
  excerpt: string;
  /** What the other page says. */
  counterExcerpt: string;
  severity: "error" | "warning";
}

/**
 * On-disk shape of .contradiction-index.json: for each disputed page, the pages it
 * disagrees with. Written by lint, rebuild and reconcile so that search can look a page
 * up without running detection. Reconciled contradictions are left out.
 */
export interface ContradictionIndex {
  version: 1;
  builtAt: string;
  pages: Record<string, ContradictionIndexEntry[]>;
  /** How many detected contradictions a reconciliation page already settles. */
  reconciled: number;
}

export const CONTRADICTION_INDEX_FILE = ".contradiction-index.json";

/** Why a cited raw source no longer matches what the page was written against. */
export type SourceDriftReason = "changed" | "missing" | "superseded";

export interface SourceDriftEntry {
  /** The `sources` entry as written in the page, e.g. "raw/report.xlsx". */
  source: string;
  reason: SourceDriftReason;
  /** SHA-256 recorded in `sources_sha` when the page was written. */
  sealedSha: string;
  /** SHA-256 of the cited file now; absent when the file is gone. */
  currentSha?: string;
  /** For `superseded`: the newer version, as a path under raw/. */
  newerVersion?: string;
}

/**
 * On-disk shape of .source-drift-index.json: for each page whose cited raw sources have
 * moved on since it was written, what changed. Written by lint and rebuild; read by
 * search. The page's frontmatter is never touched: drift is a relationship between a
 * page and the raw layer, not a property of the page.
 */
export interface SourceDriftIndex {
  version: 1;
  builtAt: string;
  pages: Record<string, SourceDriftEntry[]>;
  /** Pages that carry `sources_sha` and were checked. */
  sealedPages: number;
  /** Grounded pages written before sealing existed: baseline unknown, never flagged. */
  unsealedPages: number;
}

export const SOURCE_DRIFT_INDEX_FILE = ".source-drift-index.json";

/** What the source check found on one page (src/source-check.ts). */
export interface SourceCheckEntry {
  mismatches: SourceMismatch[];
  notInSources: NotInSources[];
  /** Cited sources the check could not read: a URL, a file that is gone, a document whose
   *  text has not been extracted yet. */
  unchecked: string[];
}

/**
 * On-disk shape of .source-check-index.json: for each page that states something its
 * sources state otherwise, or states a figure none of them contains, what. Written by
 * lint, rebuild and every write of a page; read by search and the worklist.
 */
export interface SourceCheckIndex {
  version: 1;
  builtAt: string;
  pages: Record<string, SourceCheckEntry>;
}

export const SOURCE_CHECK_INDEX_FILE = ".source-check-index.json";
/** Text extracted from cited documents (PDF, DOCX, XLSX, PPTX), one file per content hash,
 *  so that the check, which runs where nothing may wait, can read them. */
export const SOURCE_TEXT_CACHE_DIR = ".source-text-cache";
/** Documents whose text the check reads from SOURCE_TEXT_CACHE_DIR. */
const EXTRACTED_SOURCE = new Set([".pdf", ".docx", ".xlsx", ".pptx"]);
/** The most of a source the check reads; past it, absence is not concluded. */
const MAX_SOURCE_TEXT = 512 * 1024;

/**
 * The first `max` UTF-16 units of a UTF-8 file, and whether that is all of it, reading no
 * more of the file than that takes: a large log or CSV is not loaded whole to look at its
 * start. A unit takes at most 3 bytes, so 3 × (max + 1) bytes hold more than `max` units
 * whenever the file has them.
 */
function readTextPrefix(file: string, max: number): { text: string; complete: boolean } {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(statSync(file).size, 3 * (max + 1)) + 1);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    // The extra byte says whether the file goes on past what was asked for.
    const more = got > 3 * (max + 1);
    const text = buf.toString("utf-8", 0, Math.min(got, 3 * (max + 1)));
    if (!more && text.length <= max) return { text, complete: true };
    return { text: text.slice(0, max), complete: false };
  } finally {
    closeSync(fd);
  }
}

/** What happened to a cited source, as the end of a sentence that starts with its name. */
export function describeSourceDrift(d: Pick<SourceDriftEntry, "reason" | "newerVersion">): string {
  if (d.reason === "missing") return "no longer exists";
  if (d.reason === "superseded") {
    // An index written by hand or by an older build may lack the path, or carry it with
    // the raw/ prefix already.
    const newer = d.newerVersion ? ` (raw/${d.newerVersion.replace(/^raw\//, "")})` : "";
    return `has a newer version${newer} added after this page was written`;
  }
  return "has changed since this page was written";
}

/** A `sources` entry as a path under raw/, or null for a URL. */
export function rawPathOfSource(source: string): string | null {
  const t = source.trim();
  if (t === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return null;
  // Collapse "./" and "x/../" so that a citation written as raw/./report.md or
  // raw/sub/../report.md names the same file the raw/ scan lists as report.md.
  const rel = posix.normalize(t.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^raw\//, ""));
  if (rel === "." || rel === ".." || rel.startsWith("../") || rel.startsWith("/")) return null;
  return rel;
}

/** Extension key under which an OKF export records source drift on the concept. */
export const CARRIED_SOURCE_DRIFT_KEY = "x-agent-wiki-source-drift";

/** Source drift that an exporting workspace wrote onto a page (see okf-export.ts). */
function carriedSourceDrift(fm: Record<string, unknown>): SourceDriftEntry[] {
  const value = fm[CARRIED_SOURCE_DRIFT_KEY];
  if (!Array.isArray(value)) return [];
  const out: SourceDriftEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const { resource, reason } = item as Record<string, unknown>;
    if (typeof resource !== "string" || resource.trim() === "") continue;
    if (reason !== "changed" && reason !== "missing" && reason !== "superseded") continue;
    out.push({ source: resource, reason, sealedSha: "" });
  }
  return out;
}

/** True for a page written by `wiki_admin` `reconcile`: it quotes both sides of a
 *  contradiction and must not be read as a third claim. */
export function isReconciliationPage(page: Pick<WikiPage, "frontmatter">): boolean {
  return Array.isArray(page.frontmatter.reconciles);
}

/** A page that records a dispute somebody noticed between two pages (wiki_admin dispute). */
export function isDisputePage(page: Pick<WikiPage, "frontmatter">): boolean {
  return Array.isArray(page.frontmatter.disputes);
}

/** The claim label of a dispute recorded without one. */
export const DEFAULT_DISPUTE_CLAIM = "recorded dispute";

/** Passage text as compared with a page: runs of white space count as one space, so a
 *  line break in the page does not stop an excerpt from matching. */
export function normalizePassage(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The two sides of a dispute page, or null when its frontmatter is not well formed. */
export function disputeSides(page: Pick<WikiPage, "frontmatter">): Array<{ page: string; excerpt: string }> | null {
  const sides = page.frontmatter.disputes;
  if (!Array.isArray(sides) || sides.length !== 2) return null;
  const out = sides.map((s) => {
    const side = s as Record<string, unknown> | null;
    return side && typeof side === "object" ? { page: String(side.page ?? ""), excerpt: String(side.excerpt ?? "") } : null;
  });
  return out.every((s) => s && s.page && s.excerpt) ? (out as Array<{ page: string; excerpt: string }>) : null;
}

/**
 * Disputes recorded in `pages` that are still open. One is
 * closed when it was withdrawn, or when either excerpt no longer occurs in its page: the
 * page was changed at that point, so nobody has to remember to close it.
 */
function recordedDisputes(pages: Map<string, WikiPage>): Contradiction[] {
  const out: Contradiction[] = [];
  for (const page of pages.values()) {
    const meta = (page.frontmatter.dispute ?? {}) as Record<string, unknown>;
    if (!isDisputePage(page) || meta.withdrawn) continue;
    const sides = disputeSides(page);
    if (!sides) continue;
    const [a, b] = sides as [{ page: string; excerpt: string }, { page: string; excerpt: string }];
    const pageA = pages.get(a.page);
    const pageB = pages.get(b.page);
    if (!pageA || !pageB) continue;
    if (!normalizePassage(pageA.content).includes(normalizePassage(a.excerpt))) continue;
    if (!normalizePassage(pageB.content).includes(normalizePassage(b.excerpt))) continue;
    const claim = typeof meta.claim === "string" && meta.claim.trim() ? meta.claim.trim() : DEFAULT_DISPUTE_CLAIM;
    out.push({ claim, kind: "recorded", pageA: a.page, excerptA: a.excerpt, pageB: b.page, excerptB: b.excerpt, severity: "error" });
  }
  return out;
}

/** Whether two pages are close enough for their claims to be compared: they share a tag,
 *  or one links to the other. */
export function pagesRelated(a: string, pA: Pick<WikiPage, "tags" | "links">, b: string, pB: Pick<WikiPage, "tags" | "links">): boolean {
  if (pA.tags.some((t) => pB.tags.includes(t))) return true;
  const slugA = basename(a, ".md");
  const slugB = basename(b, ".md");
  const pathA = a.replace(/\.md$/, "");
  const pathB = b.replace(/\.md$/, "");
  return pA.links.includes(slugB) || pA.links.includes(pathB) || pA.links.includes("/" + pathB)
    || pB.links.includes(slugA) || pB.links.includes(pathA) || pB.links.includes("/" + pathA);
}

/**
 * Whether the reconciliation page's decision on a recorded dispute's claim judged the
 * passages the dispute names now. Recordings without a claim of their own share one label,
 * so a decision on passages that have since changed must not settle a dispute recorded
 * later about the new ones. A page without the passages it judged settles the claim by
 * its name, as before.
 */
function decidedOn(resolution: WikiPage | undefined, c: Contradiction): boolean {
  const decisions = resolution?.frontmatter.decisions;
  if (!Array.isArray(decisions)) return true;
  const d = (decisions as Array<Record<string, unknown> | null>).find((x) => x !== null && typeof x === "object" && String(x.claim) === c.claim);
  if (!d || typeof d.kept_excerpt !== "string" || typeof d.superseded_excerpt !== "string") return true;
  const judged = [d.kept_excerpt, d.superseded_excerpt].map(normalizePassage).sort();
  const disputed = [c.excerptA, c.excerptB].map(normalizePassage).sort();
  return judged[0] === disputed[0] && judged[1] === disputed[1];
}

function contradictionPairKey(a: string, b: string): string {
  return [a, b].sort().join("\u0000");
}

/** Decisions by pair of pages and claim: the reconciliation page, and the subject the
 *  decision is about when it names one. */
type Settled = Map<string, Map<string, Array<{ resolution: string; subject?: string }>>>;

/** The reconciliation page that settles `c` under `label`: a decision about its subject,
 *  or one that names no subject (as pages written before decisions had one do). The same
 *  label can stand for claims about two things ("Service A requires Java ?" and "Service B
 *  requires Java ?" are both "requires java ?"); a decision about one settles only it. */
function settledBy(settled: Settled, c: Contradiction, label: string): string | undefined {
  return settled.get(contradictionPairKey(c.pageA, c.pageB))?.get(label)
    ?.find((d) => d.subject === undefined || d.subject === c.subject)?.resolution;
}

// ── Claim subjects ──────────────────────────────────────────────
//
// Two statements contradict each other only when they are about the same thing.
// "Product 3 was released in 2013" and "Product 4 was released in 2014" share a
// predicate, not a subject. The helpers below find what a claim is about, without
// a parser: the words before a date claim's verb, or, for a number, which of the two
// pages the sentence names.

/** Most open contradictions lint will collect in one run; settled ones do not count. Past
 *  this the patterns are matching noise, and the index would grow without bound (a run over
 *  5,000 sibling pages once produced more JSON than a string can hold). */
export const MAX_DETECTED_CONTRADICTIONS = 10_000;


/** Per-file cache entry for raw integrity verification. */
interface RawIntegrityCacheEntry {
  fileMtimeMs: number;
  fileSize: number;
  metaMtimeMs: number;
  status: "ok" | "corrupted" | "missing-meta";
}

/** On-disk shape of .lint-cache.json. */
interface LintCache {
  version: 1;
  entries: Record<string, RawIntegrityCacheEntry>;
}

export interface TimelineEntry {
  time: string;
  operation: string;
  page?: string;
  summary: string;
}

export interface RawCoverageEntry {
  path: string;
  size: number;
  mimeType?: string;
  downloadedAt: string;
  tags?: string[];
  sourceUrl?: string;
  description?: string;
}

export interface RawCoverageReport {
  totalRaw: number;
  coveredRaw: number;
  uncoveredRaw: number;
  coverageRatio: number;
  uncovered: RawCoverageEntry[];
  truncated: boolean;
}

/** The tool sets an MCP server can list: every tool, or the core six (see server.ts). */
export type ToolSet = "all" | "core";

export interface WikiConfig {
  /** Where the config file was loaded from (or --wiki-path). */
  configRoot: string;
  /** The workspace directory — all data lives here. */
  workspace: string;
  wikiDir: string;
  rawDir: string;
  schemasDir: string;
  lint: {
    checkOrphans: boolean;
    checkStaleDays: number;
    checkMissingSources: boolean;
    checkContradictions: boolean;
    /** Compare each page with the raw files it cites (src/source-check.ts). */
    checkSources: boolean;
    checkIntegrity: boolean;
    /** Units the number rule of contradiction detection knows besides its default set
     *  (`lint.units`): "rps", or "krps" as 1000 "rps". */
    units: ConfiguredUnit[];
  };
  /**
   * Directories from which `sourcePath` in rawAdd is allowed to copy files.
   * Defaults to `[workspace]` — only files already inside the workspace.
   * Set to explicit paths in .agent-wiki.yaml to widen access.
   * An empty array blocks all sourcePath copies.
   */
  allowedSourceDirs: string[];
  /** Limits on raw_fetch: private addresses, size, time. See src/fetch-guard.ts. */
  fetch: FetchPolicy;
  /** Atlassian (Confluence / Jira) integration settings. */
  atlassian: {
    allowedHosts: string[];
    maxPages: number;
    maxAttachmentSize: number;
  };
  /** Search engine configuration. */
  search: SearchConfig;
  /** Which tools the MCP server lists (`tools` in .agent-wiki.yaml, or AGENT_WIKI_TOOLS):
   *  `all` (the default) or `core`, six tools for the common work. The CLI is not limited. */
  tools: ToolSet;
  /**
   * Language plugins this workspace uses (src/plugins.ts), and where that came from:
   * AGENT_WIKI_PLUGINS (`env`), `plugins` in .agent-wiki.yaml (`config`), or neither
   * (`default`: none). Only the setting turns a plugin on; what is in raw/parsed/ does not.
   */
  plugins: { enabled: string[]; from: "env" | "config" | "default" };
  /** Auto-linking configuration. */
  autoLink: {
    /** When false, wiki_write skips auto-link injection. Default: true. */
    enabled: boolean;
  };
  /**
   * Evidence-first program controls. Phase 2a (warn + stamp) is always on.
   * Phase 2b adds a hard-reject mode opt-in via `rejectUnsupportedWrites`.
   */
  evidence: {
    /**
     * Phase 2b. When true, `wiki_write` rejects pages that have no
     * `sources: [...]` and no `synthesis: true` (with one exception:
     * pages already carrying `legacyUnsupported: true` from migration —
     * those can still be updated, but only a transition into grounded
     * or synthesis clears the legacy marker).
     *
     * Default: false. Flip to true once Phase 2a telemetry shows the
     * unsupported-write rate is low enough to harden — see the
     * decision-on-flip checklist in docs/evidence-envelope.md.
     */
    rejectUnsupportedWrites: boolean;
  };
  /** COBOL plugin configuration. Optional sections loaded from
   *  `.agent-wiki.yaml` and merged with `.agent-wiki.local.yaml`
   *  (the local file is gitignored — site-specific names go there). */
  cobol: {
    /**
     * Phase 2 (#26). Extra callee names to treat as `system-call`
     * rather than `unresolved-callee`, in addition to the built-in
     * IBM whitelist. Used by `buildCallBoundLineage` so site-specific
     * runtime libraries don't clutter the unresolved-callee diagnostic
     * count. Names are case-insensitive.
     */
    systemCalleesAdditional: string[];
  };
}

// System pages that lint should treat specially. `evidence-report.md` is
// the auto-regenerated output of wiki_admin --action evidence-report; it
// lives here (not in the lint/orphan tally, not in the source-coverage
// tally) so the report doesn't show up as user-authored content and
// doesn't inflate the very metrics it publishes.
const SYSTEM_PAGES = new Set([
  "index.md",
  "log.md",
  "timeline.md",
  "evidence-report.md",
]);

/** Plugin names from AGENT_WIKI_PLUGINS or `plugins` (a list, or one string of names). */
function pluginNames(value: unknown): string[] {
  const items = Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(/[\s,]+/) : [];
  return [...new Set(items.map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

/** The plugins a workspace uses: see WikiConfig.plugins. */
function resolvePlugins(env: string | undefined, raw: Record<string, unknown>): WikiConfig["plugins"] {
  if (env !== undefined) return { enabled: pluginNames(env), from: "env" };
  if ("plugins" in raw) return { enabled: pluginNames(raw.plugins), from: "config" };
  return { enabled: [], from: "default" };
}

/**
 * Resolve a boolean config flag from (env var, YAML value), with the env var
 * taking precedence. Env var is case-insensitive ("True"/"TRUE" both match);
 * other strings ("1", "yes") intentionally fall through. YAML side requires
 * literal `true` — non-boolean YAML values do NOT enable the flag.
 */
/** A positive finite number from YAML, or undefined. */
function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function resolveBooleanFlag(envValue: string | undefined, yamlValue: unknown, defaultValue: boolean): boolean {
  const env = envValue?.toLowerCase();
  if (env === "true") return true;
  if (env === "false") return false;
  if (yamlValue === true) return true;
  if (yamlValue === false) return false;
  return defaultValue;
}

/** The error for adding a file to raw/ under a name that is taken. */
/** Where to download `url` from (an arXiv abstract page is its PDF), and the name the
 *  file gets in raw/ when none is given. */
function fetchTarget(url: string): { url: string; filename?: string } {
  const abs = url.match(/arxiv\.org\/abs\/(\d+\.\d+)(v\d+)?/);
  if (abs) {
    const id = abs[1]! + (abs[2] ?? "");
    return { url: `https://arxiv.org/pdf/${id}.pdf`, filename: `arxiv-${id.replace(/\./g, "-")}.pdf` };
  }
  const pdf = url.match(/arxiv\.org\/pdf\/(\d+\.\d+)(v\d+)?/);
  if (pdf) {
    const id = pdf[1]! + (pdf[2] ?? "");
    return { url, filename: `arxiv-${id.replace(/\./g, "-")}.pdf` };
  }
  return { url };
}

/** Two texts with the same words in the same order, however spaced. */
function sameWords(a: string, b: string): boolean {
  return a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
}

function rawExists(filename: string): string {
  return `raw/${filename} already exists, and files in raw/ never change. To add a newer copy, call raw_ingest ` +
    `again with auto_version: true (it is stored next to it as a new version); to add a different file, give another filename.`;
}

/** `lint.units` from .agent-wiki.yaml: each entry a unit name, or `{ name, as, factor }`
 *  for a multiple of another unit. Entries that are neither are ignored. */
function configuredUnits(value: unknown): ConfiguredUnit[] {
  if (!Array.isArray(value)) return [];
  const out: ConfiguredUnit[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) {
      out.push({ name: entry.trim() });
    } else if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).name === "string") {
      const e = entry as Record<string, unknown>;
      const factor = typeof e.factor === "number" && Number.isFinite(e.factor) && e.factor > 0 ? e.factor : undefined;
      out.push({ name: e.name as string, ...(typeof e.as === "string" ? { as: e.as } : {}), ...(factor ? { factor } : {}) });
    }
  }
  return out;
}

/** Check if a page path is a system page.
 *  Root-level: index.md, log.md, timeline.md, evidence-report.md.
 *  Nested: any * /index.md — reserved for auto-generated directory indexes. */
export function isSystemPage(pagePath: string): boolean {
  const normalized = pagePath.replace(/\\/g, "/");
  if (SYSTEM_PAGES.has(normalized)) return true;
  return normalized.endsWith("/index.md");
}

/** A file of this type is read as it is, as text. */
function isTextMime(mime: string): boolean {
  return mime.startsWith("text/")
    || mime === "application/json"
    || mime === "application/xml"
    || mime === "application/sql"
    || mime === "application/rtf"
    || mime === "application/x-yaml"
    || mime === "image/svg+xml"; // SVG is XML text
}

/** A page's path as the wiki keys it: forward slashes, no "./" or "x/../" ("./a.md" is "a.md"). */
export function pageKey(path: string): string {
  return posix.normalize(path.replace(/\\/g, "/"));
}

/**
 * Validate that a user-supplied relative path stays within the base directory.
 * Prevents directory traversal attacks (e.g. "../../etc/passwd").
 * Returns the resolved absolute path if safe, throws otherwise.
 */
/**
 * True when `target` is inside `dir` (or is `dir` itself when `allowSelf`).
 * Uses path.relative so it holds on Windows, where paths use "\\" and a
 * prefix test against `dir + "/"` never matches.
 */
export function isInsideDir(dir: string, target: string, allowSelf = false): boolean {
  const rel = relative(resolve(dir), resolve(target));
  if (rel === "") return allowSelf;
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function safePath(base: string, userPath: string): string {
  if (!userPath || typeof userPath !== "string") {
    throw new Error('A path is required, relative to wiki/ or raw/, e.g. "notes/cutoff.md".');
  }
  // Reject absolute paths outright
  if (userPath.startsWith("/") || userPath.startsWith("\\")) {
    throw new Error(`"${userPath}" is an absolute path. Give the path relative to wiki/ or raw/, e.g. "notes/cutoff.md".`);
  }
  // Reject null bytes (poison byte attack)
  if (userPath.includes("\0")) {
    throw new Error("The path contains a null byte. Give a plain path relative to wiki/ or raw/.");
  }
  const resolved = resolve(base, userPath);
  if (!isInsideDir(base, resolved)) {
    throw new Error(`"${userPath}" leads outside the folder it has to stay in (wiki/ or raw/). Give a path inside it, without "..".`);
  }
  return resolved;
}

// ── Markdown section utilities ────────────────────────────────────

export interface MarkdownSection {
  heading: string;  // e.g. "## Installation", or "" for frontmatter/pre-heading content
  level: number;    // 1–6, or 0 for pre-heading content
  content: string;  // heading line + body up to next same-or-higher heading
}

/** Split markdown into sections by headings.
 *  Correctly skips heading-like lines inside fenced code blocks (``` or ~~~).
 *  The leading frontmatter block (--- ... ---) is returned as the first section
 *  with heading "" and level 0. */
export function splitSections(markdown: string): MarkdownSection[] {
  const lines = markdown.split("\n");
  const sections: MarkdownSection[] = [];
  let buf: string[] = [];
  let currentHeading = "";
  let currentLevel = 0;
  let inFrontmatter = false;
  let inCodeBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    // Frontmatter: first line must be exactly "---"
    if (i === 0 && line.trim() === "---") {
      inFrontmatter = true;
      buf.push(line);
      continue;
    }
    if (inFrontmatter) {
      buf.push(line);
      if (line.trim() === "---" && i > 0) inFrontmatter = false;
      continue;
    }

    // Code fence toggle (``` or ~~~, optionally with language tag)
    if (/^(`{3,}|~{3,})/.test(line)) {
      inCodeBlock = !inCodeBlock;
      buf.push(line);
      continue;
    }

    // Only detect headings outside code blocks
    const headingMatch = !inCodeBlock && line.match(/^(#{1,6})\s+(.*)/);
    if (headingMatch) {
      sections.push({ heading: currentHeading, level: currentLevel, content: buf.join("\n") });
      buf = [line];
      currentHeading = line.trimEnd();
      currentLevel = headingMatch[1]!.length;
    } else {
      buf.push(line);
    }
  }
  if (buf.length > 0) {
    sections.push({ heading: currentHeading, level: currentLevel, content: buf.join("\n") });
  }
  return sections;
}

/** Build a TOC string from sections. Indented relative to the shallowest heading level. */
export function buildToc(sections: MarkdownSection[]): string {
  const headingSections = sections.filter(s => s.heading !== "");
  if (headingSections.length === 0) return "";
  const minLevel = Math.min(...headingSections.map(s => s.level));
  return headingSections
    .map(s => "  ".repeat(s.level - minLevel) + s.heading)
    .join("\n");
}

/** Find a section by heading text. Case-insensitive, partial match, `##` prefix optional. */
export function findSectionByHeading(sections: MarkdownSection[], query: string): MarkdownSection | undefined {
  const q = query.toLowerCase().replace(/^#{1,6}\s*/, "").trim();
  return sections.find(s =>
    s.heading.toLowerCase().replace(/^#{1,6}\s*/, "").trim().includes(q)
  );
}

// ── Wiki Class ────────────────────────────────────────────────────

export class Wiki {
  readonly config: WikiConfig;
  private readonly searchEngine: SearchEngine;
  /** Lazy cache of title→slug pairs for autoLink. Invalidated incrementally on write/delete. */
  private titleIndexCache: Array<{ title: string; slug: string }> | null = null;

  /**
   * @param root — path to config root (where .agent-wiki.yaml lives)
   * @param workspace — override workspace directory (all data: wiki/, raw/, schemas/).
   *                     If not set, falls back to: AGENT_WIKI_WORKSPACE env → config file → root.
   */
  constructor(root?: string, workspace?: string) {
    const resolvedRoot = resolve(root ?? ".");
    this.config = Wiki.loadConfig(resolvedRoot, workspace);
    this.searchEngine = new SearchEngine();
    this.searchEngine.setLoader(() => this.loadAllPages());
    this.searchEngine.setConfig(this.config.search);
    // Load persisted vector index if hybrid mode is enabled
    if (this.config.search.hybrid) {
      this.loadVectorIndex();
    }
  }

  /**
   * Forget what this instance holds in memory about the files: the search index, the title
   * list for automatic links, and the vectors. For a process that outlives one call, when
   * another process has written to the workspace (src/write-lock.ts, WriteWatch).
   */
  refreshFromDisk(): void {
    this.searchEngine.invalidate();
    this.titleIndexCache = null;
    if (this.config.search.hybrid) this.loadVectorIndex();
  }

  /**
   * The pages search indexes: every page but the generated ones (index, log, timeline,
   * evidence report, folder indexes). Those repeat what the pages say, or say what was done
   * to them; as hits they crowd out the page that holds the answer, and the length of the
   * log would shift every score.
   */
  private loadAllPages(): WikiPage[] {
    return this.listAllPages()
      .filter((p) => !isSystemPage(p))
      .map((p) => this.read(p))
      .filter((p): p is WikiPage => p !== null);
  }

  // ── Init ──────────────────────────────────────────────────────

  /**
   * Initialize a new knowledge base. Refuses one that is there already: init writes the
   * settings, the index, the log and the timeline from scratch. Files of the directory's own
   * (a project's .gitignore, schemas) are kept.
   * @param path — config root (where .agent-wiki.yaml is created)
   * @param workspace — optional separate workspace directory for all data.
   *                     If set, wiki/, raw/, schemas/ go there instead of path.
   */
  static init(path: string, workspace?: string): Wiki {
    const configRoot = resolve(path);
    const wsRoot = workspace ? resolve(workspace) : configRoot;
    const wikiDir = join(wsRoot, "wiki");
    const rawDir = join(wsRoot, "raw");
    const schemasDir = join(wsRoot, "schemas");

    const configPath = join(configRoot, ".agent-wiki.yaml");
    if (existsSync(configPath)) {
      throw new Error(`${configPath} already exists: there is a knowledge base here, and init would replace its settings. See it with agent-wiki status -w ${configRoot}; to start over, move it away first.`);
    }
    if (existsSync(wikiDir) && readdirSync(wikiDir).some((name) => !name.startsWith("."))) {
      throw new Error(`${wikiDir} already has files, and init would replace its index, log and timeline. To use this workspace from a new config, set wiki.workspace in .agent-wiki.yaml or pass --workspace; to start over, move it away first.`);
    }

    for (const dir of [configRoot, wsRoot, wikiDir, rawDir, schemasDir]) {
      mkdirSync(dir, { recursive: true });
    }

    const now = new Date().toISOString();
    const nowShort = now.replace("T", " ").slice(0, 16) + " UTC";

    // index.md
    writeFileSync(join(wikiDir, "index.md"), `---
title: Knowledge Base Index
type: index
created: "${now}"
updated: "${now}"
---

# Knowledge Base Index

## Categories

_No pages yet. Use your agent to add knowledge._

## Recent Updates

_No updates yet._
`);

    // log.md
    writeFileSync(join(wikiDir, "log.md"), `---
title: Operation Log
type: log
created: "${now}"
---

# Operation Log

| Time | Operation | Page | Summary |
|------|-----------|------|---------|
| ${nowShort} | init | — | Knowledge base initialized |
`);

    // timeline.md
    writeFileSync(join(wikiDir, "timeline.md"), `---
title: Knowledge Timeline
type: timeline
created: "${now}"
updated: "${now}"
---

# Knowledge Timeline

_Chronological view of all knowledge in this wiki._

## ${now.slice(0, 10)}

- **init** — Knowledge base created
`);

    // default config — include workspace if separate from config root
    const configData: Record<string, unknown> = {
      version: "2",
      wiki: {
        ...(workspace ? { workspace: wsRoot } : {}),
        path: "wiki/",
        raw_path: "raw/",
        schemas_path: "schemas/",
      },
      lint: {
        check_orphans: true,
        check_stale_days: 30,
        check_missing_sources: true,
        check_contradictions: true,
        check_sources: true,
        check_integrity: true,
      },
    };
    writeFileSync(join(configRoot, ".agent-wiki.yaml"), yaml.dump(configData, { lineWidth: 100 }));

    // default schemas, where the directory does not have its own
    writeDefaultSchemas(schemasDir);

    // .gitignore in workspace (if separate, also add one there). A project's own .gitignore
    // is kept and gets the lines it lacks.
    const caches = [".lint-cache.json", ".contradiction-index.json", ".source-drift-index.json", ".source-check-index.json", ".source-text-cache/", ".agent-wiki/write.lock*", ".agent-wiki/write.seq"];
    addIgnoreLines(join(configRoot, ".gitignore"), ["node_modules/", "dist/", ".env", ...caches]);
    if (workspace && wsRoot !== configRoot) {
      addIgnoreLines(join(wsRoot, ".gitignore"), ["# Agent Wiki workspace data", ...caches]);
    }

    // The workspace just made, not one AGENT_WIKI_WORKSPACE would name instead.
    return new Wiki(configRoot, wsRoot);
  }

  // ── Config ────────────────────────────────────────────────────

  /**
   * Load config from .agent-wiki.yaml.
   * 
   * Workspace resolution priority:
   *   1. Explicit `workspaceOverride` parameter (from CLI --workspace)
   *   2. `AGENT_WIKI_WORKSPACE` environment variable
   *   3. `workspace` field in .agent-wiki.yaml (absolute, or relative to config file)
   *   4. Fall back to config root itself
   *
   * All data dirs (wiki/, raw/, schemas/) resolve relative to workspace.
   */
  static loadConfig(root: string, workspaceOverride?: string): WikiConfig {
    let raw: Record<string, unknown> = {};
    const configPath = join(root, ".agent-wiki.yaml");
    const homeConfigPath = join(process.env.HOME ?? "~", ".agent-wiki.yaml");
    // #26 phase 2: project-local override file. Gitignored — site-specific
    // names (e.g., COBOL system-call extensions) belong here, never in the
    // committed `.agent-wiki.yaml`.
    const localConfigPath = join(root, ".agent-wiki.local.yaml");

    if (existsSync(configPath)) {
      raw = (yaml.load(readFileSync(configPath, "utf-8")) as Record<string, unknown>) ?? {};
    } else if (existsSync(homeConfigPath)) {
      raw = (yaml.load(readFileSync(homeConfigPath, "utf-8")) as Record<string, unknown>) ?? {};
    }

    // Local-override file is loaded INDEPENDENTLY of the main config — it
    // exists or it doesn't, regardless of which main config was found.
    let localRaw: Record<string, unknown> = {};
    if (existsSync(localConfigPath)) {
      localRaw = (yaml.load(readFileSync(localConfigPath, "utf-8")) as Record<string, unknown>) ?? {};
    }

    const wikiData = (raw.wiki ?? {}) as Record<string, string>;
    const lintData = (raw.lint ?? {}) as Record<string, unknown>;
    const securityData = (raw.security ?? {}) as Record<string, unknown>;
    const atlassianData = (raw.atlassian ?? {}) as Record<string, unknown>;
    const searchData = (raw.search ?? {}) as Record<string, unknown>;
    const autoLinkData = (raw.auto_link ?? {}) as Record<string, unknown>;
    const evidenceData = (raw.evidence ?? {}) as Record<string, unknown>;
    const fetchData = (raw.fetch ?? {}) as Record<string, unknown>;
    // Cobol section: merge committed + local. Arrays concat, scalars
    // local-overrides-committed (only systemCalleesAdditional today).
    const cobolDataMain = (raw.cobol ?? {}) as Record<string, unknown>;
    const cobolDataLocal = (localRaw.cobol ?? {}) as Record<string, unknown>;
    const systemCalleesAdditional: string[] = [
      ...(Array.isArray(cobolDataMain.systemCalleesAdditional)
        ? cobolDataMain.systemCalleesAdditional as string[] : []),
      ...(Array.isArray(cobolDataLocal.systemCalleesAdditional)
        ? cobolDataLocal.systemCalleesAdditional as string[] : []),
    ];

    // Resolve workspace directory (priority: override > env > config > root)
    let workspace: string;
    if (workspaceOverride) {
      workspace = resolve(workspaceOverride);
    } else if (process.env.AGENT_WIKI_WORKSPACE) {
      workspace = resolve(process.env.AGENT_WIKI_WORKSPACE);
    } else if (wikiData.workspace) {
      // Relative paths in config resolve against the config file's directory
      workspace = resolve(root, wikiData.workspace);
    } else {
      workspace = root;
    }

    // Ensure workspace exists
    mkdirSync(workspace, { recursive: true });

    // Resolve allowed source directories for rawAdd sourcePath.
    // Default: only the workspace itself. Config can widen to explicit dirs.
    const configuredDirs = securityData.allowed_source_dirs as string[] | undefined;
    const allowedSourceDirs: string[] = Array.isArray(configuredDirs)
      ? configuredDirs.map(d => resolve(root, d))   // relative to config root
      : [workspace];                                  // secure default

    const rawDir = join(workspace, wikiData.raw_path ?? "raw");

    return {
      configRoot: root,
      workspace,
      wikiDir: join(workspace, wikiData.path ?? "wiki"),
      rawDir,
      schemasDir: join(workspace, wikiData.schemas_path ?? "schemas"),
      lint: {
        checkOrphans: (lintData.check_orphans as boolean) ?? true,
        checkStaleDays: (lintData.check_stale_days as number) ?? 30,
        checkMissingSources: (lintData.check_missing_sources as boolean) ?? true,
        checkContradictions: (lintData.check_contradictions as boolean) ?? true,
        checkSources: (lintData.check_sources as boolean) ?? true,
        checkIntegrity: (lintData.check_integrity as boolean) ?? true,
        units: configuredUnits(lintData.units),
      },
      allowedSourceDirs,
      fetch: {
        allowPrivateNetworks: resolveBooleanFlag(
          process.env.AGENT_WIKI_FETCH_ALLOW_PRIVATE_NETWORKS,
          fetchData.allow_private_networks,
          DEFAULT_FETCH_POLICY.allowPrivateNetworks,
        ),
        maxBytes: positiveNumber(fetchData.max_bytes) ?? DEFAULT_FETCH_POLICY.maxBytes,
        timeoutMs: positiveNumber(fetchData.timeout_ms) ?? DEFAULT_FETCH_POLICY.timeoutMs,
      },
      atlassian: {
        allowedHosts: Array.isArray(atlassianData.allowed_hosts) ? atlassianData.allowed_hosts as string[] : [],
        maxPages: (atlassianData.max_pages as number) ?? 100,
        maxAttachmentSize: (atlassianData.max_attachment_size as number) ?? 10 * 1024 * 1024,
      },
      search: {
        hybrid: (searchData.hybrid as boolean) ?? DEFAULT_SEARCH_CONFIG.hybrid,
        bm25Weight: (searchData.bm25_weight as number) ?? DEFAULT_SEARCH_CONFIG.bm25Weight,
        vectorWeight: (searchData.vector_weight as number) ?? DEFAULT_SEARCH_CONFIG.vectorWeight,
        model: (searchData.model as string) ?? DEFAULT_SEARCH_CONFIG.model,
      },
      autoLink: {
        enabled: (autoLinkData.enabled as boolean) ?? true,
      },
      tools: String(process.env.AGENT_WIKI_TOOLS ?? raw.tools ?? "all").trim().toLowerCase() === "core" ? "core" : "all",
      plugins: resolvePlugins(process.env.AGENT_WIKI_PLUGINS, raw),
      evidence: {
        // Default: false. Phase 2a (warn + stamp) is the safe shipping
        // posture; flip this only after the maintainer reviews telemetry
        // (see `docs/evidence-envelope.md`). Env var override available
        // for emergency rollback or A/B without editing the config file.
        rejectUnsupportedWrites: resolveBooleanFlag(
          process.env.AGENT_WIKI_EVIDENCE_REJECT_UNSUPPORTED,
          evidenceData.reject_unsupported_writes,
          false,
        ),
      },
      cobol: {
        systemCalleesAdditional,
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════
  //  RAW LAYER — Immutable source documents
  // ═══════════════════════════════════════════════════════════════

  /** Register a raw document. Copies file to raw/ with metadata sidecar.
   *  If content is provided as string, writes it directly.
   *  If sourcePath is an existing file, copies it.
   *  Raw files are IMMUTABLE — re-adding the same path is an error. */
  rawAdd(
    filename: string,
    opts: {
      content?: string;
      sourcePath?: string;
      sourceUrl?: string;
      description?: string;
      tags?: string[];
      mimeType?: string;
      autoVersion?: boolean;
      pattern?: string;
    }
  ): RawDocument | RawDocument[] {
    // ── Directory detection: if sourcePath is a directory, import all files ──
    if (opts.sourcePath) {
      const resolvedSource = resolve(opts.sourcePath);
      this._validateSourcePath(resolvedSource, opts.sourcePath);
      if (existsSync(resolvedSource) && statSync(resolvedSource).isDirectory()) {
        return this._rawAddDirectory(filename, resolvedSource, opts);
      }
    }

    // ── Single file path ──
    return this._rawAddSingleFile(filename, opts);
  }

  /**
   * Validate that a sourcePath is within allowed directories.
   */
  private _validateSourcePath(resolvedSource: string, originalPath: string): void {
    const allowed = this.config.allowedSourceDirs.some(
      dir => isInsideDir(dir, resolvedSource, true)
    );
    if (!allowed) {
      throw new Error(
        `source_path "${originalPath}" is outside the folders files may be copied from ` +
        `(${this.config.allowedSourceDirs.join(", ")}). Copy the file into one of them, or pass its ` +
        `text as content, or add its folder to security.allowed_source_dirs in .agent-wiki.yaml.`
      );
    }
  }

  /**
   * Import all files from a directory into raw/<filename>/.
   * Preserves subdirectory structure. Optionally filters by glob pattern.
   */
  private _rawAddDirectory(
    prefix: string,
    dirPath: string,
    opts: {
      sourceUrl?: string;
      description?: string;
      tags?: string[];
      autoVersion?: boolean;
      pattern?: string;
    }
  ): RawDocument[] {
    const files = this._walkDirectory(dirPath, dirPath);

    // Filter by pattern (simple glob: *.html, *.xlsx, etc.)
    const filtered = opts.pattern
      ? files.filter(f => matchSimpleGlob(f, opts.pattern!))
      : files;

    if (filtered.length === 0) {
      throw new Error(
        `No files found in the folder "${dirPath}"` +
        (opts.pattern ? ` matching "${opts.pattern}". Check the path and the pattern.` : ". Check the path.")
      );
    }

    const docs: RawDocument[] = [];
    for (const relFile of filtered) {
      const targetFilename = join(prefix, relFile);
      const srcFile = join(dirPath, relFile);
      const doc = this._rawAddSingleFile(targetFilename, {
        sourcePath: srcFile,
        sourceUrl: opts.sourceUrl,
        description: opts.description,
        tags: opts.tags,
        autoVersion: opts.autoVersion,
      });
      docs.push(doc);
    }

    this.log("raw-add-dir", prefix, `Imported directory: ${docs.length} files into raw/${prefix}/`);
    return docs;
  }

  /**
   * Walk a directory recursively, returning relative file paths.
   */
  private _walkDirectory(dir: string, root: string): string[] {
    const result: string[] = [];
    if (!existsSync(dir)) return result;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        result.push(...this._walkDirectory(full, root));
      } else {
        result.push(relative(root, full));
      }
    }
    return result.sort();
  }

  /**
   * Add a single file to raw/. Core logic extracted from rawAdd.
   */
  private _rawAddSingleFile(
    filename: string,
    opts: {
      content?: string;
      sourcePath?: string;
      sourceUrl?: string;
      description?: string;
      tags?: string[];
      mimeType?: string;
      autoVersion?: boolean;
    }
  ): RawDocument {
    let actualFilename = filename;

    // Auto-version: if file exists and autoVersion is true, find next version
    if (opts.autoVersion && existsSync(safePath(this.config.rawDir, filename))) {
      actualFilename = this.nextVersionFilename(filename);
    }

    const rawPath = safePath(this.config.rawDir, actualFilename);
    const metaPath = rawPath + ".meta.yaml";

    // Immutability guard — never overwrite existing raw files
    if (existsSync(rawPath)) {
      throw new Error(rawExists(actualFilename));
    }

    mkdirSync(dirname(rawPath), { recursive: true });

    // Write content
    if (opts.content !== undefined) {
      writeFileSync(rawPath, opts.content);
    } else if (opts.sourcePath) {
      // Security: restrict sourcePath to allowed directories BEFORE any filesystem access
      const resolvedSource = resolve(opts.sourcePath);
      this._validateSourcePath(resolvedSource, opts.sourcePath);
      if (!existsSync(resolvedSource)) {
        throw new Error(`source_path "${opts.sourcePath}" does not exist on this machine. Check the path, or pass the text as content.`);
      }
      copyFileSync(resolvedSource, rawPath);
    } else {
      throw new Error("Nothing to add: give content (the text of the file) or source_path (a file on this machine).");
    }

    // Compute hash and size
    const buf = readFileSync(rawPath);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const size = buf.length;

    const now = new Date().toISOString();
    const doc: RawDocument = {
      path: actualFilename,
      sourceUrl: opts.sourceUrl,
      downloadedAt: now,
      sha256,
      size,
      mimeType: opts.mimeType ?? guessMime(filename),
      description: opts.description,
      tags: opts.tags,
    };

    // Write metadata sidecar
    writeFileSync(metaPath, yaml.dump(doc, { lineWidth: 100 }));

    this.log("raw-add", actualFilename, `Added raw: ${actualFilename} (${formatBytes(size)}, sha256:${sha256.slice(0, 12)}...)`);
    return doc;
  }

  /**
   * Compute the next versioned filename for auto-versioning.
   * report.xlsx → report_v2.xlsx, report_v2.xlsx → report_v3.xlsx, etc.
   */
  nextVersionFilename(filename: string): string {
    const ext = extname(filename);
    const base = filename.slice(0, filename.length - ext.length);

    // Strip existing _vN suffix to find the root name
    const vMatch = base.match(/^(.+?)(_v(\d+))?$/);
    const root = vMatch?.[1] ?? base;

    // Scan existing files to find highest version
    let maxVersion = 1; // original file counts as v1
    if (!existsSync(this.config.rawDir)) return `${root}_v2${ext}`;

    for (const file of listAllFiles(this.config.rawDir, this.config.rawDir)) {
      if (file.endsWith(".meta.yaml")) continue;
      const fExt = extname(file);
      const fBase = file.slice(0, file.length - fExt.length);
      if (fExt !== ext) continue;

      // Check if this file matches root or root_vN pattern
      if (fBase === root) {
        maxVersion = Math.max(maxVersion, 1);
      } else {
        const m = fBase.match(new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_v(\\d+)$`));
        if (m) {
          maxVersion = Math.max(maxVersion, parseInt(m[1]!, 10));
        }
      }
    }

    return `${root}_v${maxVersion + 1}${ext}`;
  }

  /**
   * Record a file that was put into raw/ without raw_ingest: write its metadata sidecar
   * from the file as it is now, so that later changes to it are noticed. Where it came
   * from is not known and is not made up.
   */
  rawRecord(relativePath: string): RawDocument {
    const fullPath = safePath(this.config.rawDir, relativePath);
    const buf = readFileSync(fullPath);
    const doc: RawDocument = {
      path: relativePath,
      downloadedAt: statSync(fullPath).mtime.toISOString(),
      sha256: createHash("sha256").update(buf).digest("hex"),
      size: buf.length,
      mimeType: guessMime(relativePath),
      description: "Found in raw/ without a record; recorded by lint as it was then. Where it came from is not known.",
    };
    writeFileSync(fullPath + ".meta.yaml", yaml.dump(doc, { lineWidth: 100 }));
    return doc;
  }

  /**
   * Write a parsed artifact under raw/parsed/. Unlike rawAdd, these are
   * idempotent — re-parsing the same source overwrites the previous output.
   * A .meta.yaml sidecar is written so lint/integrity checks pass.
   */
  rawAddParsedArtifact(relativePath: string, content: string, opts?: { mimeType?: string; description?: string; sourceSha256?: string }): void {
    const fullPath = safePath(this.config.rawDir, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf-8");

    const buf = Buffer.from(content, "utf-8");
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const doc: RawDocument = {
      path: relativePath,
      downloadedAt: new Date().toISOString(),
      sha256,
      size: buf.length,
      mimeType: opts?.mimeType ?? "application/json",
      description: opts?.description ?? "Parsed artifact generated by code_parse",
      ...(opts?.sourceSha256 ? { sourceSha256: opts.sourceSha256 } : {}),
    };
    writeFileSync(fullPath + ".meta.yaml", yaml.dump(doc, { lineWidth: 100 }));
  }

  /** The SHA-256 of the raw file a parsed artifact was parsed from, when code_parse recorded it. */
  parsedArtifactSourceSha(relativePath: string): string | undefined {
    let metaPath: string;
    try {
      metaPath = safePath(this.config.rawDir, relativePath) + ".meta.yaml";
    } catch {
      return undefined;
    }
    if (!existsSync(metaPath)) return undefined;
    try {
      const meta = yaml.load(readFileSync(metaPath, "utf-8")) as Record<string, unknown> | undefined;
      return typeof meta?.sourceSha256 === "string" && meta.sourceSha256.length > 0 ? meta.sourceSha256 : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * List all versions of a raw file, sorted by version number, with the latest marked.
   * rawVersions("report.xlsx") → { versions: [...], latest: "report_v3.xlsx" }
   */
  rawVersions(filename: string): { versions: Array<{ path: string; version: number; downloadedAt: string; size: number; sha256: string }>; latest: string | null } {
    const ext = extname(filename);
    const base = filename.slice(0, filename.length - ext.length);
    const vMatch = base.match(/^(.+?)(_v(\d+))?$/);
    const root = vMatch?.[1] ?? base;

    const versions: Array<{ path: string; version: number; downloadedAt: string; size: number; sha256: string }> = [];

    if (!existsSync(this.config.rawDir)) return { versions, latest: null };

    for (const file of listAllFiles(this.config.rawDir, this.config.rawDir)) {
      if (file.endsWith(".meta.yaml")) continue;
      const fExt = extname(file);
      const fBase = file.slice(0, file.length - fExt.length);
      if (fExt !== ext) continue;

      let version = -1;
      if (fBase === root) {
        version = 1;
      } else {
        const m = fBase.match(new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_v(\\d+)$`));
        if (m) version = parseInt(m[1]!, 10);
      }

      if (version < 0) continue;

      const metaPath = join(this.config.rawDir, file) + ".meta.yaml";
      if (existsSync(metaPath)) {
        const meta = yaml.load(readFileSync(metaPath, "utf-8")) as RawDocument;
        versions.push({ path: meta.path, version, downloadedAt: meta.downloadedAt, size: meta.size, sha256: meta.sha256 });
      } else {
        const fullPath = join(this.config.rawDir, file);
        const buf = readFileSync(fullPath);
        versions.push({
          path: file,
          version,
          downloadedAt: statSync(fullPath).mtime.toISOString(),
          size: buf.length,
          sha256: createHash("sha256").update(buf).digest("hex"),
        });
      }
    }

    versions.sort((a, b) => a.version - b.version);
    const latest = versions.length > 0 ? versions[versions.length - 1]!.path : null;
    return { versions, latest };
  }

  /** List all raw documents with metadata. */
  rawList(): RawDocument[] {
    if (!existsSync(this.config.rawDir)) return [];

    const docs: RawDocument[] = [];
    for (const file of listAllFiles(this.config.rawDir, this.config.rawDir)) {
      if (file.endsWith(".meta.yaml")) continue; // skip sidecars
      const metaPath = join(this.config.rawDir, file) + ".meta.yaml";
      if (existsSync(metaPath)) {
        const meta = yaml.load(readFileSync(metaPath, "utf-8")) as RawDocument;
        docs.push(meta);
      } else {
        // raw file without metadata — create minimal entry
        const fullPath = join(this.config.rawDir, file);
        const buf = readFileSync(fullPath);
        docs.push({
          path: file,
          downloadedAt: statSync(fullPath).mtime.toISOString(),
          sha256: createHash("sha256").update(buf).digest("hex"),
          size: buf.length,
          mimeType: guessMime(file),
        });
      }
    }
    return docs;
  }

  /** Fast count of raw files (skips YAML/meta parsing — O(readdir) only).
   *  Used by rebuildIndex where only the count is needed. */
  rawCount(): number {
    if (!existsSync(this.config.rawDir)) return 0;
    return countNonMetaFiles(this.config.rawDir);
  }

  /** Report which raw/ files are not yet referenced by any wiki page.
   *  Matches against frontmatter `sources` and inline `raw/...` body references.
   *  Parsed-artifact directory `parsed/` is excluded — those are derived, not source.
   *  URL sources are normalized (lowercased scheme+host, trailing slash stripped)
   *  before matching against each raw's `sourceUrl`. */
  rawCoverage(opts?: { limit?: number; sort?: "newest" | "oldest" | "largest"; tag?: string }): RawCoverageReport {
    const raws = this.rawList().filter(r => !r.path.startsWith("parsed/"));
    const pages = this.listAllPages();

    const referencedPaths = new Set<string>();
    const referencedUrls = new Set<string>();

    const normalizePath = (s: string): string =>
      s.trim().replace(/^\.\//, "").replace(/^raw\//, "");

    const normalizeUrl = (u: string): string => {
      try {
        const p = new URL(u.trim());
        let path = p.pathname;
        if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
        // URL ctor already lowercases protocol + host per WHATWG.
        return `${p.protocol}//${p.host}${path}${p.search}${p.hash}`;
      } catch {
        return u.trim();
      }
    };

    for (const pagePath of pages) {
      const page = this.read(pagePath);
      if (!page) continue;
      for (const src of page.sources) {
        const t = src.trim();
        if (/^https?:\/\//i.test(t)) referencedUrls.add(normalizeUrl(t));
        else referencedPaths.add(normalizePath(t));
      }
      // Body references: match raw/<path> and strip trailing punctuation
      // so "See raw/foo.pdf." captures "foo.pdf", not "foo.pdf.".
      for (const m of page.content.matchAll(/\braw\/(\S+)/g)) {
        const cleaned = m[1]!.replace(/[.,;:!?)\]`"'*]+$/, "");
        if (cleaned) referencedPaths.add(cleaned);
      }
    }

    const filtered = opts?.tag
      ? raws.filter(r => r.tags?.includes(opts.tag!))
      : raws;

    const uncovered = filtered.filter(r => {
      if (referencedPaths.has(r.path)) return false;
      if (r.sourceUrl && referencedUrls.has(normalizeUrl(r.sourceUrl))) return false;
      return true;
    });

    const sort = opts?.sort ?? "newest";
    uncovered.sort((a, b) => {
      if (sort === "largest") return b.size - a.size;
      if (sort === "oldest") return a.downloadedAt.localeCompare(b.downloadedAt);
      return b.downloadedAt.localeCompare(a.downloadedAt);
    });

    const limit = opts?.limit ?? 50;
    const totalFiltered = filtered.length;
    const uncoveredCount = uncovered.length;
    const truncated = uncoveredCount > limit;

    return {
      totalRaw: totalFiltered,
      coveredRaw: totalFiltered - uncoveredCount,
      uncoveredRaw: uncoveredCount,
      coverageRatio: totalFiltered > 0 ? (totalFiltered - uncoveredCount) / totalFiltered : 1,
      uncovered: uncovered.slice(0, limit).map(r => ({
        path: r.path,
        size: r.size,
        mimeType: r.mimeType,
        downloadedAt: r.downloadedAt,
        tags: r.tags,
        sourceUrl: r.sourceUrl,
        description: r.description,
      })),
      truncated,
    };
  }

  /** Read a raw document's content and metadata.
   *  Text/SVG/JSON/XML files return content as UTF-8 string.
   *  Document files (PDF, DOCX, XLSX, PPTX) are extracted via Node.js libraries.
   *  For PDFs, optional `pages` parameter limits extraction to specific pages (e.g. "1-5").
   *  Image files (PNG, JPEG, GIF, WEBP, etc.) return base64-encoded data for display.
   *  Other binary files return metadata only. */
  async rawRead(filename: string, opts?: { pages?: string; sheet?: string; offset?: number; limit?: number }): Promise<{
    content: string | null;
    meta: RawDocument | null;
    binary: boolean;
    note?: string;
    imageData?: { data: string; mimeType: string };
    paginationMeta?: {
      total_lines?: number; offset?: number; lines_returned?: number; truncated?: boolean; next_offset?: number | null;
      sheet_names?: string[]; total_sheets?: number; current_sheet?: string;
      total_slides?: number; total_pages?: number;
    };
  } | null> {
    const fullPath = safePath(this.config.rawDir, filename);
    if (!existsSync(fullPath)) return null;

    const metaPath = fullPath + ".meta.yaml";
    const meta = existsSync(metaPath)
      ? (yaml.load(readFileSync(metaPath, "utf-8")) as RawDocument)
      : null;

    const mime = meta?.mimeType ?? guessMime(filename);
    if (isTextMime(mime)) {
      const raw = readFileSync(fullPath, "utf-8");
      if (opts?.offset !== undefined || opts?.limit !== undefined) {
        const lines = raw.split("\n");
        const total_lines = lines.length;
        const offset = Math.max(0, opts.offset ?? 0);
        const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
        const slice = lines.slice(offset, offset + limit);
        const truncated = offset + limit < total_lines;
        return {
          content: slice.join("\n"), meta, binary: false,
          paginationMeta: { total_lines, offset, lines_returned: slice.length, truncated, next_offset: truncated ? offset + limit : null },
        };
      }
      return { content: raw, meta, binary: false };
    }

    // Document formats — extract text via Node.js libraries
    const ext = extname(filename).toLowerCase();
    const extractable = new Set([".pdf", ".docx", ".xlsx", ".pptx", ".html", ".htm"]);
    if (extractable.has(ext)) {
      try {
        if (ext === ".xlsx") {
          const result = await extractDocument(fullPath, undefined, opts?.sheet);
          const sheetNames = result.metadata?.sheetNames ?? [];
          const content = result.segments.map(s => `--- Sheet: ${s.source.sheet} ---\n${s.text}`).join("\n\n");
          return {
            content: content || "(no content)",
            meta, binary: false,
            paginationMeta: { sheet_names: sheetNames, total_sheets: sheetNames.length, current_sheet: opts?.sheet },
          };
        }
        if (ext === ".pptx") {
          const result = await extractDocument(fullPath, opts?.pages);
          const totalSlides = result.metadata?.totalSlides;
          const content = result.segments.map(s => `--- Slide ${s.source.slide} ---\n${s.text}`).join("\n\n");
          return {
            content: content || "(no content)",
            meta, binary: false,
            paginationMeta: { total_slides: totalSlides },
          };
        }
        // PDF — use extractDocument to get totalPages metadata
        if (ext === ".pdf") {
          const result = await extractDocument(fullPath, opts?.pages);
          const totalPages = result.metadata?.totalPages;
          if (result.segments.length === 0 && opts?.pages) {
            return {
              content: `(no pages matched range "${opts.pages}" — PDF has ${totalPages ?? "?"} pages)`,
              meta, binary: false,
            };
          }
          const prefix = opts?.pages ? `[Pages ${opts.pages} of ${totalPages ?? "?"}]\n` : "";
          const body = result.segments.map(s => s.text).join("\n\n");
          return {
            content: prefix + body,
            meta, binary: false,
            ...(opts?.pages ? { paginationMeta: { total_pages: totalPages } } : {}),
          };
        }
        // DOCX / HTML — flat text extraction with optional line-based pagination
        const text = await extractText(fullPath);
        if (opts?.offset !== undefined || opts?.limit !== undefined) {
          const lines = text.split("\n");
          const total_lines = lines.length;
          const offset = Math.max(0, opts.offset ?? 0);
          const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
          const slice = lines.slice(offset, offset + limit);
          const truncated = offset + limit < total_lines;
          return {
            content: slice.join("\n"), meta, binary: false,
            paginationMeta: { total_lines, offset, lines_returned: slice.length, truncated, next_offset: truncated ? offset + limit : null },
          };
        }
        return { content: text, meta, binary: false };
      } catch (e: any) {
        const stat = statSync(fullPath);
        return {
          content: null, meta, binary: true,
          note: `Text extraction failed: ${e.message}. File size: ${formatBytes(stat.size)}.`,
        };
      }
    }

    // Image files — return base64-encoded data for display (max 10MB)
    const isImage = mime.startsWith("image/") && mime !== "image/svg+xml";
    if (isImage) {
      const stat = statSync(fullPath);
      const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
      if (stat.size <= MAX_IMAGE_BYTES) {
        const data = readFileSync(fullPath).toString("base64");
        return { content: null, meta, binary: true, imageData: { data, mimeType: mime } };
      }
      return {
        content: null, meta, binary: true,
        note: `Image too large to display (${formatBytes(stat.size)}). Maximum supported size is 10 MB.`,
      };
    }

    // Other binary files — metadata only
    return { content: null, meta, binary: true };
  }

  /** Verify integrity of all raw files against their stored hashes.
   *  When a `cache` is provided, files whose mtime+size haven't changed
   *  since the last check are skipped (cache hit). Cache entries are
   *  updated in-place for misses; the caller persists the cache. */
  rawVerify(cache?: LintCache | null): Array<{ path: string; status: "ok" | "corrupted" | "missing-meta" }> {
    const results: Array<{ path: string; status: "ok" | "corrupted" | "missing-meta" }> = [];
    if (!existsSync(this.config.rawDir)) return results;

    for (const file of listAllFiles(this.config.rawDir, this.config.rawDir)) {
      if (file.endsWith(".meta.yaml")) continue;
      const fullPath = join(this.config.rawDir, file);
      const metaPath = fullPath + ".meta.yaml";

      if (!existsSync(metaPath)) {
        results.push({ path: file, status: "missing-meta" });
        continue;
      }

      // Stat both files (cheap metadata-only I/O)
      const fileStat = statSync(fullPath);
      const metaStat = statSync(metaPath);

      // Cache hit — mtime+size of both file and sidecar unchanged
      const cached = cache?.entries[file];
      if (
        cached &&
        cached.fileMtimeMs === fileStat.mtimeMs &&
        cached.fileSize === fileStat.size &&
        cached.metaMtimeMs === metaStat.mtimeMs
      ) {
        results.push({ path: file, status: cached.status });
        continue;
      }

      // Cache miss — full hash computation
      const meta = yaml.load(readFileSync(metaPath, "utf-8")) as RawDocument;
      const buf = readFileSync(fullPath);
      const actualHash = createHash("sha256").update(buf).digest("hex");
      const status = actualHash === meta.sha256 ? "ok" : "corrupted";
      results.push({ path: file, status });

      // Update cache entry in-place
      if (cache) {
        cache.entries[file] = {
          fileMtimeMs: fileStat.mtimeMs,
          fileSize: fileStat.size,
          metaMtimeMs: metaStat.mtimeMs,
          status,
        };
      }
    }
    return results;
  }

  private loadLintCache(): LintCache | null {
    const cachePath = join(this.config.workspace, ".lint-cache.json");
    if (!existsSync(cachePath)) return null;
    try {
      const raw = JSON.parse(readFileSync(cachePath, "utf-8"));
      if (raw?.version !== 1) return null;
      return raw as LintCache;
    } catch {
      return null;
    }
  }

  private saveLintCache(cache: LintCache): void {
    writeFileSync(join(this.config.workspace, ".lint-cache.json"), JSON.stringify(cache));
  }

  /**
   * Fetch a file from a URL and save it to raw/.
   * Supports arXiv smart resolution: arxiv.org/abs/XXXX → arxiv.org/pdf/XXXX.pdf
   * Returns the RawDocument metadata.
   */
  async rawFetch(
    url: string,
    opts: {
      filename?: string;
      description?: string;
      tags?: string[];
    } = {}
  ): Promise<RawDocument> {
    // ── arXiv smart URL resolution ──
    const target = fetchTarget(url);
    const resolvedUrl = target.url;
    let inferredFilename = opts.filename ?? target.filename;

    // ── Infer filename from URL if not provided ──
    if (!inferredFilename) {
      const urlObj = new URL(resolvedUrl);
      const pathParts = urlObj.pathname.split("/").filter(Boolean);
      const lastPart = pathParts[pathParts.length - 1] ?? "download";
      // Clean up query params and fragments
      inferredFilename = lastPart.split("?")[0]!.split("#")[0]!;
      // If no extension, try to add one based on content-type later
      if (!inferredFilename.includes(".")) {
        inferredFilename += ".bin";
      }
    }

    // ── Immutability guard ──
    const rawPath = safePath(this.config.rawDir, inferredFilename);
    if (existsSync(rawPath)) {
      throw new Error(rawExists(inferredFilename));
    }

    mkdirSync(dirname(rawPath), { recursive: true });

    const response = await this.download(resolvedUrl);

    // Update filename extension based on content-type if it was generic
    const contentType = response.headers.get("content-type") ?? "";
    if (inferredFilename.endsWith(".bin")) {
      const extMap: Record<string, string> = {
        // Text
        "text/html": ".html",
        "text/plain": ".txt",
        "text/markdown": ".md",
        "text/csv": ".csv",
        "text/xml": ".xml",
        "text/css": ".css",
        "text/javascript": ".js",
        // Application — documents
        "application/pdf": ".pdf",
        "application/json": ".json",
        "application/xml": ".xml",
        "application/rtf": ".rtf",
        "application/epub+zip": ".epub",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
        "application/msword": ".doc",
        "application/vnd.ms-excel": ".xls",
        "application/vnd.ms-powerpoint": ".ppt",
        // Application — archives
        "application/zip": ".zip",
        "application/gzip": ".gz",
        "application/x-tar": ".tar",
        "application/x-7z-compressed": ".7z",
        "application/x-rar-compressed": ".rar",
        // Images
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/gif": ".gif",
        "image/svg+xml": ".svg",
        "image/webp": ".webp",
        "image/avif": ".avif",
        "image/bmp": ".bmp",
        "image/tiff": ".tiff",
        // Audio
        "audio/mpeg": ".mp3",
        "audio/wav": ".wav",
        "audio/ogg": ".ogg",
        "audio/flac": ".flac",
        "audio/aac": ".aac",
        // Video
        "video/mp4": ".mp4",
        "video/webm": ".webm",
        "video/x-matroska": ".mkv",
        "video/quicktime": ".mov",
        // Data / other
        "application/wasm": ".wasm",
        "application/x-sqlite3": ".sqlite",
        "application/sql": ".sql",
        "application/x-yaml": ".yaml",
      };
      for (const [mime, ext] of Object.entries(extMap)) {
        if (contentType.includes(mime)) {
          inferredFilename = inferredFilename.replace(/\.bin$/, ext);
          break;
        }
      }
    }

    // Re-check with potentially updated filename
    const finalPath = safePath(this.config.rawDir, inferredFilename);
    if (finalPath !== rawPath && existsSync(finalPath)) {
      throw new Error(rawExists(inferredFilename));
    }

    // Stream to file, no larger than fetch.max_bytes; a partial file is not left behind.
    try {
      await writeBodyCapped(response, finalPath, this.config.fetch, resolvedUrl);
    } catch (err) {
      rmSync(finalPath, { force: true });
      throw err;
    }

    // ── Compute hash and create metadata ──
    const buf = readFileSync(finalPath);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const now = new Date().toISOString();

    const mime = contentType.split(";")[0]?.trim() || guessMime(inferredFilename);

    const doc: RawDocument = {
      path: inferredFilename,
      sourceUrl: url, // original URL, not resolved
      downloadedAt: now,
      sha256,
      size: buf.length,
      mimeType: mime,
      description: opts.description,
      tags: opts.tags,
    };

    // Write metadata sidecar
    writeFileSync(finalPath + ".meta.yaml", yaml.dump(doc, { lineWidth: 100 }));
    this.log("raw-fetch", inferredFilename,
      `Downloaded from ${url} (${formatBytes(buf.length)}, ${mime})`);

    return doc;
  }

  /** Ask for `url`, every hop checked against the fetch policy (private addresses,
   *  redirects); an answer that is no success is an error. */
  private async download(url: string): Promise<Response> {
    const { response } = await guardedFetch(url, this.config.fetch, {
      "User-Agent": `agent-wiki/${VERSION}`,
    });
    if (!response.ok) {
      throw new Error(`Download failed: ${url} answered HTTP ${response.status} ${response.statusText}. Check the URL; if the site needs a login, download the file yourself and add it with raw_ingest mode add.`);
    }
    return response;
  }

  /**
   * Fetch raw files again from where they came from: a URL (raw_fetch), a Confluence page or
   * a Jira issue. What changed upstream is added as the next version of the file
   * (`page_v2.html`), so that the pages written from the earlier version show up as drifted;
   * what did not change adds nothing. An HTML page whose text is the same is unchanged,
   * whatever its markup. Attachments are kept as first downloaded.
   *
   * @param paths raw files to fetch again, any version of each; default every file that
   *   was fetched from somewhere.
   */
  async rawRefresh(paths?: string[]): Promise<RawRefreshResult> {
    // The latest version of each chain fetched from somewhere. Attachments come with their
    // page or issue; parsed output is derived.
    const latest = new Map<string, RawDocument>();
    for (const doc of this.rawList()) {
      if (!doc.sourceUrl || !/^https?:\/\//i.test(doc.sourceUrl)) continue;
      if (doc.path.startsWith("parsed/") || /(?:^|\/)attachments\//.test(doc.path)) continue;
      const { chain, version } = rawVersionOf(doc.path);
      const have = latest.get(chain);
      if (!have || rawVersionOf(have.path).version < version) latest.set(chain, doc);
    }
    const result: RawRefreshResult = { checked: [], updated: [], unchanged: [], failed: [] };
    let selected = [...latest.values()].sort((a, b) => a.path.localeCompare(b.path));
    if (paths && paths.length > 0) {
      const wanted = [...new Set(paths.map((p) => rawVersionOf(p.trim().replace(/^raw\//, "")).chain))];
      selected = selected.filter((d) => wanted.includes(rawVersionOf(d.path).chain));
      for (const chain of wanted) {
        if (!latest.has(chain)) {
          result.failed.push({ path: chain, error: `raw/${chain} was not fetched from a URL, Confluence or Jira (or is an attachment): there is nothing to fetch it from again.` });
        }
      }
    }

    // One fetch per page or issue: a Jira issue is kept as KEY.json and KEY.md.
    const groups = new Map<string, { kind: "jira" | "confluence" | "url"; docs: RawDocument[] }>();
    for (const doc of selected) {
      const chain = rawVersionOf(doc.path).chain;
      const kind = /^jira\/([A-Z][A-Z0-9]+-\d+)\/\1\.(?:json|md)$/.test(chain) ? "jira"
        : /^confluence\/.+\.html$/.test(chain) && doc.tags?.includes("confluence") ? "confluence"
        : "url";
      const key = kind === "url" ? `url\u0000${chain}` : `${kind}\u0000${doc.sourceUrl}`;
      const group = groups.get(key) ?? { kind, docs: [] };
      group.docs.push(doc);
      groups.set(key, group);
    }

    for (const { kind, docs } of groups.values()) {
      const first = docs[0]!;
      result.checked.push(...docs.map((d) => d.path));
      let fresh: NewRawVersion[];
      try {
        if (kind === "url") {
          const next = await this.refetch(first);
          fresh = next ? [next] : [];
        } else if (kind === "jira") {
          const { jiraImport } = await import("./atlassian.js");
          // The options the issue was last imported with are those of its latest Markdown:
          // the JSON export is not written again when the issue did not change, so its
          // sidecar may hold earlier ones.
          const key = /^jira\/([A-Z][A-Z0-9]+-\d+)\//.exec(rawVersionOf(first.path).chain)![1]!;
          const markdown = latest.get(`jira/${key}/${key}.md`);
          const o = (markdown && markdown.sourceUrl === first.sourceUrl ? markdown.importOptions : undefined) ?? first.importOptions ?? {};
          // Linked issues are refreshed as files of their own, not followed from here.
          fresh = (await jiraImport(first.sourceUrl!, this.config.rawDir, this.config.atlassian, { ...o, linkDepth: 0 })).newVersions;
        } else {
          const { confluenceImport } = await import("./atlassian.js");
          fresh = (await confluenceImport(first.sourceUrl!, this.config.rawDir, this.config.atlassian, {
            recursive: false, authEnv: first.importOptions?.authEnv, tree: false,
          })).newVersions;
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        for (const d of docs) result.failed.push({ path: d.path, error });
        continue;
      }
      // Every new version the fetch wrote counts, also of a file not asked for: an issue
      // fetched for KEY.md writes KEY.json too, and a page citing that is affected as well.
      const asked = new Set(docs.map((d) => rawVersionOf(d.path).chain));
      for (const now of fresh) {
        if (!asked.has(rawVersionOf(now.path).chain)) result.checked.push(now.previous);
        result.updated.push(now);
        this.log("raw-refresh", now.path, `New version of raw/${now.previous} from ${first.sourceUrl}`);
      }
      const renewed = new Set(fresh.map((v) => rawVersionOf(v.path).chain));
      for (const d of docs) if (!renewed.has(rawVersionOf(d.path).chain)) result.unchanged.push(d.path);
    }
    return result;
  }

  /** Download a file fetched from a URL again. Its next version when the content changed,
   *  else null. */
  private async refetch(doc: RawDocument): Promise<NewRawVersion | null> {
    const url = doc.sourceUrl!;
    const response = await this.download(fetchTarget(url).url);
    const chain = rawVersionOf(doc.path).chain;
    // Downloaded outside raw/, then kept as the chain's next version or dropped.
    const tmp = join(this.config.workspace, `.raw-refresh-${process.pid}-${Date.now()}`);
    try {
      await writeBodyCapped(response, tmp, this.config.fetch, url);
      const buf = readFileSync(tmp);
      const html = /^text\/html\b/i.test(doc.mimeType ?? "") || /\.html?$/i.test(chain);
      const slot = rawSlot(this.config.rawDir, chain, buf, (a, b) =>
        a.equals(b) || (html && sameWords(htmlText(a.toString("utf-8")), htmlText(b.toString("utf-8")))));
      if (!slot || !slot.previous) return null;
      const full = safePath(this.config.rawDir, slot.path);
      if (existsSync(full)) throw new Error(rawExists(slot.path));
      writeFileSync(full, buf);
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
      const next: RawDocument = {
        path: slot.path,
        sourceUrl: url,
        downloadedAt: new Date().toISOString(),
        sha256: createHash("sha256").update(buf).digest("hex"),
        size: buf.length,
        mimeType: contentType || doc.mimeType || guessMime(chain),
        description: doc.description,
        tags: doc.tags,
      };
      writeFileSync(full + ".meta.yaml", yaml.dump(next, { lineWidth: 100 }));
      return { path: slot.path, previous: slot.previous };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  // ═══════════════════════════════════════════════════════════════
  //  ATLASSIAN — Confluence & Jira import
  // ═══════════════════════════════════════════════════════════════

  /** Import a Confluence page (and optionally all child pages) into raw/. */
  async confluenceImport(
    url: string,
    opts: { recursive?: boolean; depth?: number; authEnv?: string } = {}
  ): Promise<ConfluenceImportResult> {
    const { confluenceImport: doImport } = await import("./atlassian.js");
    const result = await doImport(url, this.config.rawDir, this.config.atlassian, opts);
    this.log(
      "confluence-import",
      `confluence/${result.tree.file}`,
      `Imported ${result.pages} page(s) from Confluence`
    );
    return result;
  }

  /** Import a Jira issue (with comments, attachments, linked issues) into raw/. */
  async jiraImport(
    url: string,
    opts: {
      includeComments?: boolean;
      includeAttachments?: boolean;
      includeLinks?: boolean;
      linkDepth?: number;
      authEnv?: string;
    } = {}
  ): Promise<JiraImportResult> {
    const { jiraImport: doImport } = await import("./atlassian.js");
    const result = await doImport(url, this.config.rawDir, this.config.atlassian, opts);
    this.log(
      "jira-import",
      result.issueKey,
      `Imported ${result.importedCount} issue(s), ${result.files.length} file(s)`
    );
    return result;
  }

  // ═══════════════════════════════════════════════════════════════
  //  WIKI LAYER — Mutable compiled knowledge
  // ═══════════════════════════════════════════════════════════════

  // ── CRUD ──────────────────────────────────────────────────────

  /** Read a wiki page. Returns null if not found. */
  read(pagePath: string): WikiPage | null {
    const fullPath = safePath(this.config.wikiDir, pagePath);
    if (!existsSync(fullPath)) {
      const withMd = fullPath.endsWith(".md") ? fullPath : fullPath + ".md";
      // withMd is derived from already-validated fullPath, so no re-check needed
      if (!existsSync(withMd)) return null;
      return this.readParsed(withMd, relative(this.config.wikiDir, withMd));
    }
    return this.readParsed(fullPath, pagePath);
  }

  /**
   * Parsed pages by file, reused while the file is unchanged. Parsing the frontmatter is
   * most of what reading a page costs, and a write reads every page again (index rebuild,
   * conflict check), so an unchanged page is parsed once per process. A file counts as
   * unchanged when its modification time, change time, size and inode are. On a file
   * system with coarse timestamps a same-size edit within the tick of the last change
   * keeps all four, so a page read within two seconds of its file's last change is never
   * reused: it is parsed again until a read comes after that window, and only that read is
   * kept for reuse (git's "racily clean" entries). Callers must not modify the pages they get.
   */
  private parsedPages = new Map<string, { stamp: string; page: WikiPage; settled: boolean }>();
  private static readonly PARSED_PAGES_MAX = 50_000;
  private static readonly RACY_MS = 2_000;

  private readParsed(file: string, pagePath: string): WikiPage {
    const st = statSync(file);
    const stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
    const hit = this.parsedPages.get(file);
    if (hit && hit.settled && hit.stamp === stamp) {
      return hit.page.path === pagePath ? hit.page : { ...hit.page, path: pagePath };
    }
    // Whether the file had been unchanged for the whole window when it was looked at: an
    // edit after this read then moves the stamp to a later tick.
    const settled = Date.now() - Math.max(st.mtimeMs, st.ctimeMs) > Wiki.RACY_MS;
    const page = this.parsePage(pagePath, readFileSync(file, "utf-8"));
    if (!hit && this.parsedPages.size >= Wiki.PARSED_PAGES_MAX) {
      this.parsedPages.delete(this.parsedPages.keys().next().value!);
    }
    this.parsedPages.set(file, { stamp, page, settled });
    return page;
  }

  /** Write (create or update) a wiki page. Content must include frontmatter.
   *  Automatically injects/updates created and updated timestamps. */
  write(
    pagePath: string,
    content: string,
    source?: string,
    opts?: {
      silent?: boolean;
      /**
       * @internal Skip the evidence-first classifier (telemetry stamp,
       * legacy flag preservation, Phase 2b reject path). The leading
       * underscore signals this is NOT part of the public surface —
       * external plugins or callers must not pass it. Reserved for
       * internal compiler operations like the one-shot migration that
       * tags pre-existing pages as `legacyUnsupported: true` — those
       * writes are state restoration, not user/agent assertions, and
       * the classifier would either re-fire telemetry or (in reject
       * mode) block migration entirely.
       */
      _bypassEvidenceClassification?: boolean;
      /**
       * Who is writing, as an OKF actor (§7), recorded in `generated.by` when the
       * content changes. Default: `agent-wiki/<version>`.
       */
      actor?: string;
    },
  ): string {
    if (opts?.actor !== undefined && !isOkfActor(opts.actor)) {
      throw new Error(`wiki_write: actor "${opts.actor}" is not an OKF actor. Use <producer>/<version> for an agent or tool, or <scheme>:<id> such as human:ana.`);
    }
    // Guard: nested */index.md paths are reserved for auto-generated directory indexes
    if (isSystemPage(pagePath) && !SYSTEM_PAGES.has(pagePath)) {
      throw new Error(`${pagePath} is generated from the pages in its folder and rewritten on every rebuild. Write to another page in that folder; it will be listed there.`);
    }

    const fullPath = safePath(this.config.wikiDir, pagePath);
    // The operation log only grows: every change and every review appends a line to it,
    // and a write would replace those lines.
    if (this.wikiKey(fullPath) === "log.md") {
      throw new Error("log.md is the operation log: agent-wiki appends a line for every change and review, and a write would replace them. Read it with wiki_read; put notes on another page.");
    }
    const dir = dirname(fullPath);
    mkdirSync(dir, { recursive: true });

    const now = new Date().toISOString();

    // Parse incoming content to inject timestamps
    const parsed = matter(content);
    // Content that came from an OKF export may carry agent-wiki's keys as x-agent-wiki-*.
    moveToNativeKeys(parsed.data as Record<string, unknown>);
    // Read existing on-disk frontmatter once — used for created-timestamp
    // preservation and for evidence-first classification (telemetry dedupe
    // and legacy-flag preservation across edits). Resilient to a corrupted
    // existing file: treat as if there's no prior frontmatter; the write
    // proceeds and overwrites the corruption rather than crashing.
    let existingFrontmatter: Record<string, unknown> | null = null;
    let existingBody: string | null = null;
    if (existsSync(fullPath)) {
      try {
        const onDisk = matter(readFileSync(fullPath, "utf-8"));
        existingFrontmatter = withNativeKeys(onDisk.data as Record<string, unknown>, pagePath);
        existingBody = onDisk.content;
      } catch {
        existingFrontmatter = null;
      }
    }

    if (!parsed.data.created) {
      const ec = existingFrontmatter?.created;
      parsed.data.created =
        ec instanceof Date ? ec.toISOString() : (ec as string) ?? now;
    }
    parsed.data.updated = now;

    // Evidence-first phase 2a: classify by sources / synthesis. System pages
    // (auto-generated index.md / log.md / timeline.md) are excluded — they're
    // synthesis by construction, not user/agent assertions.
    if (!isSystemPage(pagePath) && !opts?._bypassEvidenceClassification) {
      const sourcesCount = readSources(parsed.data.sources).length;
      // Both `synthesis: true` (new flag) and `type: synthesis` (pre-existing
      // convention used by compiler-generated pages and user-authored
      // synthesis pages) count as legitimate synthesis.
      const synthesisFlag =
        parsed.data.synthesis === true || parsed.data.type === "synthesis";
      // Look at both the on-disk frontmatter (most-recent saved state) and
      // the submitted content — internal flags like `legacyUnsupported`
      // typically come from on-disk state (preserved across edits), but
      // migration injects them via the submitted content.
      const existingHadUnsupported = existingFrontmatter?.unsupported === true;
      const isLegacy =
        parsed.data.legacyUnsupported === true ||
        existingFrontmatter?.legacyUnsupported === true;

      if (sourcesCount === 0 && !synthesisFlag) {
        if (this.config.evidence.rejectUnsupportedWrites) {
          // Phase 2b hard rejection. Legacy pages are NOT a free pass —
          // the spec treats `legacyUnsupported` as a deferral (the page
          // remains readable, but updating it requires committing to
          // grounded or synthesis). The error message differs so the
          // user knows whether they're hitting the rail on a fresh page
          // or an already-tagged legacy one. `rejectReason` lets the
          // dashboard split blocked-rate by class without parsing
          // error strings.
          appendUnsupportedWriteEvent(this.config.workspace, {
            page: pagePath,
            timestamp: now,
            agentHint: source,
            hadSynthesisFlag: false,
            rawSourcesCount: 0,
            rejected: true,
            rejectReason: isLegacy ? "legacy" : "fresh",
          });
          appendWriteEvent(this.config.workspace, "rejected", now);
          if (isLegacy) {
            throw new Error(
              `${pagePath} was not written: this workspace accepts only pages that say what they rest on, `
              + `and this page, written before that rule, still names no sources (legacyUnsupported). `
              + `Add sources: [raw/...] for the raw files it is written from, or synthesis: true if it only combines other pages. `
              + `Reading the page is unaffected.`
            );
          }
          throw new Error(
            `${pagePath} was not written: this workspace accepts only pages that say what they rest on `
            + `(evidence.reject_unsupported_writes), and it names no sources. `
            + `Add sources: [raw/...] for the raw files it is written from, or synthesis: true if it only combines other pages.`
          );
        } else if (isLegacy) {
          // Phase 2a warn mode: preserve the legacy marker, never stamp
          // `unsupported`, stay silent on the unsupported telemetry. The
          // counter still ticks so legacy edits show up in the denominator.
          parsed.data.legacyUnsupported = true;
          if (parsed.data.unsupported === true) delete parsed.data.unsupported;
          appendWriteEvent(this.config.workspace, "legacy", now);
        } else {
          parsed.data.unsupported = true;
          // Dedupe: only fire unsupported telemetry on the transition into
          // unsupported, not on subsequent edits of an already-unsupported
          // page. Phase 2b wants distinct assertions, not write counts.
          if (!existingHadUnsupported) {
            appendUnsupportedWriteEvent(this.config.workspace, {
              page: pagePath,
              timestamp: now,
              agentHint: source,
              hadSynthesisFlag: false,
              rawSourcesCount: 0,
            });
          }
          // Counter ticks on every unsupported write attempt (no dedupe) so
          // the denominator matches the actual write rate.
          appendWriteEvent(this.config.workspace, "unsupported", now);
        }
      } else {
        // Page is grounded or synthesis — clear any prior unsupported markers.
        if (parsed.data.unsupported === true) delete parsed.data.unsupported;
        if (parsed.data.legacyUnsupported === true) delete parsed.data.legacyUnsupported;
        appendWriteEvent(
          this.config.workspace,
          synthesisFlag ? "synthesis" : "grounded",
          now,
        );
      }
    }

    // Seal the raw sources this page cites: record each one's SHA-256 as of this write,
    // so lint can later tell when the ground has shifted. The map is rebuilt on every
    // write, which is what re-seals a page when it is edited. Skipped for internal
    // state-restoring writes, which must not count as the author re-reading the sources.
    if (!isSystemPage(pagePath) && !opts?._bypassEvidenceClassification) {
      const sealed = this.sourceSeals(parsed.data.sources);
      if (Object.keys(sealed).length > 0) parsed.data.sources_sha = sealed;
      else delete parsed.data.sources_sha;
      // Writing the page is the author's re-check: drift carried in from an export is settled.
      delete parsed.data[CARRIED_SOURCE_DRIFT_KEY];

      // Trust (OKF §5.2). `generated` says who made the current content and when; it moves
      // only when the content changes, so that a review recorded after it stays current
      // across a trivial edit and stops counting once the text is rewritten (§5.3). Both
      // fields are kept by the server: what the submitted frontmatter says about them is
      // not taken over, and a review is recorded with `wiki_admin` `verify`, not here.
      const prior = existingFrontmatter?.generated;
      const unchanged = existingBody !== null && sameContent(existingBody, parsed.content);
      if (unchanged) {
        if (prior !== undefined) parsed.data.generated = prior;
        else delete parsed.data.generated; // how this text was made is not known
      } else {
        // Strictly later than every review on file and than the generation it replaces,
        // whatever the clock says (an imported page may carry a future date): the
        // reviews were of the earlier text and must stop counting.
        let at = Date.parse(now);
        const earlier = [parseOkfTimestamp((prior as Record<string, unknown> | undefined)?.at)];
        for (const e of readVerified(existingFrontmatter?.verified)) {
          if (e && typeof e === "object") earlier.push(parseOkfTimestamp((e as Record<string, unknown>).at));
        }
        for (const t of earlier) if (t !== null && t >= at) at = t + 1;
        parsed.data.generated = { by: opts?.actor ?? `agent-wiki/${VERSION}`, at: new Date(at).toISOString() };
      }
      if (existingFrontmatter?.verified !== undefined) parsed.data.verified = existingFrontmatter.verified;
      else delete parsed.data.verified;
    }

    // Reconstruct content with updated frontmatter
    const finalContent = matter.stringify(parsed.content, parsed.data);
    writeFileSync(fullPath, finalContent.trimEnd() + "\n");
    this.parsedPages.delete(fullPath);

    this.searchEngine.invalidate();

    // Incrementally update the title index cache (avoid full rebuild on next autoLink)
    if (this.titleIndexCache !== null) {
      const slug = basename(pagePath, ".md");
      const title = ((parsed.data.title as string) ?? slug.replace(/-/g, " ")).trim();
      const idx = this.titleIndexCache.findIndex(c => c.slug === slug);
      if (idx !== -1) this.titleIndexCache.splice(idx, 1);
      if (title.length >= 4 && !isSystemPage(pagePath)) {
        // Insert at the correct sorted position (longest-first)
        let insertAt = this.titleIndexCache.findIndex(c => c.title.length <= title.length);
        if (insertAt === -1) insertAt = this.titleIndexCache.length;
        this.titleIndexCache.splice(insertAt, 0, { title, slug });
      }
    }

    if (!opts?.silent) {
      this.log("write", pagePath, `Wrote ${pagePath}${source ? ` (${source})` : ""}`);
    }
    return finalContent.trimEnd() + "\n";
  }

  /** Resolve page path to the correct topic subdirectory.
   *  If the path already has a subdirectory, returns as-is.
   *  Otherwise, routes based on: (1) explicit `topic` frontmatter field,
   *  (2) tag/title matching against existing nested directories (deepest match wins). */
  resolvePagePath(pagePath: string, content: string): string {
    // Already in a subdirectory? Use as-is.
    if (pagePath.includes("/")) return pagePath;

    // No existing dirs → nothing to route to
    const allDirs = this.listAllDirPaths();
    if (allDirs.length === 0) return pagePath;

    const parsed = matter(content);

    // 1. Explicit `topic` frontmatter field
    const explicitTopic = parsed.data.topic as string | undefined;
    if (explicitTopic && typeof explicitTopic === "string") {
      const normalized = explicitTopic.toLowerCase().replace(/\s+/g, "-");
      // Exact path match first (e.g. topic: "lang/js")
      if (allDirs.includes(normalized)) {
        return `${normalized}/${pagePath}`;
      }
      // Match against last segment of each dir, prefer deepest
      const match = allDirs
        .filter((d) => d.split("/").pop()!.toLowerCase() === normalized)
        .sort((a, b) => b.split("/").length - a.split("/").length)[0];
      if (match) {
        return `${match}/${pagePath}`;
      }
      // Fallback: create new directory at root
      return `${normalized}/${pagePath}`;
    }

    // 2. Match tags/title against directory names (deepest match wins)
    const classification = this.classify(content);
    const title = ((parsed.data.title as string) ?? "").toLowerCase();
    const signals = [
      ...classification.tags.map((t) => t.toLowerCase()),
      ...title.split(/[\s\-_]+/).filter(Boolean),
    ];

    // Sort dirs by depth (deepest first) so we prefer more specific matches
    const sortedDirs = [...allDirs].sort(
      (a, b) => b.split("/").length - a.split("/").length
    );

    for (const dirPath of sortedDirs) {
      const dirName = dirPath.split("/").pop()!.toLowerCase();
      if (signals.some((s) => s === dirName || s.includes(dirName) || dirName.includes(s))) {
        return `${dirPath}/${pagePath}`;
      }
    }

    return pagePath;
  }

  /** List existing topic subdirectories under wiki/ (first-level only). */
  listTopicDirs(): string[] {
    const dir = this.config.wikiDir;
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  }

  /** List all directory paths recursively under wiki/ (relative, e.g. "lang", "lang/js"). */
  listAllDirPaths(): string[] {
    const result: string[] = [];
    const walk = (dir: string, prefix: string) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
          result.push(relPath);
          walk(join(dir, entry.name), relPath);
        }
      }
    };
    walk(this.config.wikiDir, "");
    return result.sort();
  }

  /** Delete a wiki page. Returns true if it existed. */
  delete(pagePath: string): boolean {
    const fullPath = safePath(this.config.wikiDir, pagePath);
    // Guard: never delete system pages, however the path is spelled (./log.md, LOG.md).
    if (isSystemPage(pagePath) || isSystemPage(this.wikiKey(fullPath))) {
      throw new Error(`${pagePath} is generated by agent-wiki (an index, the log or the timeline) and cannot be deleted; it is rewritten from the other pages.`);
    }
    if (!existsSync(fullPath)) return false;
    unlinkSync(fullPath);
    this.parsedPages.delete(fullPath);
    this.searchEngine.invalidate();

    // Remove from title index cache
    if (this.titleIndexCache !== null) {
      const slug = basename(pagePath, ".md");
      const idx = this.titleIndexCache.findIndex(c => c.slug === slug);
      if (idx !== -1) this.titleIndexCache.splice(idx, 1);
    }

    this.log("delete", pagePath, `Deleted ${pagePath}`);
    return true;
  }

  /** List all wiki pages, optionally filtered by type or tag. */
  list(filterType?: string, filterTag?: string): string[] {
    const pages = this.listAllPages();
    if (!filterType && !filterTag) return pages;

    return pages.filter((p) => {
      const page = this.read(p);
      if (!page) return false;
      if (filterType && page.type !== filterType) return false;
      if (filterTag && !page.tags.includes(filterTag)) return false;
      return true;
    });
  }

  // ── Search ────────────────────────────────────────────────────

  /** BM25 search across all wiki pages (synchronous, pure BM25).
   *  Index is built lazily on first search and cached until invalidated by write/delete. */
  search(query: string, limit = 10): SearchResult[] {
    return this.searchEngine.search(query, limit);
  }

  /** Hybrid BM25+vector search (async).
   *  When `config.search.hybrid` is true, re-ranks BM25 candidates using vector
   *  cosine similarity. Falls back to pure BM25 if embeddings are unavailable. */
  async searchHybrid(query: string, limit = 10): Promise<SearchResult[]> {
    return this.searchEngine.searchHybrid(query, limit);
  }

  // ── Vector index persistence (hybrid search) ─────────────────

  /** Path where the vector index is persisted. */
  get vectorIndexPath(): string {
    return join(this.config.wikiDir, ".search-vectors.json");
  }

  /** Load the persisted vector index from disk into the search engine.
   *  No-op if the file doesn't exist. */
  loadVectorIndex(): void {
    const p = this.vectorIndexPath;
    if (!existsSync(p)) return;
    try {
      const raw = JSON.parse(readFileSync(p, "utf-8")) as {
        model?: string;
        vectors?: Record<string, number[]>;
      };
      if (raw.model !== this.config.search.model) return; // stale model — discard
      const map = new Map<string, number[]>();
      for (const [path, vec] of Object.entries(raw.vectors ?? {})) {
        if (Array.isArray(vec)) map.set(path, vec);
      }
      this.searchEngine.setVectors(map);
    } catch {
      // Corrupted index — ignore, will be rebuilt on next write/rebuild
    }
  }

  /** Persist the current in-memory vector index to disk. */
  saveVectorIndex(): void {
    const vectors: Record<string, number[]> = {};
    for (const [path, vec] of this.searchEngine.getVectors()) {
      vectors[path] = vec;
    }
    const p = this.vectorIndexPath;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ model: this.config.search.model, vectors }, null, 0));
  }

  /** Compute and store the embedding for a single wiki page.
   *  Intended to be called by the server after wiki_write when hybrid mode is on. */
  async updatePageVector(pagePath: string): Promise<void> {
    const page = this.read(pagePath);
    if (!page) return;
    const text = `${page.title} ${page.tags.join(" ")} ${page.content}`.slice(0, 2000);
    const embedding = await this.searchEngine.embedText(text);
    this.searchEngine.updateVector(pagePath, embedding);
    this.saveVectorIndex();
  }

  /** Remove the stored embedding for a deleted page and persist the change. */
  removePageVector(pagePath: string): void {
    this.searchEngine.removeVector(pagePath);
    this.saveVectorIndex();
  }

  /** Rebuild the full vector index for all pages (used by wiki_rebuild when hybrid is on).
   *  Returns counts of pages processed and pages that failed. When no embedding package is
   *  installed, or the model does not load, it stops at once and says why in `unavailable`. */
  async rebuildVectorIndex(): Promise<{ pagesProcessed: number; errors: number; unavailable?: string }> {
    const pages = this.listAllPages();
    let pagesProcessed = 0;
    let errors = 0;
    for (const pagePath of pages) {
      const page = this.read(pagePath);
      if (!page) continue;
      const text = `${page.title} ${page.tags.join(" ")} ${page.content}`.slice(0, 2000);
      try {
        const embedding = await this.searchEngine.embedText(text);
        this.searchEngine.updateVector(pagePath, embedding);
        pagesProcessed++;
      } catch (err) {
        // Without a package or model no page can be embedded: stop, and keep the stored vectors.
        if (err instanceof EmbeddingUnavailableError) return { pagesProcessed, errors, unavailable: err.message };
        errors++;
      }
    }
    this.saveVectorIndex();
    return { pagesProcessed, errors };
  }

  /** Return the number of pages currently in the vector index. */
  getVectorCount(): number {
    return this.searchEngine.getVectorCount();
  }

  // ── Lint — Self-checking & error detection ────────────────────

  /** Run comprehensive health checks. Pure rules, no LLM.
   *  Detects: contradictions, orphans, broken links, missing sources,
   *  stale content, structural issues, integrity problems.
   *
   *  @param applyFixes  When true, automatically fix `autoFixable` issues:
   *    - Missing frontmatter → auto-classify + inject title/type/tags
   *    - A raw file without a metadata record → record it as it is now
   *  Returns `fixed` count of pages that were automatically repaired. */
  lint(applyFixes = false): LintReport & { fixed: number; fixedPages: string[] } {
    const pages = this.listAllPages();
    const report: LintReport = {
      pagesChecked: pages.length,
      rawChecked: 0,
      issues: [],
      contradictions: [],
    };
    let fixed = 0;
    const fixedPages: string[] = [];

    // Build a map of all pages for cross-referencing
    const pageMap = new Map<string, WikiPage>();
    for (const pagePath of pages) {
      const page = this.read(pagePath);
      if (page) pageMap.set(pagePath, page);
    }

    // ── O(1) lookup indexes ──
    const pageSet = new Set(pages);
    const basenameToPages = new Map<string, string[]>();
    for (const p of pages) {
      const bn = basename(p, extname(p));
      const existing = basenameToPages.get(bn);
      if (existing) existing.push(p);
      else basenameToPages.set(bn, [p]);
    }
    // Reverse link index: slug → set of pages that link TO this slug
    const incomingLinks = new Map<string, Set<string>>();
    // Markdown links name one file by its full path; they never match by basename.
    const exactIncoming = new Map<string, Set<string>>();
    for (const [sourcePath, page] of pageMap) {
      for (const link of page.links) {
        const exact = isExactLink(link);
        const map = exact ? exactIncoming : incomingLinks;
        const key = exact ? link.slice(1) : link;
        let targets = map.get(key);
        if (!targets) { targets = new Set(); map.set(key, targets); }
        targets.add(sourcePath);
      }
    }

    for (const [pagePath, page] of pageMap) {
      // ── Missing frontmatter ──
      // index.md and log.md are exempt at every level: in an OKF bundle they are reserved
      // names (§3.1) with no frontmatter below the root (§8, §9), and adding one would
      // break that. A nested log.md stays an ordinary page everywhere else, so a wiki
      // that already has one keeps it.
      const reserved = isSystemPage(pagePath) || isOkfReservedFile(pagePath);
      if (!reserved && Object.keys(page.frontmatter).length === 0) {
        if (applyFixes) {
          // Auto-fix: derive title from filename, auto-classify type + tags
          const titleFromFilename = basename(pagePath, ".md")
            .replace(/-/g, " ")
            .replace(/\b\w/g, c => c.toUpperCase());
          const rawContent = `---\ntitle: ${titleFromFilename}\n---\n${page.content}`;
          const enriched = this.autoClassifyContent(rawContent);
          this.write(pagePath, enriched);
          fixed++;
          fixedPages.push(pagePath);
        } else {
          report.issues.push({
            severity: "warning",
            page: pagePath,
            message: "The page has no frontmatter (the block between --- lines at the top), so it has no title, type or sources.",
            suggestion: "Run lint with apply_fixes: true to add a title, type and tags, then add the raw files it is written from as sources: [raw/...].",
            autoFixable: true,
            category: "structure",
          });
        }
      }

      // ── Missing title ──
      if (!reserved && (!page.title || page.title === basename(pagePath, extname(pagePath)))) {
        report.issues.push({
          severity: "warning",
          page: pagePath,
          message: "The page has no title of its own; it is shown under its file name.",
          suggestion: "Add title: <what the page is about> to its frontmatter and write it again.",
          autoFixable: false,
          category: "structure",
        });
      }

      // ── Orphan pages ──
      if (this.config.lint.checkOrphans && !reserved) {
        const slug = basename(pagePath, extname(pagePath));
        // Full relative slug: "topic/page-name" (without .md)
        const fullSlug = pagePath.endsWith(".md") ? pagePath.slice(0, -3) : pagePath;
        const slugIncoming = incomingLinks.get(slug);
        const fullSlugIncoming = incomingLinks.get(fullSlug);
        const exactPathIncoming = exactIncoming.get(fullSlug);
        // Check that at least one *other* page links here (exclude self-links)
        const hasIncoming =
          (slugIncoming !== undefined && (slugIncoming.size > 1 || !slugIncoming.has(pagePath))) ||
          (fullSlugIncoming !== undefined && (fullSlugIncoming.size > 1 || !fullSlugIncoming.has(pagePath))) ||
          (exactPathIncoming !== undefined && (exactPathIncoming.size > 1 || !exactPathIncoming.has(pagePath)));
        if (!hasIncoming) {
          report.issues.push({
            severity: "warning",
            page: pagePath,
            message: "No other page links here, so the page is found only by search.",
            suggestion: `Link it from a related page with [[${fullSlug}]].`,
            autoFixable: false,
            category: "orphan",
          });
        }
      }

      // ── Broken links ──
      for (const link of page.links) {
        if (isExactLink(link)) {
          // A Markdown link names exactly one file: no basename fallback, no guessing.
          if (pageSet.has(link.slice(1) + ".md")) continue;
          report.issues.push({
            severity: "error",
            page: pagePath,
            message: `The link to ${link.slice(1)}.md leads to no page.`,
            suggestion: `Create ${link.slice(1)}.md, or change the link to a page that exists.`,
            autoFixable: false,
            category: "broken-link",
          });
          continue;
        }
        const linkPath = link.endsWith(".md") ? link : link + ".md";
        // O(1) direct-path check
        if (pageSet.has(linkPath) || pageSet.has(link)) continue;
        // O(1) basename check
        const bareLink = link.replace(/\.md$/, "");
        if (basenameToPages.has(link) || basenameToPages.has(bareLink)) continue;
        // BM25 "did you mean?" — search for similar page names
        const searchQuery = bareLink.replace(/-/g, " ");
        const candidates = this.search(searchQuery, 3).map(r => r.path);
        const suggestion = candidates.length > 0
          ? `If one of ${candidates.join(", ")} is meant, link that; otherwise create ${linkPath}.`
          : `Create ${linkPath}, or change the link to a page that exists.`;
        report.issues.push({
          severity: "error",
          page: pagePath,
          message: `The link [[${link}]] leads to no page.`,
          suggestion,
          autoFixable: false,
          category: "broken-link",
        });
      }

      // ── Missing sources (non-system pages) ──
      if (this.config.lint.checkMissingSources && !isSystemPage(pagePath)) {
        if (page.sources.length === 0 && page.type && page.type !== "index" && page.type !== "log" && page.type !== "timeline") {
          report.issues.push({
            severity: "info",
            page: pagePath,
            message: "The page names no sources, so nothing in it can be traced back to a raw file.",
            suggestion: "Add sources: [raw/<file>] to its frontmatter for the raw files it is written from, or synthesis: true if it only combines other pages.",
            autoFixable: false,
            category: "missing-source",
          });
        }
      }

      // ── Synthesis page integrity ──
      if (page.type === "synthesis" && page.derivedFrom) {
        for (const src of page.derivedFrom) {
          const srcPath = src.endsWith(".md") ? src : src + ".md";
          const bareSrc = src.replace(/\.md$/, "");
          const found =
            pageSet.has(srcPath) ||
            pageSet.has(src) ||
            basenameToPages.has(src) ||
            basenameToPages.has(bareSrc);
          if (!found) {
            report.issues.push({
              severity: "error",
              page: pagePath,
              message: `${src}, which this page is derived from, no longer exists.`,
              suggestion: "Check what this page took from it: rewrite or remove that part, and take it out of derived_from.",
              autoFixable: false,
              category: "integrity",
            });
          }
        }
      }

      // ── Stale content ──
      if (this.config.lint.checkStaleDays > 0) {
        try {
          const fullPath = join(this.config.wikiDir, pagePath);
          const stat = statSync(fullPath);
          const ageDays = Math.floor((Date.now() - stat.mtimeMs) / (1000 * 60 * 60 * 24));
          if (ageDays > this.config.lint.checkStaleDays) {
            report.issues.push({
              severity: "info",
              page: pagePath,
              message: `The page has not changed for ${ageDays} days.`,
              suggestion: `Check it against its sources. If it still holds, nothing needs doing; lint.check_stale_days (now ${this.config.lint.checkStaleDays}) sets when this is reported.`,
              autoFixable: false,
              category: "stale",
            });
          }
        } catch {
          // stat failed, skip
        }
      }
    }

    // ── Cross-page contradiction detection ──
    if (this.config.lint.checkContradictions) {
      // Contradictions a reconciliation page already settles are not reported again.
      const state = this.contradictionState(pageMap);
      const contradictions = state.active;
      report.contradictions = contradictions;
      if (state.reconciled.length > 0) report.reconciledContradictions = state.reconciled.length;
      if (state.truncated) {
        report.contradictionsTruncated = true;
        report.issues.push({
          severity: "warning",
          page: "index.md",
          message: `Contradiction detection stopped after ${MAX_DETECTED_CONTRADICTIONS} findings; the list is incomplete.`,
          suggestion: "This many usually means many pages state the same kind of fact about different things. Reconcile the real ones; the rest point at pages that need clearer subjects.",
          autoFixable: false,
          category: "contradiction",
        });
      }
      this.saveContradictionIndex(state);
      for (const c of contradictions) {
        report.issues.push({
          severity: c.severity,
          page: c.pageA,
          message: `Disagrees with ${c.pageB}${c.subject ? ` about "${c.subject}"` : ""} (${c.claim}): this page says "${c.excerptA}", ${c.pageB} says "${c.excerptB}".`,
          suggestion: `Check both against their sources, then settle it with wiki_admin action reconcile, page_a ${c.pageA}, page_b ${c.pageB}, and the page that is right as winner.`,
          otherPage: c.pageB,
          autoFixable: false,
          category: "contradiction",
        });
      }
    }

    // ── Source drift: cited raw sources that changed since the page was written ──
    const drift = this.saveSourceDriftIndex(this.sourceDriftState(pageMap));
    for (const [pagePath, entries] of Object.entries(drift.pages)) {
      for (const d of entries) {
        report.issues.push({
          severity: "warning",
          page: pagePath,
          message: `${d.source}, which this page cites, ${describeSourceDrift(d)}.`,
          suggestion: "Read the current source, correct the page and write it again; the write records the source as it is now.",
          autoFixable: false,
          category: "source-drift",
        });
      }
    }

    // ── Source check: what a page says against what its sources say. Turned off, the
    //    index is emptied, so that search stops reporting what it found before. ──
    {
      const checked = this.refreshSourceCheckIndex(pageMap);
      for (const [pagePath, entry] of Object.entries(checked.pages)) {
        for (const m of entry.mismatches) {
          report.issues.push({
            severity: "warning",
            page: pagePath,
            message: `Says "${m.pageSays}", but ${m.source}, which it cites, says "${m.sourceSays}" (${m.claim}).`,
            suggestion: `Read ${m.source} and correct the page. If the page is right and the source is out of date, cite the source the page's figure comes from.`,
            autoFixable: false,
            category: "source-mismatch",
          });
        }
        if (entry.notInSources.length > 0) {
          const values = entry.notInSources.map((n) => `${n.value} ("${n.pageSays}")`).join("; ");
          report.issues.push({
            severity: "info",
            page: pagePath,
            message: `States what none of its sources contains: ${values}.`,
            suggestion: "Cite the source each comes from, or correct it. A conclusion of the page's own belongs on a page marked synthesis: true.",
            autoFixable: false,
            category: "not-in-sources",
          });
        }
      }
    }

    // ── Raw file integrity (incremental — cached by mtime+size) ──
    if (this.config.lint.checkIntegrity) {
      const lintCache = this.loadLintCache() ?? { version: 1 as const, entries: {} };
      const rawResults = this.rawVerify(lintCache);
      report.rawChecked = rawResults.length;
      for (const r of rawResults) {
        if (r.status === "corrupted") {
          report.issues.push({
            severity: "error",
            page: `raw/${r.path}`,
            message: `raw/${r.path} was changed after it was added: its content no longer matches the fingerprint (SHA-256) recorded then. Pages that cite it may describe what it said before.`,
            suggestion: "Files in raw/ must not change. Put the original back (from version control, or from where it came); to keep the new content instead, add it under a new name with raw_ingest and rewrite the pages that cite it.",
            autoFixable: false,
            category: "integrity",
          });
        } else if (r.status === "missing-meta") {
          if (applyFixes) {
            this.rawRecord(r.path);
            fixed++;
            fixedPages.push(`raw/${r.path}`);
            continue;
          }
          report.issues.push({
            severity: "warning",
            page: `raw/${r.path}`,
            message: `raw/${r.path} has no record of where it came from: it was put into raw/ directly, not with raw_ingest, so its fingerprint and source were never recorded.`,
            suggestion: "Run lint with apply_fixes: true to record it as it is now, or move it out of raw/ and add it with raw_ingest to record where it came from.",
            autoFixable: true,
            category: "integrity",
          });
        }
      }
      this.saveLintCache(lintCache);
    }

    this.log("lint", "—", `Checked ${report.pagesChecked} pages + ${report.rawChecked} raw files, found ${report.issues.length} issues (${report.contradictions.length} contradictions)${fixed > 0 ? `, auto-fixed ${fixed} pages` : ""}`);
    return { ...report, fixed, fixedPages };
  }

  // ── Contradiction detection ───────────────────────────────────

  /** The unit table for the configured units, built once per configuration. */
  private units(): UnitTable {
    if (this.unitTableFor !== this.config.lint.units) {
      this.unitTableCache = unitTable(this.config.lint.units);
      this.unitTableFor = this.config.lint.units;
    }
    return this.unitTableCache!;
  }
  private unitTableCache: UnitTable | null = null;
  private unitTableFor: ConfiguredUnit[] | null = null;

  /** What the detector reads out of each page, kept while the parsed page is: read() hands
   *  out the same object until the file changes, so a write reads the claims of the pages
   *  around it from here instead of from their text. */
  private claimCache = new WeakMap<WikiPage, PageClaims & { path: string; units: UnitTable }>();

  private pageClaims(pagePath: string, page: WikiPage, units: UnitTable): PageClaims {
    const hit = this.claimCache.get(page);
    if (hit && hit.path === pagePath && hit.units === units) return hit;
    const pageTitle = page.title || basename(pagePath, ".md").replace(/[-_]/g, " ");
    const subject = pageSubject(pageTitle);
    const type = page.frontmatter.type;
    const identities = typeof type === "string" && type.trim()
      ? pageIdentities(pageTitle, page.frontmatter).map((id) => `${type.trim().toLowerCase()}\u0000${id}`)
      : [];
    const claims: PageClaims = { ...textClaims(page.content, subject, units), subject, identities };
    this.claimCache.set(page, { ...claims, path: pagePath, units });
    return claims;
  }

  /** Detect contradictions between pages.
   *
   *  Each rule groups statements by a key that holds everything two statements must share
   *  to be about the same fact, and compares the statements within a group (src/claims.ts):
   *  - date: "released in 2019" and "released in 2021", by predicate and subject (see
   *    dateClaimSubject); two ISO dates must be the same day, a year and a date the same year
   *  - number: the same sentence with a different measurement, units normalised ("2 s" and
   *    "2500 ms"), compared at the precision written ("91%" and "91.2%" agree)
   *  - version: "requires Java 17" and "requires Java 21"
   *  - negation: "supports batch mode" and "does not support batch mode", the whole rest of
   *    the sentence equal
   *  - attribute: two pages of one type with one title or alias, and different values for a
   *    frontmatter key
   *  Only pages that share a tag or link to each other are compared, and only statements
   *  about one thing: a name, a page the sentence names, or two pages about the same thing.
   *  Bounded: stops after `limit` open contradictions and says so; settled ones are sorted
   *  out here so that they do not use up the limit.
   */
  private detectContradictions(
    pageMap: Map<string, WikiPage>,
    settled: Settled,
    limit: number,
    /** Only pairs that include this page. */
    focus?: string,
  ): {
    active: Contradiction[];
    reconciled: Array<Contradiction & { resolution: string }>;
    truncated: boolean;
  } {
    type Side = { page: string; excerpt: string };
    type DateClaim = Side & { value: number; rawValue: string };
    const active: Contradiction[] = [];
    const reconciled: Array<Contradiction & { resolution: string }> = [];
    let truncated = false;

    const dateClaims = new Map<string, { label: string; subject: string; entries: DateClaim[] }>();
    const numericClaims = new Map<string, Array<Side & NumberClaim>>();
    const versionGroups = new Map<string, Array<Side & VersionClaim>>();
    const polarGroups = new Map<string, Array<Side & PolarClaim>>();
    const negated: PolarClaim[] = [];
    const identities = new Map<string, string[]>();
    const subjects = new Map<string, string>();
    const prose = new Map<string, { content: string; sentences: Sentence[] }>();
    const units = this.units();
    const push = <T>(groups: Map<string, T[]>, key: string, entry: T) => {
      const list = groups.get(key);
      if (list) list.push(entry);
      else groups.set(key, [entry]);
    };

    for (const [pagePath, page] of pageMap) {
      if (isSystemPage(pagePath)) continue;
      // A reconciliation or dispute page quotes both sides; it is not a third claim.
      if (isReconciliationPage(page) || isDisputePage(page)) continue;
      const claims = this.pageClaims(pagePath, page, units);
      subjects.set(pagePath, claims.subject);
      prose.set(pagePath, claims);
      for (const d of claims.dates) {
        const groupKey = `${d.label}\u0000${d.subject}`;
        const group = dateClaims.get(groupKey) ?? { label: d.label, subject: d.subject, entries: [] };
        group.entries.push({ page: pagePath, excerpt: d.excerpt, value: d.value, rawValue: d.rawValue });
        dateClaims.set(groupKey, group);
      }
      for (const c of claims.numbers) push(numericClaims, c.key, { ...c, page: pagePath });
      for (const c of claims.versions) push(versionGroups, c.key, { ...c, page: pagePath });
      for (const c of claims.polar.claims) push(polarGroups, c.key, { ...c, page: pagePath });
      negated.push(...claims.polar.doNegatives);
      for (const id of claims.identities) push(identities, id, pagePath);
    }
    // "Tool T supports batch mode" is read as a statement only against a negated one.
    if (negated.length > 0) {
      const index = negatedIndex(negated);
      for (const [pagePath, { content, sentences }] of prose) {
        for (const c of affirmedClaims(content, subjects.get(pagePath)!, index, sentences)) push(polarGroups, c.key, { ...c, page: pagePath });
      }
    }

    // Topic isolation: only report contradictions between related pages
    // (pages that share a tag or have a direct [[link]] between them).
    // Unrelated pages sharing a number are almost never a real contradiction.
    const related = (a: string, b: string): boolean => pagesRelated(a, pageMap.get(a)!, b, pageMap.get(b)!);
    const involves = (a: Side, b: Side): boolean => focus === undefined || a.page === focus || b.page === focus;
    // How two statements of a scoped claim compare: whether they say the same thing, and
    // whether they are made under different conditions ("On Linux", "On Windows").
    type Compare<T> = { agree: (a: T, b: T) => boolean; distinct: (a: T, b: T) => boolean };
    // A group's statements by page, the first of each scope: a page does not contradict
    // itself, and a page that states a claim under several conditions states it once under
    // each. A claim without scopes keeps the first statement of each page.
    const byPageAndScope = <T extends Side>(entries: T[], compare?: Compare<T>): Map<string, T[]> => {
      const byPage = new Map<string, T[]>();
      for (const e of entries) {
        const mine = byPage.get(e.page);
        if (!mine) byPage.set(e.page, [e]);
        else if (compare && mine.every((k) => compare.distinct(k, e))) mine.push(e);
      }
      return byPage;
    };
    // Every pair of statements from two of a group's pages that includes the focus. With a
    // comparison, only pairs in one scope that disagree, and only when neither page also
    // says what the other says in that scope: a page that gives 30 ms with a cold cache and
    // 5 ms with a warm one agrees with a page that says 30 ms.
    const pairs = function* <T extends Side>(entries: T[], compare?: Compare<T>): Generator<[T, T]> {
      const byPage = byPageAndScope(entries, compare);
      if (focus !== undefined && !byPage.has(focus)) return;
      const unique = [...byPage.values()].flat();
      const alsoSays = (page: string, other: T) =>
        byPage.get(page)!.some((k) => !compare!.distinct(k, other) && compare!.agree(k, other));
      for (let i = 0; i < unique.length; i++) {
        for (let j = i + 1; j < unique.length; j++) {
          const a = unique[i]!;
          const b = unique[j]!;
          if (a.page === b.page || !involves(a, b)) continue;
          if (compare && (compare.agree(a, b) || compare.distinct(a, b) || alsoSays(a.page, b) || alsoSays(b.page, a))) continue;
          yield [a, b];
        }
      }
    };
    // One contradiction per pair of pages, claim and subject, however many scopes they disagree in.
    const reported = new Set<string>();
    // A contradiction a reconciliation page settles does not count toward the limit:
    // settling the first ones must bring the next ones into view. `alternates` are older
    // labels of the same claim that a reconciliation page may still name.
    const add = (c: Contradiction, alternates: Array<string | undefined> = []): boolean => {
      const once = `${c.kind}\u0000${c.claim}\u0000${c.subject ?? ""}\u0000${contradictionPairKey(c.pageA, c.pageB)}`;
      if (reported.has(once)) return true;
      reported.add(once);
      for (const label of [c.claim, ...alternates]) {
        const resolution = label === undefined ? undefined : settledBy(settled, c, label);
        if (resolution) {
          reconciled.push({ ...c, claim: label!, resolution });
          return true;
        }
      }
      if (active.length >= limit) {
        truncated = true;
        return false;
      }
      active.push(c);
      return true;
    };
    const pair = (kind: NonNullable<Contradiction["kind"]>, claim: string, subject: string, a: Side, b: Side, severity: Contradiction["severity"]): Contradiction =>
      ({ claim, kind, subject, pageA: a.page, excerptA: a.excerpt, pageB: b.page, excerptB: b.excerpt, severity });
    const sameThingFor = (subject: string, named: boolean, a: Side, b: Side) =>
      sameThing(subject, named, subjects.get(a.page)!, subjects.get(b.page)!);

    dates: for (const { label, subject, entries } of dateClaims.values()) {
      for (const [a, b] of pairs(entries)) {
        if (sameDate(a.rawValue, b.rawValue) || !related(a.page, b.page)) continue;
        const severity = Math.abs(a.value - b.value) > 10 ? "error" : "warning";
        if (!add(pair("date", label.replace(/\bn\b/gi, "?"), subject, a, b, severity))) break dates;
      }
    }

    // A number is about the page it stands on, and also about the other page when the
    // sentence names it, or about a name written before it. "Startup takes 103 ms" on
    // Product 3 and "Startup takes 104 ms" on Product 4 are about two products; "YOLOv3
    // achieves 55% mAP" on a comparison page is about the YOLOv3 page.
    numbers: for (const entries of truncated ? [] : numericClaims.values()) {
      for (const [a, b] of pairs(entries, { agree: sameMeasure, distinct: scopesDiffer })) {
        const titleA = subjects.get(a.page)!;
        const titleB = subjects.get(b.page)!;
        const subject = titleA === titleB || mentionsName(b.sentence, titleA) ? titleA
          : mentionsName(a.sentence, titleB) ? titleB
          : a.name !== null && a.name === b.name ? a.name
          : null;
        if (subject === null || !related(a.page, b.page)) continue;
        const severity = Math.abs(a.value - b.value) > 10 ? "error" : "warning";
        if (!add(pair("number", a.label, subject, a, b, severity), [a.legacyLabel, b.legacyLabel])) break numbers;
      }
    }

    versions: for (const entries of truncated ? [] : versionGroups.values()) {
      for (const [a, b] of pairs(entries, { agree: (x, y) => sameVersion(x.version, y.version), distinct: scopesDiffer })) {
        if (!sameThingFor(a.subject, a.named || b.named, a, b) || !related(a.page, b.page)) continue;
        if (!add(pair("version", a.label, a.subject, a, b, "warning"))) break versions;
      }
    }

    negations: for (const entries of truncated ? [] : polarGroups.values()) {
      for (const [a, b] of pairs(entries, { agree: (x, y) => x.positive === y.positive, distinct: scopesDiffer })) {
        if (!sameThingFor(a.subject, a.named || b.named, a, b) || !related(a.page, b.page)) continue;
        if (!add(pair("negation", a.label, a.subject, a, b, "warning"))) break negations;
      }
    }

    // Two pages of one type that describe one thing, by title or alias, and give different
    // values for the same frontmatter key.
    if (!truncated) {
      const compared = new Set<string>();
      attributes: for (const [key, pages] of identities) {
        const subject = key.slice(key.indexOf("\u0000") + 1);
        for (const [a, b] of pairs(pages.map((p) => ({ page: p, excerpt: "" })))) {
          const pairKey = contradictionPairKey(a.page, b.page);
          if (compared.has(pairKey) || !related(a.page, b.page)) continue;
          compared.add(pairKey);
          const valuesA = frontmatterValues(pageMap.get(a.page)!.frontmatter);
          const valuesB = frontmatterValues(pageMap.get(b.page)!.frontmatter);
          for (const [field, va] of valuesA) {
            const vb = valuesB.get(field);
            if (vb === undefined || vb.compare === va.compare) continue;
            const c = pair("attribute", `frontmatter ${field}`, subject, { page: a.page, excerpt: `${field}: ${va.shown}` }, { page: b.page, excerpt: `${field}: ${vb.shown}` }, "warning");
            if (!add(c)) break attributes;
          }
        }
      }
    }

    return { active, reconciled, truncated };
  }

  /**
   * Bundle metadata on the root index.md that a rebuild must not lose. OKF §8.1 puts
   * `okf_version`, `title`, `description` and `license` there and requires a producer that
   * regenerates index.md to keep that frontmatter; extension keys are kept too. Returns
   * the title to write and the other kept keys as YAML lines.
   */
  private rootIndexMetadata(): { title: string; kept: string[] } {
    const fm = this.read("index.md")?.frontmatter ?? {};
    const own = new Set(["title", "type", "created", "updated"]);
    const keep: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fm)) {
      if (!own.has(key)) keep[key] = value;
    }
    const isBundleRoot = fm.okf_version !== undefined && typeof fm.title === "string" && fm.title.trim() !== "";
    const title = isBundleRoot ? yaml.dump(fm.title, { lineWidth: -1 }).trim() : "Knowledge Base Index";
    const kept = Object.keys(keep).length > 0 ? yaml.dump(keep, { lineWidth: -1 }).trimEnd().split("\n") : [];
    return { title, kept };
  }

  // ── Contradiction index + reconciliation ──────────────────────

  /**
   * Run detection, add the disputes recorded with wiki_admin action:dispute, and split the
   * result by whether a reconciliation page settles it.
   * A reconciliation page names its two pages in `reconciles` and the claims it covers in
   * `reconciled_claims`; a contradiction is settled only when both match, so a new
   * disagreement between the same two pages is still reported.
   */
  contradictionState(
    pageMap?: Map<string, WikiPage>,
    opts?: {
      /** Only contradictions between these two pages. Detection reads just the two, so
       *  the answer does not depend on how many contradictions the rest of the wiki has. */
      between?: [string, string];
      /** Only contradictions that involve this page. Detection reads it and the pages
       *  related to it (shared tag or link), and compares only pairs that include it. */
      around?: string;
      /** Most open contradictions to collect (default MAX_DETECTED_CONTRADICTIONS). */
      limit?: number;
    },
  ): {
    active: Contradiction[];
    reconciled: Array<Contradiction & { resolution: string }>;
    /** Detection stopped at the limit of open contradictions; `active` is incomplete. */
    truncated: boolean;
  } {
    const pages = pageMap ?? this.buildPageCache();
    const settled: Settled = new Map();
    for (const [pagePath, page] of pages) {
      if (!isReconciliationPage(page)) continue;
      const pair = (page.frontmatter.reconciles as unknown[]).map(String);
      const claims = page.frontmatter.reconciled_claims;
      if (pair.length !== 2 || !Array.isArray(claims)) continue;
      const key = contradictionPairKey(pair[0]!, pair[1]!);
      const byClaim = settled.get(key) ?? new Map();
      const decisions = Array.isArray(page.frontmatter.decisions)
        ? (page.frontmatter.decisions as unknown[]).filter((d): d is Record<string, unknown> => d !== null && typeof d === "object")
        : [];
      for (const claim of claims.map(String)) {
        const about = decisions.filter((d) => String(d.claim) === claim);
        const subjects = about.length > 0 ? about.map((d) => (typeof d.subject === "string" && d.subject !== "" ? d.subject : undefined)) : [undefined];
        const list = byClaim.get(claim) ?? [];
        for (const subject of subjects) list.push({ resolution: pagePath, ...(subject !== undefined ? { subject } : {}) });
        byClaim.set(claim, list);
      }
      settled.set(key, byClaim);
    }
    let scope = pages;
    const focus = opts?.between ? undefined : opts?.around;
    if (opts?.between) {
      scope = new Map();
      for (const p of opts.between) {
        const page = pages.get(p);
        if (page) scope.set(p, page);
      }
    } else if (focus !== undefined) {
      scope = new Map();
      const center = pages.get(focus);
      if (center) {
        scope.set(focus, center);
        for (const [p, page] of pages) {
          if (p !== focus && pagesRelated(focus, center, p, page)) scope.set(p, page);
        }
      }
    }
    const state = this.detectContradictions(scope, settled, opts?.limit ?? MAX_DETECTED_CONTRADICTIONS, focus);
    // Recorded disputes count like detected ones: search, worklist, export and reconcile
    // read them from here. The detector finding the same claim makes one, not two. A
    // dispute need not be between related pages, so it is looked up in all pages.
    const inScope = focus !== undefined
      ? (c: Contradiction) => c.pageA === focus || c.pageB === focus
      : (c: Contradiction) => scope.has(c.pageA) && scope.has(c.pageB);
    const seen = new Set([...state.active, ...state.reconciled].map((c) => `${contradictionPairKey(c.pageA, c.pageB)}\u0000${c.claim}`));
    for (const c of recordedDisputes(pages)) {
      if (!inScope(c)) continue;
      const pair = contradictionPairKey(c.pageA, c.pageB);
      if (seen.has(`${pair}\u0000${c.claim}`)) continue;
      seen.add(`${pair}\u0000${c.claim}`);
      const resolution = settledBy(settled, c, c.claim);
      if (resolution && decidedOn(pages.get(resolution), c)) state.reconciled.push({ ...c, resolution });
      else state.active.push(c);
    }
    return state;
  }

  private contradictionIndexCache: { mtimeMs: number; index: ContradictionIndex } | null = null;

  private saveContradictionIndex(state: { active: Contradiction[]; reconciled: unknown[] }): ContradictionIndex {
    const pages: Record<string, ContradictionIndexEntry[]> = {};
    const add = (page: string, entry: ContradictionIndexEntry) => {
      (pages[page] ??= []).push(entry);
    };
    for (const c of state.active) {
      add(c.pageA, { page: c.pageB, claim: c.claim, excerpt: c.excerptA, counterExcerpt: c.excerptB, severity: c.severity });
      add(c.pageB, { page: c.pageA, claim: c.claim, excerpt: c.excerptB, counterExcerpt: c.excerptA, severity: c.severity });
    }
    return this.writeContradictionIndex({
      version: 1,
      builtAt: new Date().toISOString(),
      pages,
      reconciled: state.reconciled.length,
    });
  }

  private writeContradictionIndex(index: ContradictionIndex): ContradictionIndex {
    const file = join(this.config.workspace, CONTRADICTION_INDEX_FILE);
    writeFileSync(file, JSON.stringify(index));
    this.contradictionIndexCache = { mtimeMs: statSync(file).mtimeMs, index };
    return index;
  }

  /**
   * After `pagePath` was written or deleted: what it now contradicts, with the persisted
   * index brought up to date for it. Pairs that do not include the page cannot have
   * changed, so only its own entries are replaced; a reconciliation or dispute page
   * changes other pairs, so writing or deleting one refreshes the whole index. Without an
   * index (no lint or rebuild yet) none is created.
   */
  contradictionsAfterChange(
    pagePath: string,
    opts?: {
      pages?: Map<string, WikiPage>;
      /** The page was a reconciliation or dispute page before the change. */
      wasDecision?: boolean;
    },
  ): Contradiction[] {
    const path = pageKey(pagePath);
    // A deleted page needs no page read at all.
    let pages = opts?.pages;
    const allPages = () => (pages ??= this.buildPageCache());
    const page = pages ? pages.get(path) : isSystemPage(path) ? undefined : this.read(path) ?? undefined;
    const index = this.contradictionIndex();
    if (opts?.wasDecision || (page !== undefined && (isReconciliationPage(page) || isDisputePage(page)))) {
      const state = this.contradictionState(allPages());
      if (index) this.saveContradictionIndex(state);
      return state.active.filter((c) => c.pageA === path || c.pageB === path);
    }
    const active = page ? this.contradictionState(allPages(), { around: path }).active : [];
    if (index) {
      const next: Record<string, ContradictionIndexEntry[]> = {};
      for (const [p, entries] of Object.entries(index.pages)) {
        if (p === path) continue;
        const kept = entries.filter((e) => e.page !== path);
        if (kept.length > 0) next[p] = kept;
      }
      for (const c of active) {
        (next[c.pageA] ??= []).push({ page: c.pageB, claim: c.claim, excerpt: c.excerptA, counterExcerpt: c.excerptB, severity: c.severity });
        (next[c.pageB] ??= []).push({ page: c.pageA, claim: c.claim, excerpt: c.excerptB, counterExcerpt: c.excerptA, severity: c.severity });
      }
      this.writeContradictionIndex({ ...index, builtAt: new Date().toISOString(), pages: next });
    }
    return active;
  }

  /** Detect contradictions and persist the page → counter-pages index. Called by lint,
   *  rebuild and reconcile. */
  refreshContradictionIndex(pageMap?: Map<string, WikiPage>): ContradictionIndex {
    return this.saveContradictionIndex(this.contradictionState(pageMap));
  }

  /**
   * The persisted index, or null when lint or rebuild has not written one. Costs one stat
   * per call and re-reads the file only when it changed; it never runs detection and
   * never reads a page.
   */
  contradictionIndex(): ContradictionIndex | null {
    const file = join(this.config.workspace, CONTRADICTION_INDEX_FILE);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      this.contradictionIndexCache = null;
      return null;
    }
    if (this.contradictionIndexCache?.mtimeMs === mtimeMs) return this.contradictionIndexCache.index;
    try {
      const raw = JSON.parse(readFileSync(file, "utf-8"));
      if (raw?.version !== 1 || typeof raw.pages !== "object" || raw.pages === null) return null;
      this.contradictionIndexCache = { mtimeMs, index: raw as ContradictionIndex };
      return this.contradictionIndexCache.index;
    } catch {
      return null;
    }
  }

  /** Open contradictions recorded for `pagePath`, from the persisted index. */
  disputesFor(pagePath: string): ContradictionIndexEntry[] {
    return this.contradictionIndex()?.pages[pageKey(pagePath)] ?? [];
  }

  // ── Source drift ──────────────────────────────────────────────

  /** SHA-256 and add time of a file under raw/, from its sidecar when there is one;
   *  otherwise the file is hashed and its mtime used. Undefined when there is no such file. */
  private rawState(rawPath: string): { sha256: string; downloadedAt: string } | undefined {
    let full: string;
    try {
      full = safePath(this.config.rawDir, rawPath);
    } catch {
      return undefined;
    }
    if (!existsSync(full)) return undefined;
    const stat = statSync(full);
    if (!stat.isFile()) return undefined;
    let sha256: string | undefined;
    let downloadedAt: string | undefined;
    const metaPath = full + ".meta.yaml";
    if (existsSync(metaPath)) {
      try {
        const meta = yaml.load(readFileSync(metaPath, "utf-8")) as Record<string, unknown> | undefined;
        if (typeof meta?.sha256 === "string" && meta.sha256.length > 0) sha256 = meta.sha256;
        const at = meta?.downloadedAt;
        downloadedAt = at instanceof Date ? at.toISOString() : typeof at === "string" ? at : undefined;
      } catch { /* fall through to the file itself */ }
    }
    return {
      sha256: sha256 ?? createHash("sha256").update(readFileSync(full)).digest("hex"),
      downloadedAt: downloadedAt ?? stat.mtime.toISOString(),
    };
  }

  private rawSha(rawPath: string): string | undefined {
    return this.rawState(rawPath)?.sha256;
  }

  /** The `sources_sha` a write would record now for these `sources`: each raw source's SHA-256. */
  sourceSeals(sources: unknown): Record<string, string> {
    const sealed: Record<string, string> = {};
    for (const src of readSources(sources)) {
      const rawPath = rawPathOfSource(src);
      const sha = rawPath === null ? undefined : this.rawSha(rawPath);
      if (sha) sealed[src] = sha;
    }
    return sealed;
  }

  /**
   * Compare every sealed page with the raw layer as it is now. A cited source has drifted
   * when its content changed, when it is gone, or when a newer version of it was added
   * after the page was last written. Pages without `sources_sha` predate sealing: their
   * baseline is unknown and they are counted, never flagged.
   */
  sourceDriftState(pageMap?: Map<string, WikiPage>): {
    pages: Record<string, SourceDriftEntry[]>;
    sealedPages: number;
    unsealedPages: number;
  } {
    const pages = pageMap ?? this.buildPageCache();
    // One pass over raw/: current SHA and add time per file, grouped by version chain.
    const current = new Map<string, { sha256: string; downloadedAt: string; version: number }>();
    const chains = new Map<string, string[]>();
    if (existsSync(this.config.rawDir)) {
      for (const file of listAllFiles(this.config.rawDir, this.config.rawDir)) {
        if (file.endsWith(".meta.yaml")) continue;
        const state = this.rawState(file);
        if (!state) continue;
        const { chain, version } = rawVersionOf(file);
        current.set(file, { ...state, version });
        const list = chains.get(chain);
        if (list) list.push(file);
        else chains.set(chain, [file]);
      }
    }

    const out: Record<string, SourceDriftEntry[]> = {};
    let sealedPages = 0;
    let unsealedPages = 0;
    for (const [pagePath, page] of pages) {
      if (isSystemPage(pagePath)) continue;
      const sealed = page.frontmatter.sources_sha;
      if (!sealed || typeof sealed !== "object" || Array.isArray(sealed)) {
        // A page that came in through an OKF import has no seal to check here, but the
        // workspace that exported it may have recorded that its evidence had moved on.
        // That finding stays in force until the page is written again.
        const carried = carriedSourceDrift(page.frontmatter);
        if (carried.length > 0) out[pagePath] = carried;
        else if (page.sources.some((src) => rawPathOfSource(src) !== null)) unsealedPages++;
        continue;
      }
      sealedPages++;
      const writtenAt = page.updated ? Date.parse(page.updated) : NaN;
      const entries: SourceDriftEntry[] = [];
      for (const [source, sealedShaRaw] of Object.entries(sealed as Record<string, unknown>)) {
        const sealedSha = String(sealedShaRaw);
        const rawPath = rawPathOfSource(source);
        if (rawPath === null) continue;
        // The cited file itself is looked up the way sealing found it, so a file the
        // scan does not list (a dot-prefixed path, say) is still seen; the scan is only
        // what version chains are built from.
        let now = current.get(rawPath);
        if (!now) {
          const direct = this.rawState(rawPath);
          if (direct) {
            now = { ...direct, version: rawVersionOf(rawPath).version };
            current.set(rawPath, now);
          }
        }
        if (!now) {
          entries.push({ source, reason: "missing", sealedSha });
          continue;
        }
        if (now.sha256 !== sealedSha) {
          entries.push({ source, reason: "changed", sealedSha, currentSha: now.sha256 });
          continue;
        }
        // Same content, but has a newer version arrived since the page was written?
        if (!Number.isFinite(writtenAt)) continue;
        let newer: { path: string; version: number } | null = null;
        for (const other of chains.get(rawVersionOf(rawPath).chain) ?? []) {
          const o = current.get(other)!;
          if (o.version <= now.version || Date.parse(o.downloadedAt) <= writtenAt) continue;
          if (!newer || o.version > newer.version) newer = { path: other, version: o.version };
        }
        if (newer) {
          entries.push({ source, reason: "superseded", sealedSha, currentSha: now.sha256, newerVersion: newer.path });
        }
      }
      if (entries.length > 0) out[pagePath] = entries;
    }
    return { pages: out, sealedPages, unsealedPages };
  }

  private sourceDriftIndexCache: { mtimeMs: number; index: SourceDriftIndex } | null = null;

  private saveSourceDriftIndex(state: {
    pages: Record<string, SourceDriftEntry[]>;
    sealedPages: number;
    unsealedPages: number;
  }): SourceDriftIndex {
    const index: SourceDriftIndex = { version: 1, builtAt: new Date().toISOString(), ...state };
    const file = join(this.config.workspace, SOURCE_DRIFT_INDEX_FILE);
    writeFileSync(file, JSON.stringify(index));
    this.sourceDriftIndexCache = { mtimeMs: statSync(file).mtimeMs, index };
    return index;
  }

  /** Check sealed pages against raw/ and persist the result. Called by lint and rebuild. */
  refreshSourceDriftIndex(pageMap?: Map<string, WikiPage>): SourceDriftIndex {
    return this.saveSourceDriftIndex(this.sourceDriftState(pageMap));
  }

  /**
   * The persisted drift index, or null when lint or rebuild has not written one. One stat
   * per call, re-read only when the file changed; never reads a page or a raw file.
   */
  sourceDriftIndex(): SourceDriftIndex | null {
    const file = join(this.config.workspace, SOURCE_DRIFT_INDEX_FILE);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      this.sourceDriftIndexCache = null;
      return null;
    }
    if (this.sourceDriftIndexCache?.mtimeMs === mtimeMs) return this.sourceDriftIndexCache.index;
    try {
      const raw = JSON.parse(readFileSync(file, "utf-8"));
      if (raw?.version !== 1 || typeof raw.pages !== "object" || raw.pages === null) return null;
      this.sourceDriftIndexCache = { mtimeMs, index: raw as SourceDriftIndex };
      return this.sourceDriftIndexCache.index;
    } catch {
      return null;
    }
  }

  // ── Source check: does a page say what its sources say? ───────

  /**
   * The text of a cited source as the check reads it, without extracting anything: a text
   * file as it is, a document (PDF, DOCX, XLSX, PPTX) from the text prepareSourceTexts
   * kept for it. Null for a URL, a file that is gone, a document with no text kept yet, or
   * a file of another kind (an image). `complete` is false when the text was cut at
   * MAX_SOURCE_TEXT.
   */
  sourceText(source: string): { text: string; complete: boolean } | null {
    const rawPath = rawPathOfSource(source);
    if (rawPath === null) return null;
    let full: string;
    try {
      full = safePath(this.config.rawDir, rawPath);
    } catch {
      return null;
    }
    let read: { text: string; complete: boolean };
    try {
      if (!statSync(full).isFile()) return null;
      if (EXTRACTED_SOURCE.has(extname(rawPath).toLowerCase())) {
        const cached = join(this.config.workspace, SOURCE_TEXT_CACHE_DIR, `${this.contentSha(full)}.txt`);
        if (!existsSync(cached)) return null;
        read = readTextPrefix(cached, MAX_SOURCE_TEXT);
        // A document with no text to extract (a scanned PDF) was not read, whatever it says.
        if (read.text.trim() === "") return null;
      } else if (isTextMime(this.rawMime(rawPath, full))) {
        read = readTextPrefix(full, MAX_SOURCE_TEXT);
      } else {
        return null;
      }
    } catch {
      return null;
    }
    // A row of a table is no sentence: read each cell as one.
    if (/\.(?:xlsx|csv)$/i.test(rawPath)) read.text = tableAsText(read.text);
    // Markup is no part of what a page says.
    else if (/\.html?$/i.test(rawPath) || this.rawMime(rawPath, full) === "text/html") read.text = htmlProse(read.text);
    return read;
  }

  /** SHA-256 of a file's bytes as they are now, not as its sidecar recorded them: text kept
   *  for a document is the text of these bytes. Remembered while size and mtime stay. */
  private contentSha(full: string): string {
    const st = statSync(full);
    const known = this.contentShas.get(full);
    if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) return known.sha;
    const sha = createHash("sha256").update(readFileSync(full)).digest("hex");
    this.contentShas.set(full, { size: st.size, mtimeMs: st.mtimeMs, sha });
    return sha;
  }
  private readonly contentShas = new Map<string, { size: number; mtimeMs: number; sha: string }>();

  /** The MIME type of a raw file: by its name, else from its sidecar (a fetched page may
   *  have no extension). */
  private rawMime(rawPath: string, full: string): string {
    const guessed = guessMime(rawPath);
    if (guessed !== "application/octet-stream" || !existsSync(full + ".meta.yaml")) return guessed;
    try {
      const meta = yaml.load(readFileSync(full + ".meta.yaml", "utf-8")) as Record<string, unknown> | undefined;
      return typeof meta?.mimeType === "string" ? meta.mimeType : guessed;
    } catch {
      return guessed;
    }
  }

  /**
   * Extract and keep the text of the documents `pages` cite, so that the source check can
   * read them where it cannot wait (lint, search). Each document is extracted once per
   * content: the text is kept under its SHA-256. With `prune`, kept texts no cited
   * document has any more are removed. A document that cannot be extracted is left
   * unchecked; this never throws.
   */
  async prepareSourceTexts(pages: Iterable<WikiPage>, opts: { prune?: boolean } = {}): Promise<void> {
    const dir = join(this.config.workspace, SOURCE_TEXT_CACHE_DIR);
    const wanted = new Set<string>();
    const done = new Set<string>();
    for (const page of pages) {
      for (const source of page.sources) {
        const rawPath = rawPathOfSource(source);
        if (rawPath === null || done.has(rawPath) || !EXTRACTED_SOURCE.has(extname(rawPath).toLowerCase())) continue;
        done.add(rawPath);
        try {
          const full = safePath(this.config.rawDir, rawPath);
          if (!existsSync(full)) continue;
          const sha = this.contentSha(full);
          wanted.add(`${sha}.txt`);
          const file = join(dir, `${sha}.txt`);
          if (existsSync(file)) continue;
          const text = await extractText(full);
          if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
            // Derived data: it ignores itself, wherever the workspace is kept.
            writeFileSync(join(dir, ".gitignore"), "*\n");
          }
          writeFileSync(file, text.length > MAX_SOURCE_TEXT ? text.slice(0, MAX_SOURCE_TEXT + 1) : text);
        } catch { /* unreadable: the source stays unchecked */ }
      }
    }
    if (opts.prune && existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (name.endsWith(".txt") && !wanted.has(name)) {
          try { unlinkSync(join(dir, name)); } catch { /* gone already */ }
        }
      }
    }
  }

  /**
   * Compare a page with the raw files it cites (src/source-check.ts). Null for a page the
   * check does not judge: a system page, a reconciliation or dispute page (it quotes both
   * sides), a page generated from code, or one that cites nothing. A page that cites a URL
   * or a source with no text kept is still compared with the sources that can be read,
   * but a figure missing from them is not reported: it may come from the one not read.
   */
  checkPageSources(pagePath: string, page: WikiPage): SourceCheckEntry | null {
    if (isSystemPage(pagePath) || isReconciliationPage(page) || isDisputePage(page)) return null;
    if (page.frontmatter.type === "code" || page.sources.length === 0) return null;
    const texts: SourceText[] = [];
    const unchecked: string[] = [];
    let complete = true;
    for (const source of page.sources) {
      const read = this.sourceText(source);
      if (!read) {
        unchecked.push(source);
        continue;
      }
      if (!read.complete) complete = false;
      texts.push({ source, text: read.text });
    }
    if (texts.length === 0) return { mismatches: [], notInSources: [], unchecked };
    const synthesis = page.frontmatter.synthesis === true || page.frontmatter.type === "synthesis";
    const units = this.units();
    const claims = this.pageClaims(pagePath, page, units);
    const found = checkAgainstSources(
      { subject: claims.subject, claims, absence: complete && unchecked.length === 0 && !synthesis },
      texts,
      units,
    );
    return { ...found, unchecked };
  }

  /** Check every page against its sources. Documents are read from the kept text only:
   *  rebuild runs prepareSourceTexts first. */
  sourceCheckState(pageMap?: Map<string, WikiPage>): Record<string, SourceCheckEntry> {
    const pages = pageMap ?? this.buildPageCache();
    const out: Record<string, SourceCheckEntry> = {};
    for (const [pagePath, page] of pages) {
      const entry = this.checkPageSources(pagePath, page);
      if (entry && (entry.mismatches.length > 0 || entry.notInSources.length > 0)) out[pageKey(pagePath)] = entry;
    }
    return out;
  }

  private sourceCheckIndexCache: { mtimeMs: number; index: SourceCheckIndex } | null = null;

  private saveSourceCheckIndex(pages: Record<string, SourceCheckEntry>): SourceCheckIndex {
    const index: SourceCheckIndex = { version: 1, builtAt: new Date().toISOString(), pages };
    const file = join(this.config.workspace, SOURCE_CHECK_INDEX_FILE);
    writeFileSync(file, JSON.stringify(index));
    this.sourceCheckIndexCache = { mtimeMs: statSync(file).mtimeMs, index };
    return index;
  }

  /** Check every page against its sources and persist the result. Called by lint, rebuild
   *  and the worklist. */
  refreshSourceCheckIndex(pageMap?: Map<string, WikiPage>): SourceCheckIndex {
    return this.saveSourceCheckIndex(this.config.lint.checkSources ? this.sourceCheckState(pageMap) : {});
  }

  /**
   * Record what the check found on one page that was just written or deleted, so that
   * search sees it at once. `entry` null (or without findings) removes the page. Without
   * an index yet, starts one: pages not in it have no findings recorded, as before.
   */
  recordSourceCheck(pagePath: string, entry: SourceCheckEntry | null): void {
    const key = pageKey(pagePath);
    const current = this.sourceCheckIndex()?.pages ?? {};
    const has = entry !== null && (entry.mismatches.length > 0 || entry.notInSources.length > 0);
    if (!has && !(key in current)) return;
    const pages = { ...current };
    if (has) pages[key] = entry!;
    else delete pages[key];
    this.saveSourceCheckIndex(pages);
  }

  /** The persisted source-check index, or null when nothing has written one. One stat per
   *  call, re-read only when the file changed. */
  sourceCheckIndex(): SourceCheckIndex | null {
    const file = join(this.config.workspace, SOURCE_CHECK_INDEX_FILE);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      this.sourceCheckIndexCache = null;
      return null;
    }
    if (this.sourceCheckIndexCache?.mtimeMs === mtimeMs) return this.sourceCheckIndexCache.index;
    try {
      const raw = JSON.parse(readFileSync(file, "utf-8"));
      if (raw?.version !== 1 || typeof raw.pages !== "object" || raw.pages === null) return null;
      this.sourceCheckIndexCache = { mtimeMs, index: raw as SourceCheckIndex };
      return this.sourceCheckIndexCache.index;
    } catch {
      return null;
    }
  }

  // ── Synthesis — Knowledge distillation ────────────────────────

  /** Get context for synthesis: reads multiple pages and returns
   *  their content for the agent to distill into a new page. */
  synthesizeContext(pagePaths: string[]): {
    pages: Array<{ path: string; title: string; content: string }>;
    suggestions: string[];
  } {
    const pages: Array<{ path: string; title: string; content: string }> = [];
    const allTags = new Set<string>();
    const allLinks = new Set<string>();

    for (const p of pagePaths) {
      const page = this.read(p) ?? this.read(p + ".md");
      if (page) {
        pages.push({ path: page.path, title: page.title, content: page.content });
        page.tags.forEach((t) => allTags.add(t));
        page.links.forEach((l) => allLinks.add(l));
      }
    }

    // Generate suggestions for the synthesis
    const suggestions: string[] = [];
    if (pages.length >= 2) {
      suggestions.push(`Combine insights from ${pages.map((p) => p.title).join(", ")}`);
      suggestions.push("Look for common themes, contradictions, and gaps");
      suggestions.push("Create cross-references using [[page-name]] syntax");
    }
    if (allTags.size > 0) {
      suggestions.push(`Suggested tags: ${[...allTags].join(", ")}`);
    }

    return { pages, suggestions };
  }

  // ── Auto-Classification ───────────────────────────────────────

  /** Auto-classify content into entity type and suggested tags.
   *  Pure heuristic — zero LLM dependency. Analyzes title, body,
   *  and structure to determine the best type and relevant tags.
   *  If frontmatter already has a type, respects it. */
  classify(content: string): { type: string; tags: string[]; confidence: number } {
    const parsed = matter(content);
    const body = parsed.content.toLowerCase();
    const title = ((parsed.data.title as string) ?? "").toLowerCase();
    const combined = title + " " + body;

    // If frontmatter already specifies type, respect it but still suggest tags
    if (parsed.data.type && typeof parsed.data.type === "string" && parsed.data.type !== "note") {
      const existingTags = Array.isArray(parsed.data.tags) ? parsed.data.tags.map(String) : [];
      const suggestedTags = existingTags.length > 0 ? existingTags : this.extractTags(combined);
      return { type: parsed.data.type, tags: suggestedTags, confidence: 1.0 };
    }

    // Score each entity type based on keyword signals
    const scores: Record<string, number> = {
      person: 0, concept: 0, event: 0, artifact: 0, code: 0,
      comparison: 0, summary: 0, "how-to": 0, synthesis: 0, note: 0,
    };

    // Person signals
    for (const w of ["born", "career", "biography", "researcher", "professor", "author",
      "founder", "role:", "affiliat", "人物", "创始人", "研究员"]) {
      if (combined.includes(w)) scores.person += 2;
    }

    // Concept signals
    for (const w of ["definition", "theory", "concept", "principle", "paradigm",
      "what is", "核心思想", "定义", "概念", "理论", "原理"]) {
      if (combined.includes(w)) scores.concept += 2;
    }

    // Event signals
    for (const w of ["happened", "occurred", "conference", "launched", "announced",
      "event", "发布会", "事件", "会议"]) {
      if (combined.includes(w)) scores.event += 2;
    }

    // Artifact signals (papers, tools, models)
    for (const w of ["paper", "论文", "tool", "library", "framework", "model",
      "version", "release", "arxiv", "github", "引用", "doi"]) {
      if (combined.includes(w)) scores.artifact += 2;
    }

    // Code signals (source code with business logic)
    for (const w of ["procedure division", "identification division", "data division",
      "working-storage", "copybook", "program-id", "perform", "evaluate",
      "cobol", "jcl", "cics", "db2", "vsam", "pic x", "pic 9",
      "function ", "def ", "class ", "import ", "module", "subroutine",
      "源代码", "程序", "代码", "子程序", "调用关系"]) {
      if (combined.includes(w)) scores.code += 2;
    }
    // Code blocks strongly suggest code type
    const codeBlockCount = (body.match(/```/g) ?? []).length / 2;
    if (codeBlockCount >= 1) scores.code += 2;
    if (codeBlockCount >= 3) scores.code += 3;

    // Comparison signals
    for (const w of ["vs", "versus", "compared", "comparison", "benchmark",
      "对比", "比较", "横评"]) {
      if (combined.includes(w)) scores.comparison += 2;
    }
    // Many table rows strongly suggest comparison
    if ((body.match(/\|/g) ?? []).length > 15) scores.comparison += 3;

    // Summary signals
    for (const w of ["summary", "overview", "timeline", "history", "evolution",
      "演进", "总结", "概述", "版本", "时间线", "回顾"]) {
      if (combined.includes(w)) scores.summary += 2;
    }

    // How-to signals
    for (const w of ["step", "guide", "tutorial", "how to", "procedure",
      "install", "setup", "步骤", "指南", "教程", "安装"]) {
      if (combined.includes(w)) scores["how-to"] += 2;
    }

    // Synthesis signals
    for (const w of ["synthesis", "derived from", "combining", "integrat",
      "综合", "提炼", "整合"]) {
      if (combined.includes(w)) scores.synthesis += 2;
    }

    // Pick the highest-scoring type
    let bestType = "note";
    let bestScore = 0;
    for (const [type, score] of Object.entries(scores)) {
      if (score > bestScore) { bestScore = score; bestType = type; }
    }

    const confidence = bestScore > 0 ? Math.min(bestScore / 10, 1.0) : 0.3;
    const tags = this.extractTags(combined);

    return { type: bestType, tags, confidence };
  }

  /**
   * Return the title→slug index used by autoLink, building it lazily.
   * Results are cached in `titleIndexCache` and updated incrementally by
   * `write()` and `delete()` — so the first call is O(n file reads) but
   * subsequent calls are O(1) even across a batch of writes.
   */
  private getTitleIndex(): Array<{ title: string; slug: string }> {
    if (this.titleIndexCache !== null) return this.titleIndexCache;
    const candidates: Array<{ title: string; slug: string }> = [];
    for (const p of this.listAllPages()) {
      if (isSystemPage(p)) continue;
      const slug = basename(p, ".md");
      try {
        const raw = readFileSync(join(this.config.wikiDir, p), "utf-8");
        const fm = matter(raw).data;
        const title = ((fm.title as string) ?? slug.replace(/-/g, " ")).trim();
        if (title.length >= 4) candidates.push({ title, slug });
      } catch { /* skip unreadable pages */ }
    }
    candidates.sort((a, b) => b.title.length - a.title.length);
    this.titleIndexCache = candidates;
    return this.titleIndexCache;
  }

  /**
   * Scan content body for mentions of existing page titles and inject `[[slug|text]]` links.
   *
   * Skipped zones (unchanged):
   *   - Fenced code blocks (``` or ~~~)
   *   - Inline code (`...`)
   *   - Existing `[[wiki links]]`
   *   - Markdown `[text](url)` links
   *   - Bare URLs (https?://...)
   *
   * Rules:
   *   - Only titles ≥ 4 chars are considered (avoids noise from short tokens)
   *   - Each page is linked at most once — first occurrence wins
   *   - Longest title wins when two candidates overlap
   *   - Self-references (same slug as `selfPath`) are excluded
   *
   * Returns `{ content, linksAdded }`. Content is unchanged when linksAdded === 0.
   */
  /** Title → its auto-link pattern. Compiling a Unicode-aware regex is the expensive part
   *  of auto-linking, so each is compiled once per process. */
  private titleRegexCache = new Map<string, RegExp>();

  private titleRegex(title: string): RegExp {
    let re = this.titleRegexCache.get(title);
    if (!re) {
      const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      re = new RegExp(`(?<![\\p{L}\\p{N}\\[])${escaped}(?![\\p{L}\\p{N}\\]])`, "giu");
      this.titleRegexCache.set(title, re);
    }
    re.lastIndex = 0;
    return re;
  }

  autoLink(content: string, selfPath: string): { content: string; linksAdded: number } {
    const parsed = matter(content);
    const body = parsed.content;

    const selfSlug = basename(selfPath, ".md");

    // Exclude self — filter from the shared (cached) index without mutating it
    const candidates = this.getTitleIndex().filter(c => c.slug !== selfSlug);

    if (candidates.length === 0) return { content, linksAdded: 0 };

    // Split body into skip zones (code, existing links, urls) and safe zones
    const SKIP_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`]*`|\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)|https?:\/\/\S+)/g;
    const segments: Array<{ text: string; skip: boolean }> = [];
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = SKIP_RE.exec(body)) !== null) {
      if (m.index > last) segments.push({ text: body.slice(last, m.index), skip: false });
      segments.push({ text: m[0], skip: true });
      last = m.index + m[0].length;
    }
    if (last < body.length) segments.push({ text: body.slice(last), skip: false });

    const linked = new Set<string>();
    let linksAdded = 0;

    // Most titles do not occur in the text at all; a substring test says so without
    // compiling a regex for each. Lower case, then upper, puts every letter that the
    // regex's case folding matches in one form ("ſ", "s" and "S"; "K", "k" and "K"), one
    // occurrence mixing them included.
    const fold = (s: string) => s.toLowerCase().toUpperCase();
    const folded = candidates.map((c) => fold(c.title));

    interface SegMatch { start: number; end: number; matchText: string; slug: string }

    const newSegments = segments.map(seg => {
      if (seg.skip) return seg.text;
      const text = seg.text;
      const foldedText = fold(text);

      // Collect every candidate occurrence in this segment
      const allMatches: SegMatch[] = [];
      for (let i = 0; i < candidates.length; i++) {
        const { title, slug } = candidates[i]!;
        if (linked.has(slug)) continue;
        if (!foldedText.includes(folded[i]!)) continue;
        const re = this.titleRegex(title);
        let m2: RegExpExecArray | null;
        while ((m2 = re.exec(text)) !== null) {
          allMatches.push({ start: m2.index, end: m2.index + m2[0].length, matchText: m2[0], slug });
        }
      }

      if (allMatches.length === 0) return text;

      // Sort by position asc, then by match length desc (longer wins at same start)
      allMatches.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

      // Greedy selection: non-overlapping, one link per slug
      const selected: SegMatch[] = [];
      let lastEnd = 0;
      const usedSlugs = new Set<string>();
      for (const m2 of allMatches) {
        if (m2.start < lastEnd) continue;           // overlaps a previous match
        if (usedSlugs.has(m2.slug)) continue;       // slug already linked in this segment
        // (slugs in linked were pre-filtered when building allMatches above)
        selected.push(m2);
        lastEnd = m2.end;
        usedSlugs.add(m2.slug);
      }

      if (selected.length === 0) return text;

      // Apply replacements right-to-left (preserves earlier positions)
      let result = text;
      for (const m2 of [...selected].reverse()) {
        linked.add(m2.slug);
        linksAdded++;
        result = result.slice(0, m2.start) + `[[${m2.slug}|${m2.matchText}]]` + result.slice(m2.end);
      }
      return result;
    });

    if (linksAdded === 0) return { content, linksAdded: 0 };

    const newBody = newSegments.join("");
    return { content: matter.stringify(newBody, parsed.data), linksAdded };
  }

  /** Auto-classify and inject type/tags into content if missing.
   *  Returns the enriched content string. */
  autoClassifyContent(content: string): string {
    const parsed = matter(content);

    // Only auto-classify if type is missing or is generic "note"
    if (parsed.data.type && parsed.data.type !== "note") return content;

    const classification = this.classify(content);

    if (!parsed.data.type || parsed.data.type === "note") {
      parsed.data.type = classification.type;
    }

    // Merge tags: keep existing + add new suggestions (deduplicated)
    const existingTags = Array.isArray(parsed.data.tags) ? parsed.data.tags.map(String) : [];
    const merged = [...new Set([...existingTags, ...classification.tags])];
    if (merged.length > 0) parsed.data.tags = merged;

    return matter.stringify(parsed.content, parsed.data);
  }

  /** Extract relevant tags from text using keyword matching. */
  private extractTags(text: string): string[] {
    const knownTags: Record<string, string> = {
      "yolo": "yolo", "object detection": "object-detection", "目标检测": "object-detection",
      "computer vision": "computer-vision", "计算机视觉": "computer-vision",
      "deep learning": "deep-learning", "深度学习": "deep-learning",
      "machine learning": "machine-learning", "机器学习": "machine-learning",
      "transformer": "transformer", "attention": "attention-mechanism",
      "cnn": "cnn", "卷积": "cnn", "real-time": "real-time", "实时": "real-time",
      "python": "python", "pytorch": "pytorch", "tensorflow": "tensorflow",
      "arxiv": "academic", "论文": "academic", "paper": "academic",
      "benchmark": "benchmark", "基准": "benchmark",
      "neural network": "neural-network", "神经网络": "neural-network",
      "nlp": "nlp", "自然语言": "nlp", "language model": "llm", "大模型": "llm",
      "gan": "gan", "diffusion": "diffusion", "stable diffusion": "stable-diffusion",
      "reinforcement learning": "reinforcement-learning", "强化学习": "reinforcement-learning",
      "autonomous driving": "autonomous-driving", "自动驾驶": "autonomous-driving",
      "segmentation": "segmentation", "分割": "segmentation",
      "detection": "detection", "检测": "detection",
      "classification": "classification", "分类": "classification",
      "training": "training", "inference": "inference", "推理": "inference",
      "edge deploy": "edge-deployment", "边缘部署": "edge-deployment",
      "anchor": "anchor", "backbone": "backbone", "fpn": "feature-pyramid",
      "docker": "docker", "kubernetes": "kubernetes",
      "api": "api", "rest": "rest-api", "mcp": "mcp",
    };

    const tags = new Set<string>();
    const lower = text.toLowerCase();
    for (const [keyword, tag] of Object.entries(knownTags)) {
      if (lower.includes(keyword)) tags.add(tag);
    }
    return [...tags];
  }

  // ── Schemas ───────────────────────────────────────────────────

  /** List available entity type schemas. */
  schemas(): Array<{ name: string; description: string; template: string }> {
    const dir = this.config.schemasDir;
    if (!existsSync(dir)) return [];

    const result: Array<{ name: string; description: string; template: string }> = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      const content = readFileSync(join(dir, file), "utf-8");
      const parsed = matter(content);
      result.push({
        name: basename(file, ".md"),
        description: (parsed.data.description as string) ?? "",
        template: content,
      });
    }
    return result;
  }

  // ── Log ───────────────────────────────────────────────────────

  /** Get operation log entries. */
  getLog(limit = 20): Array<{ time: string; operation: string; page: string; summary: string }> {
    const logPath = join(this.config.wikiDir, "log.md");
    if (!existsSync(logPath)) return [];

    const content = readFileSync(logPath, "utf-8");
    const lines = content.split("\n").filter((l) => l.startsWith("|") && !l.startsWith("| Time") && !l.startsWith("|---"));
    const entries: Array<{ time: string; operation: string; page: string; summary: string }> = [];

    for (const line of lines) {
      const cols = line.split("|").map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 4) {
        entries.push({ time: cols[0]!, operation: cols[1]!, page: cols[2]!, summary: cols[3]! });
      } else if (cols.length >= 3) {
        entries.push({ time: cols[0]!, operation: cols[1]!, page: "—", summary: cols[2]! });
      }
    }

    return entries.slice(-limit);
  }

  // ── Index rebuild ─────────────────────────────────────────────

  /** Rebuild index.md from all pages.
   *  If topic subdirectories exist, generates per-topic sub-indexes and
   *  a top-level hub. Otherwise falls back to flat type-based grouping. */
  /** Build a page cache to avoid reading each page multiple times during rebuild. */
  buildPageCache(): Map<string, WikiPage> {
    const pages = this.listAllPages().filter((p) => !isSystemPage(p));
    const cache = new Map<string, WikiPage>();
    for (const pagePath of pages) {
      const page = this.read(pagePath);
      if (page) cache.set(pagePath, page);
    }
    return cache;
  }

  rebuildIndex(pageCache?: Map<string, WikiPage>): void {
    // Single listAllPages() call — reused for both content pages and stale sub-index cleanup
    const allPages = pageCache
      ? [...pageCache.keys(), ...this.listAllPages().filter((p) => isSystemPage(p))]
      : this.listAllPages();
    const pages = allPages.filter((p) => !isSystemPage(p));
    let rawCount = 0;
    try {
      rawCount = this.rawCount();
    } catch { /* no raw dir */ }

    // Collect existing sub-indexes before rebuild so we can remove stale ones
    // (uses allPages from above — no extra listAllPages() traversal)
    const existingSubIndexes = allPages
      .filter((p) => p !== "index.md" && p.endsWith("/index.md"));

    // Compute the set of sub-indexes that should exist based on current pages
    const expectedSubIndexes = new Set<string>();
    for (const pagePath of pages) {
      const parts = pagePath.split("/");
      for (let i = 1; i < parts.length; i++) {
        expectedSubIndexes.add(parts.slice(0, i).join("/") + "/index.md");
      }
    }

    // Remove stale sub-indexes (and empty parent dirs)
    for (const staleIndex of existingSubIndexes) {
      if (!expectedSubIndexes.has(staleIndex)) {
        const fullPath = join(this.config.wikiDir, staleIndex);
        if (existsSync(fullPath)) unlinkSync(fullPath);
        // Clean up empty parent directories up to wiki root
        let dir = dirname(fullPath);
        const wikiRoot = resolve(this.config.wikiDir);
        while (dir !== wikiRoot && dir.startsWith(wikiRoot)) {
          try {
            rmdirSync(dir); // only succeeds if empty
            dir = dirname(dir);
          } catch {
            break; // not empty, stop
          }
        }
      }
    }

    // Partition pages into topic dirs vs root-level
    const topicPages: Record<string, string[]> = {};  // topic -> page paths
    const rootPages: string[] = [];

    for (const pagePath of pages) {
      const parts = pagePath.split("/");
      if (parts.length >= 2) {
        const topic = parts[0]!;
        if (!topicPages[topic]) topicPages[topic] = [];
        topicPages[topic]!.push(pagePath);
      } else {
        rootPages.push(pagePath);
      }
    }

    const hasTopics = Object.keys(topicPages).length > 0;
    const now = new Date().toISOString();
    const rootMeta = this.rootIndexMetadata();

    if (hasTopics) {
      // ── Build per-topic sub-indexes ──
      for (const [topic, tPages] of Object.entries(topicPages)) {
        this.rebuildTopicIndex(topic, tPages, now, pageCache);
      }

      // ── Build top-level hub index ──
      const topicCount = Object.keys(topicPages).length;
      let lines = [
        "---",
        `title: ${rootMeta.title}`,
        "type: index",
        `created: "${this.read("index.md")?.created ?? now}"`,
        `updated: "${now}"`,
        ...rootMeta.kept,
        "---",
        "",
        "# Knowledge Base Index",
        "",
        `**${pages.length} pages** across **${topicCount} topics** | **${rawCount} raw sources**`,
        "",
        "## Topics",
        "",
      ];

      const sortedTopics = Object.keys(topicPages).sort();
      for (const topic of sortedTopics) {
        const count = topicPages[topic]!.length;
        // Try to read topic sub-index title for a description
        const subIndex = this.read(`${topic}/index.md`);
        const desc = subIndex?.frontmatter?.description as string | undefined;
        const suffix = desc ? ` — ${desc}` : "";
        lines.push(`- [[${topic}/index]] — ${topic} (${count} pages)${suffix}`);
      }
      lines.push("");

      // Root-level pages (not in any topic dir)
      if (rootPages.length > 0) {
        const categories: Record<string, string[]> = {};
        for (const pagePath of rootPages) {
          const page = pageCache?.get(pagePath) ?? this.read(pagePath);
          if (!page) continue;
          const type = page.type ?? "uncategorized";
          if (!categories[type]) categories[type] = [];
          const slug = basename(pagePath, extname(pagePath));
          const updated = page.updated ? ` _(${page.updated.slice(0, 10)})_` : "";
          categories[type]!.push(`- [[${slug}]] — ${page.title}${updated}`);
        }
        for (const type of Object.keys(categories).sort()) {
          const label = type.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
          lines.push(`## ${label} (${categories[type]!.length})`, "");
          lines.push(...categories[type]!, "");
        }
      }

      lines.push("---", "", `_Last rebuilt: ${now.replace("T", " ").slice(0, 16)} UTC_`, "");
      writeFileSync(join(this.config.wikiDir, "index.md"), lines.join("\n"));
    } else {
      // ── Flat mode: group by type (backward compatible) ──
      const categories: Record<string, string[]> = {};
      for (const pagePath of pages) {
        const page = pageCache?.get(pagePath) ?? this.read(pagePath);
        if (!page) continue;
        const type = page.type ?? "uncategorized";
        if (!categories[type]) categories[type] = [];
        const slug = basename(pagePath, extname(pagePath));
        const updated = page.updated ? ` _(${page.updated.slice(0, 10)})_` : "";
        categories[type]!.push(`- [[${slug}]] — ${page.title}${updated}`);
      }

      let lines = [
        "---",
        `title: ${rootMeta.title}`,
        "type: index",
        `created: "${this.read("index.md")?.created ?? now}"`,
        `updated: "${now}"`,
        ...rootMeta.kept,
        "---",
        "",
        "# Knowledge Base Index",
        "",
        `**${pages.length} pages** across **${Object.keys(categories).length} categories** | **${rawCount} raw sources**`,
        "",
      ];

      const sortedTypes = Object.keys(categories).sort();
      if (sortedTypes.length > 0) {
        for (const type of sortedTypes) {
          const label = type.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
          lines.push(`## ${label} (${categories[type]!.length})`, "");
          lines.push(...categories[type]!, "");
        }
      } else {
        lines.push("_No pages yet._", "");
      }

      lines.push("---", "", `_Last rebuilt: ${now.replace("T", " ").slice(0, 16)} UTC_`, "");
      writeFileSync(join(this.config.wikiDir, "index.md"), lines.join("\n"));
    }

    this.searchEngine.invalidate();
    this.log("rebuild-index", "index.md", `Rebuilt index with ${pages.length} pages`);
  }

  /** Rebuild a directory sub-index at {dirPath}/index.md.
   *  Recursively creates indexes for nested sub-directories. */
  private rebuildTopicIndex(dirPath: string, allPages: string[], now: string, pageCache?: Map<string, WikiPage>): void {
    // Separate into direct pages vs sub-directory pages
    const directPages: string[] = [];
    const subDirPages: Record<string, string[]> = {};
    const depth = dirPath.split("/").length;

    for (const pagePath of allPages) {
      const parts = pagePath.split("/");
      if (parts.length === depth + 1) {
        directPages.push(pagePath);
      } else if (parts.length > depth + 1) {
        const subDir = parts[depth]!;
        if (!subDirPages[subDir]) subDirPages[subDir] = [];
        subDirPages[subDir]!.push(pagePath);
      }
    }

    // Recursively build sub-directory indexes
    for (const [subDir, subPages] of Object.entries(subDirPages)) {
      this.rebuildTopicIndex(`${dirPath}/${subDir}`, subPages, now, pageCache);
    }

    const indexPath = `${dirPath}/index.md`;
    const existing = this.read(indexPath);
    const hasSubDirs = Object.keys(subDirPages).length > 0;
    const label = dirPath.split("/").pop()!.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

    let lines = [
      "---",
      `title: "${label}"`,
      "type: index",
      `created: "${existing?.created ?? now}"`,
      `updated: "${now}"`,
      "---",
      "",
      `# ${label}`,
      "",
      `_${allPages.length} pages_`,
      "",
    ];

    // List sub-directories first
    if (hasSubDirs) {
      lines.push("## Sub-topics", "");
      const sortedSubDirs = Object.keys(subDirPages).sort();
      for (const subDir of sortedSubDirs) {
        const count = subDirPages[subDir]!.length;
        const subLabel = subDir.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
        lines.push(`- [[${dirPath}/${subDir}/index]] — ${subLabel} (${count} pages)`);
      }
      lines.push("");
    }

    // List direct pages by type
    if (directPages.length > 0) {
      const categories: Record<string, string[]> = {};
      for (const pagePath of directPages) {
        const page = pageCache?.get(pagePath) ?? this.read(pagePath);
        if (!page) continue;
        const type = page.type ?? "uncategorized";
        if (!categories[type]) categories[type] = [];
        const slug = basename(pagePath, extname(pagePath));
        const updated = page.updated ? ` _(${page.updated.slice(0, 10)})_` : "";
        categories[type]!.push(`- [[${dirPath}/${slug}]] — ${page.title}${updated}`);
      }
      for (const type of Object.keys(categories).sort()) {
        const typeLabel = type.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
        lines.push(`## ${typeLabel} (${categories[type]!.length})`, "");
        lines.push(...categories[type]!, "");
      }
    }

    lines.push("---", "", `_Last rebuilt: ${now.replace("T", " ").slice(0, 16)} UTC_`, "");

    const fullPath = join(this.config.wikiDir, indexPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, lines.join("\n"));
  }

  // ── Timeline ──────────────────────────────────────────────────

  /** Rebuild timeline.md — chronological view of all knowledge. */
  rebuildTimeline(pageCache?: Map<string, WikiPage>): void {
    const pages = pageCache
      ? [...pageCache.keys()]
      : this.listAllPages().filter((p) => !isSystemPage(p));
    const entries: Array<{ date: string; page: string; title: string; type: string }> = [];

    for (const pagePath of pages) {
      const page = pageCache?.get(pagePath) ?? this.read(pagePath);
      if (!page) continue;
      const date = page.created ?? page.updated ?? "unknown";
      // Use full relative path (without .md) as link slug for subdirectory support
      const slug = pagePath.endsWith(".md") ? pagePath.slice(0, -3) : pagePath;
      entries.push({
        date: date.slice(0, 10),
        page: slug,
        title: page.title,
        type: page.type ?? "note",
      });
    }

    entries.sort((a, b) => b.date.localeCompare(a.date));

    const now = new Date().toISOString();
    let lines = [
      "---",
      "title: Knowledge Timeline",
      "type: timeline",
      `updated: "${now}"`,
      "---",
      "",
      "# Knowledge Timeline",
      "",
      `_${entries.length} entries — last rebuilt: ${now.replace("T", " ").slice(0, 16)} UTC_`,
      "",
    ];

    // Group by date
    let currentDate = "";
    for (const e of entries) {
      if (e.date !== currentDate) {
        currentDate = e.date;
        lines.push(`## ${currentDate}`, "");
      }
      lines.push(`- **[${e.type}]** [[${e.page}]] — ${e.title}`);
    }
    lines.push("");

    writeFileSync(join(this.config.wikiDir, "timeline.md"), lines.join("\n"));
    this.searchEngine.invalidate();
    this.log("rebuild-timeline", "timeline.md", `Rebuilt timeline with ${entries.length} entries`);
  }

  // ── Internal helpers ──────────────────────────────────────────

  /** A resolved path relative to wiki/, with forward slashes and in lower case, as a
   *  case-insensitive file system matches it: `./log.md` and `LOG.md` are both `log.md`. */
  private wikiKey(fullPath: string): string {
    return relative(this.config.wikiDir, fullPath).replace(/\\/g, "/").toLowerCase();
  }

  listAllPages(): string[] {
    const dir = this.config.wikiDir;
    if (!existsSync(dir)) return [];
    return listMdFiles(dir, dir);
  }

  /**
   * Record that `by` confirmed a page against its sources: append a `verified` event
   * (OKF §5.2). Nothing else in the file changes: not the text, not `generated`, not
   * `updated`, not the sealed source hashes. Earlier events stay as history.
   */
  verify(pagePath: string, by: string, at: Date = new Date()): { page: string; event: { by: string; at: string }; trust: OkfTrust } {
    if (!isOkfActor(by)) {
      throw new Error(`verify: "${by}" is not an OKF actor. Use human:<id> for a person, process:<id> for an automated check, or <producer>/<version> for an agent.`);
    }
    const withMd = pagePath.endsWith(".md") ? pagePath : `${pagePath}.md`;
    if (isSystemPage(withMd) || isOkfReservedFile(withMd)) {
      throw new Error(`verify: ${withMd} is a generated page; there is nothing to review in it.`);
    }
    const fullPath = safePath(this.config.wikiDir, withMd);
    if (!existsSync(fullPath)) throw new Error(`verify: page not found: ${withMd}. Give the path relative to wiki/, as wiki_search or the worklist shows it.`);
    const parsed = matter(readFileSync(fullPath, "utf-8"));
    if (Object.keys(parsed.data).length === 0) {
      throw new Error(`verify: ${withMd} has no frontmatter to record a review in. Run lint with apply_fixes: true to add one, or write the page with a title and its sources first.`);
    }
    // gray-matter hands out one cached object per input text: work on a copy.
    const data: Record<string, unknown> = { ...parsed.data };
    // Never earlier than the content it confirms, whatever the clocks say.
    const generatedAt = parseOkfTimestamp((data.generated as Record<string, unknown> | undefined)?.at);
    const moment = generatedAt !== null && at.getTime() < generatedAt ? new Date(generatedAt) : at;
    const event = { by, at: moment.toISOString() };
    data.verified = [...readVerified(data.verified), event];
    writeFileSync(fullPath, matter.stringify(parsed.content, data).trimEnd() + "\n");
    this.parsedPages.delete(fullPath);
    this.searchEngine.invalidate();
    this.log("verify", withMd, `Verified by ${by}`);
    return { page: withMd, event, trust: okfTrust(data)! };
  }

  private parsePage(pagePath: string, raw: string): WikiPage {
    const parsed = matter(raw);
    // Keys an OKF export wrote as x-agent-wiki-* are read back under their native names.
    const fm = withNativeKeys(parsed.data as Record<string, unknown>, pagePath);
    const body = parsed.content.trim();

    // [[slug]] / [[slug|display text]] wikilinks, plus standard Markdown links to other
    // pages (the only link syntax OKF recognises).
    const links = extractLinks(body, pagePath);

    return {
      path: pagePath,
      title: (fm.title as string) ?? basename(pagePath, extname(pagePath)),
      type: fm.type as string | undefined,
      tags: readTags(fm.tags),
      // Strings (agent-wiki) or mappings with a `resource` (OKF §5.1).
      sources: readSources(fm.sources),
      content: body,
      frontmatter: fm,
      links,
      created: fm.created instanceof Date ? fm.created.toISOString() : fm.created as string | undefined,
      updated: fm.updated instanceof Date ? fm.updated.toISOString() : fm.updated as string | undefined,
      derivedFrom: Array.isArray(fm.derived_from) ? fm.derived_from.map(String) : undefined,
    };
  }

  log(operation: string, page: string, summary: string): void {
    const logPath = join(this.config.wikiDir, "log.md");
    const now = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
    const entry = `| ${now} | ${operation} | ${page} | ${summary} |\n`;

    if (existsSync(logPath)) {
      // Append-only — O(1) instead of O(file-size) read+write
      appendFileSync(logPath, entry);
    } else {
      const header =
        "---\ntitle: Operation Log\ntype: log\n---\n\n" +
        "# Operation Log\n\n" +
        "| Time | Operation | Page | Summary |\n" +
        "|------|-----------|------|--------|\n" +
        entry;
      writeFileSync(logPath, header);
    }
  }
}

// ── File helpers ──────────────────────────────────────────────────

function listMdFiles(dir: string, root: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...listMdFiles(full, root));
    } else if (entry.name.endsWith(".md")) {
      // Normalize to forward slashes for cross-platform consistency
      result.push(relative(root, full).replace(/\\/g, "/"));
    }
  }
  return result.sort();
}

function listAllFiles(dir: string, root: string): string[] {
  const result: string[] = [];
  if (!existsSync(dir)) return result;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...listAllFiles(full, root));
    } else {
      result.push(relative(root, full).replace(/\\/g, "/"));
    }
  }
  return result.sort();
}

/** Recursively count files excluding .meta.yaml sidecars (fast — no stat/read). */
function countNonMetaFiles(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      count += countNonMetaFiles(full);
    } else if (!entry.name.endsWith(".meta.yaml")) {
      count++;
    }
  }
  return count;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Add to the ignore file at `path` the lines it does not have, after what is there. */
function addIgnoreLines(path: string, lines: string[]): void {
  const existing = existsSync(path) ? readFileSync(path, "utf-8") : "";
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = lines.filter((l) => !have.has(l));
  if (missing.length === 0) return;
  const gap = existing === "" || existing.endsWith("\n") ? "" : "\n";
  writeFileSync(path, existing + gap + missing.join("\n") + "\n");
}

function writeDefaultSchemas(dir: string): void {
  const schemas: Record<string, string> = {
    "person.md": `---
template: person
description: Profile of a person
---

# {{title}}

**Role:** [TODO]
**Affiliations:** [TODO]

## Key Contributions

- [TODO]

## Relationships

- [TODO]

## Sources

- [TODO]
`,
    "concept.md": `---
template: concept
description: An idea, theory, or abstract concept
---

# {{title}}

## Definition

[TODO]

## Properties

- [TODO]

## Relationships

- [TODO]

## Examples

- [TODO]

## Sources

- [TODO]
`,
    "event.md": `---
template: event
description: Something that happened at a specific time
---

# {{title}}

**Date:** [TODO]
**Location:** [TODO]

## Participants

- [TODO]

## What Happened

[TODO]

## Outcomes & Impact

[TODO]

## Sources

- [TODO]
`,
    "artifact.md": `---
template: artifact
description: A tool, paper, product, or created thing
---

# {{title}}

**Type:** [TODO]
**Creator:** [TODO]
**Date:** [TODO]

## Purpose

[TODO]

## Key Features

- [TODO]

## Sources

- [TODO]
`,
    "comparison.md": `---
template: comparison
description: Side-by-side analysis of two or more items
---

# {{title}}

## Items Compared

| Dimension | Item A | Item B |
|-----------|--------|--------|
| [TODO]    | [TODO] | [TODO] |

## Analysis

[TODO]

## Verdict

[TODO]

## Sources

- [TODO]
`,
    "summary.md": `---
template: summary
description: Summary of a source document
---

# {{title}}

**Source:** [TODO]
**Date:** [TODO]

## Key Points

1. [TODO]

## Detailed Summary

[TODO]

## Sources

- [TODO]
`,
    "how-to.md": `---
template: how-to
description: A procedure or guide
---

# {{title}}

## Goal

[TODO]

## Prerequisites

- [TODO]

## Steps

1. [TODO]

## Pitfalls

- [TODO]

## Sources

- [TODO]
`,
    "note.md": `---
template: note
description: Freeform knowledge — anything that does not fit other templates
---

# {{title}}

{{content}}

## Sources

- [TODO]
`,
    "code.md": `---
template: code
description: Source code with business logic explanation
---

# {{title}}

**Language:** [TODO]
**Source:** [TODO: path in raw/]

## Business Logic

[TODO: What does this code do in business terms?]

## Input / Output

| Variable | Direction | Description |
|----------|-----------|-------------|
| [TODO]   | in        | [TODO]      |
| [TODO]   | out       | [TODO]      |

## Dependencies

- [TODO: COPYBOOK, imports, called programs]

## Call Graph

- **Calls:** [TODO: [[other-programs]]]
- **Called by:** [TODO: [[parent-programs]]]

## Source Code

\`\`\`
[TODO: key code sections or link to raw/]
\`\`\`

## Sources

- [TODO]
`,
    "synthesis.md": `---
template: synthesis
description: Distilled knowledge combining insights from multiple pages
---

# {{title}}

**Derived from:** [TODO: list source pages with [[links]]]
**Date:** [TODO]

## Key Insights

[TODO: What emerges from combining these sources?]

## Connections

[TODO: How do these sources relate to each other?]

## Contradictions & Open Questions

[TODO: Where do sources disagree? What remains unclear?]

## Synthesis

[TODO: The integrated understanding]

## Sources

- [TODO]
`,
  };

  for (const [filename, content] of Object.entries(schemas)) {
    const file = join(dir, filename);
    if (!existsSync(file)) writeFileSync(file, content);
  }
}

/**
 * Simple glob matching for file filtering.
 * Supports: *.html, *.xlsx, *.{html,css}, **\/*.html
 * Not a full glob — just enough for pattern filtering.
 */
export function matchSimpleGlob(filepath: string, pattern: string): boolean {
  // Handle brace expansion: *.{html,css} → [html, css]
  const braceMatch = pattern.match(/\.\{([^}]+)\}$/);
  if (braceMatch) {
    const exts = braceMatch[1]!.split(",").map(e => e.trim());
    const fileExt = extname(filepath).slice(1).toLowerCase();
    return exts.some(e => e.toLowerCase() === fileExt);
  }

  // Handle simple extension pattern: *.html
  if (pattern.startsWith("*.")) {
    const ext = pattern.slice(1).toLowerCase(); // ".html"
    return filepath.toLowerCase().endsWith(ext);
  }

  // Handle recursive pattern: **/*.html → just match extension
  if (pattern.startsWith("**/")) {
    return matchSimpleGlob(filepath, pattern.slice(3));
  }

  // Fallback: exact match
  return filepath === pattern;
}
