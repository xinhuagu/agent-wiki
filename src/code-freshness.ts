/**
 * Whether a code_query result describes the code files as they are now.
 *
 * A result is read off parsed artifacts: one file's parsed model, or a plugin's graph built
 * from every file it parsed. When a file has a newer version that is not parsed, changed
 * after it was parsed, or was never parsed, the result can describe code that is no longer
 * there or miss code that is. The parse is still exact; what it was given is not current.
 * Such a result is at most `weak`, and says which files to parse (`freshness`).
 */

import { relative, resolve, sep } from "node:path";
import { codeChains, needsParse, type CodeChain } from "./code-chains.js";
import type { EvidenceEnvelope } from "./evidence.js";
import { safePath, type Wiki } from "./wiki.js";

/** A code file not parsed as it is now. */
export interface StaleCodeFile {
  /** The file to parse: the latest version, under raw/. */
  raw: string;
  reason: string;
  action: string;
  /** The result was read off this file (an earlier version or content of it), rather than
   *  possibly missing what the file holds. */
  rests_on: boolean;
}

export interface CodeFreshness {
  current: boolean;
  /** The ones the result rests on first; at most MAX_LISTED. */
  files: StaleCodeFile[];
  total: number;
}

const MAX_LISTED = 20;
const CURRENT: CodeFreshness = { current: true, files: [], total: 0 };

function freshness(files: StaleCodeFile[]): CodeFreshness {
  if (files.length === 0) return CURRENT;
  const ordered = [...files.filter((f) => f.rests_on), ...files.filter((f) => !f.rests_on)];
  return { current: false, files: ordered.slice(0, MAX_LISTED), total: ordered.length };
}

/** A path under raw/ as raw/ lists it: `./ORDERS.cbl` and `src/../ORDERS.cbl` are `ORDERS.cbl`. */
function rawRelative(wiki: Wiki, path: string): string | null {
  try {
    return relative(resolve(wiki.config.rawDir), safePath(wiki.config.rawDir, path)).split(sep).join("/");
  } catch {
    return null;
  }
}

/** For a result read off one file's parsed model, or (live) off the file itself. */
export function fileFreshness(wiki: Wiki, path: string, opts: { live?: boolean } = {}): CodeFreshness {
  const file = rawRelative(wiki, path);
  const chain = file === null ? undefined : codeChains(wiki).chainOf.get(file);
  if (!chain || file === null) return CURRENT;
  if (file !== chain.latest) {
    // The question named an earlier version of the file.
    const ready = chain.parsed === chain.latest && !chain.changedSinceParsed;
    return freshness([{
      raw: chain.latest,
      reason: `raw/${chain.latest} is a newer version of raw/${file}: the result describes the earlier one.`,
      action: ready
        ? `Ask again with path:"${chain.latest}".`
        : `code_parse path:"${chain.latest}", then ask again with path:"${chain.latest}".`,
      rests_on: true,
    }]);
  }
  if (!opts.live && chain.changedSinceParsed) {
    return freshness([{
      raw: file,
      reason: `raw/${file} changed after it was parsed: the result describes it as it was.`,
      action: `code_parse path:"${file}", then ask again.`,
      rests_on: true,
    }]);
  }
  return CURRENT;
}

/**
 * For a result read off the graphs of these plugins: every file of theirs not parsed as it
 * is now. `result` is searched for the files it names, which come first.
 */
export function graphFreshness(wiki: Wiki, pluginIds: readonly string[], result: unknown): CodeFreshness {
  const { chains, chainOf } = codeChains(wiki);
  const pending = chains.filter((c) => pluginIds.includes(c.plugin.id) && needsParse(c));
  if (pending.length === 0) return CURRENT;
  const named = new Set<CodeChain>();
  forEachString(result, (s) => {
    const chain = chainOf.get(s);
    if (chain) named.add(chain);
  });
  return freshness(pending.map((chain) => {
    const file = chain.latest;
    const reason = chain.parsed === null
      ? `raw/${file} has not been parsed: what it holds is not in the graph.`
      : chain.parsed !== file
        ? `raw/${file} is a newer version of raw/${chain.parsed}, the version parsed: the graph describes the earlier one.`
        : `raw/${file} changed after it was parsed: the graph describes it as it was.`;
    return { raw: file, reason, action: `code_parse path:"${file}", then ask again.`, rests_on: named.has(chain) };
  }));
}

/** A result that is not current is at most weak, and says why. */
export function withFreshness(evidence: EvidenceEnvelope, f: CodeFreshness): EvidenceEnvelope {
  if (f.current) return evidence;
  const first = f.files[0]!;
  const note = f.total === 1
    ? `Not current: ${first.reason}`
    : `Not current: ${f.total} code files are not parsed as they are now, ${f.files.filter((x) => x.rests_on).length} of them named in the result (see freshness).`;
  return {
    ...evidence,
    confidence: evidence.confidence === "strong" ? "weak" : evidence.confidence,
    rationale: `${evidence.rationale} ${note}`,
  };
}

function forEachString(value: unknown, visit: (s: string) => void, depth = 0): void {
  if (depth > 12) return;
  if (typeof value === "string") visit(value);
  else if (Array.isArray(value)) for (const v of value) forEachString(v, visit, depth + 1);
  else if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) forEachString(v, visit, depth + 1);
  }
}
