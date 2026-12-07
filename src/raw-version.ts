/**
 * Version chains of raw files. `raw_ingest` with auto-versioning adds a changed file
 * as `name_v2.ext`, `name_v3.ext`, ...; the file with no suffix is version 1. The old
 * versions stay in raw/, so whatever reads raw/ (or what was parsed from it) has to
 * pick the version that describes the system now.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";

/** Split "dir/report_v3.xlsx" into its version chain ("dir/report.xlsx") and number. */
export function rawVersionOf(rawPath: string): { chain: string; version: number } {
  const ext = extname(rawPath);
  const base = rawPath.slice(0, rawPath.length - ext.length);
  const m = base.match(/^(.+?)_v(\d+)$/);
  return m ? { chain: m[1]! + ext, version: parseInt(m[2]!, 10) } : { chain: base + ext, version: 1 };
}

/** The file a version stands for: "PAYPROC_v2.jcl" → "PAYPROC.jcl". Names a language
 *  takes from the file name (a copybook, a PROC member) come from this. */
export function withoutVersion(rawPath: string): string {
  return rawVersionOf(rawPath).chain;
}

/**
 * Of what was parsed from each version chain, the latest version only, in the order
 * given. An older version's parsed form stays in raw/parsed/ (a query about that file
 * still finds it), but once a newer one is parsed it no longer describes the system,
 * so graphs, aggregate pages and lineage are built without it.
 */
export function latestVersions<T extends { sourceFile: string }>(models: T[]): T[] {
  const latest = new Map<string, number>();
  for (const model of models) {
    const { chain, version } = rawVersionOf(model.sourceFile);
    if (version > (latest.get(chain) ?? 0)) latest.set(chain, version);
  }
  return models.filter((model) => {
    const { chain, version } = rawVersionOf(model.sourceFile);
    return latest.get(chain) === version;
  });
}

/** Version `version` of the chain `chain`: "notes.md", 3 → "notes_v3.md"; 1 is the chain itself. */
export function versionPath(chain: string, version: number): string {
  if (version <= 1) return chain;
  const ext = extname(chain);
  return `${chain.slice(0, chain.length - ext.length)}_v${version}${ext}`;
}

/** The latest file of the version chain `relPath` belongs to, under `rawDir`: null when the
 *  chain has no file yet. */
export function latestRawVersion(rawDir: string, relPath: string): { path: string; version: number } | null {
  const { chain } = rawVersionOf(relPath);
  const dir = dirname(chain);
  let names: string[];
  try {
    names = readdirSync(join(rawDir, dir));
  } catch {
    return null;
  }
  let latest: { path: string; version: number } | null = null;
  for (const name of names) {
    if (name.endsWith(".meta.yaml")) continue;
    const path = dir === "." ? name : `${dir}/${name}`;
    const v = rawVersionOf(path);
    if (v.chain !== chain || !statSync(join(rawDir, path), { throwIfNoEntry: false })?.isFile()) continue;
    if (!latest || v.version > latest.version) latest = { path, version: v.version };
  }
  return latest;
}

/**
 * Where content fetched again for the raw file `relPath` goes, raw files being immutable:
 * nowhere when the latest version of its chain already holds the same content, else the
 * chain's next version, or `relPath` itself when the chain has no file yet. `same` compares
 * the latest version's bytes with the new content (byte equality by default).
 */
export function rawSlot(
  rawDir: string,
  relPath: string,
  content: Buffer,
  same: (latest: Buffer, fetched: Buffer) => boolean = (a, b) => a.equals(b),
): { path: string; previous?: string } | null {
  const latest = latestRawVersion(rawDir, relPath);
  if (!latest) return { path: relPath };
  if (same(readFileSync(join(rawDir, latest.path)), content)) return null;
  return { path: versionPath(rawVersionOf(relPath).chain, latest.version + 1), previous: latest.path };
}
