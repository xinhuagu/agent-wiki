/**
 * Version chains of raw files. `raw_ingest` with auto-versioning adds a changed file
 * as `name_v2.ext`, `name_v3.ext`, ...; the file with no suffix is version 1. The old
 * versions stay in raw/, so whatever reads raw/ (or what was parsed from it) has to
 * pick the version that describes the system now.
 */

import { extname } from "node:path";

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
