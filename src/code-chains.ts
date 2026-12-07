/**
 * The code files in raw/ that a language plugin of the workspace reads, by version chain
 * (ORDERS.cbl, ORDERS_v2.cbl, …), and how each chain stands against what was parsed: the
 * latest version parsed or not, and whether its content changed after it was.
 *
 * The worklist lists a chain that needs parsing; code_query says when a result rests on one.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { parsedArtifactStem, type CodeAnalysisPlugin, type PluginSet } from "./code-analysis.js";
import { workspacePlugins } from "./plugins.js";
import { rawVersionOf } from "./raw-version.js";
import type { Wiki } from "./wiki.js";

export interface CodeChain {
  plugin: CodeAnalysisPlugin;
  /** Every version of the file, under raw/. */
  files: string[];
  latest: string;
  /** The latest version that is parsed, if one is. */
  parsed: string | null;
  /** The latest version is parsed, but its content changed after it was. */
  changedSinceParsed: boolean;
}

/** The workspace's plugins, when they have been loaded: every tool call loads them first. */
function loadedPlugins(wiki: Wiki): PluginSet | null {
  try {
    return workspacePlugins(wiki);
  } catch {
    return null;
  }
}

/** The code files in raw/ a plugin of the workspace reads, by version chain. */
export function codeChains(wiki: Wiki): {
  chains: CodeChain[];
  files: Set<string>;
  chainOf: Map<string, CodeChain>;
  pluginIds: string[];
} {
  const files = new Set<string>();
  const plugins = loadedPlugins(wiki);
  if (!plugins || plugins.list().length === 0) return { chains: [], files, chainOf: new Map(), pluginIds: [] };
  const byChain = new Map<string, Omit<CodeChain, "changedSinceParsed"> & { latestVersion: number; parsedVersion: number }>();
  for (const doc of wiki.rawList()) {
    if (doc.path.startsWith("parsed/")) continue;
    const plugin = plugins.forFile(doc.path);
    if (!plugin) continue;
    files.add(doc.path);
    const { chain, version } = rawVersionOf(doc.path);
    const key = `${plugin.id}\u0000${chain}`;
    let c = byChain.get(key);
    if (!c) {
      c = { plugin, files: [], latest: doc.path, latestVersion: version, parsed: null, parsedVersion: 0 };
      byChain.set(key, c);
    }
    c.files.push(doc.path);
    if (version > c.latestVersion) {
      c.latest = doc.path;
      c.latestVersion = version;
    }
    const parsed = join(wiki.config.rawDir, "parsed", plugin.id, `${parsedArtifactStem(plugin, doc.path)}.normalized.json`);
    if (version > c.parsedVersion && existsSync(parsed)) {
      c.parsed = doc.path;
      c.parsedVersion = version;
    }
  }
  const chains = [...byChain.values()]
    .map(({ plugin, files: f, latest, parsed }) => {
      let changedSinceParsed = false;
      if (parsed !== null && parsed === latest) {
        // Recorded by code_parse; an artifact parsed before it was recorded says nothing.
        const was = wiki.parsedArtifactSourceSha(`parsed/${plugin.id}/${parsedArtifactStem(plugin, latest)}.normalized.json`);
        const now = wiki.sourceSeals([`raw/${latest}`])[`raw/${latest}`];
        changedSinceParsed = was !== undefined && now !== undefined && was !== now;
      }
      return { plugin, files: f.sort(), latest, parsed, changedSinceParsed };
    })
    .sort((a, b) => a.latest.localeCompare(b.latest));
  const chainOf = new Map<string, CodeChain>();
  for (const c of chains) for (const f of c.files) chainOf.set(f, c);
  return { chains, files, chainOf, pluginIds: plugins.list().map((p) => p.id) };
}

/** The latest version of the file is not parsed, or changed after it was. */
export function needsParse(chain: CodeChain): boolean {
  return chain.parsed !== chain.latest || chain.changedSinceParsed;
}
