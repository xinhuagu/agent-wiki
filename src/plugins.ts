/**
 * Language plugins: the ones this package ships, and the ones a workspace uses.
 *
 * The core never imports a plugin. A workspace names the plugins it wants
 * (`plugins: [cobol, jcl]` in .agent-wiki.yaml, or AGENT_WIKI_PLUGINS=cobol,jcl),
 * and only those are loaded, the first time a tool runs. A workspace that names
 * none uses none, also when raw/parsed/ has a plugin's output from an earlier
 * version; `status` then says how to turn it on (pluginNote).
 *
 * A plugin registered in code (registerPlugin) is in every workspace's set.
 */

import { existsSync } from "fs";
import { join } from "path";
import { PluginSet, registeredPlugins, type CodeAnalysisPlugin } from "./code-analysis.js";
import type { Wiki, WikiConfig } from "./wiki.js";

/** A plugin this package ships: what it reads, and how to load it. */
export interface BundledPlugin {
  id: string;
  languages: string[];
  extensions: string[];
  load(): Promise<CodeAnalysisPlugin>;
}

/** The plugins this package ships. Their code is imported only when a workspace enables them. */
export const BUNDLED_PLUGINS: readonly BundledPlugin[] = [
  {
    id: "cobol",
    languages: ["COBOL"],
    extensions: [".cbl", ".cob", ".cpy"],
    load: async () => (await import("./cobol/plugin.js")).cobolPlugin,
  },
  {
    id: "jcl",
    languages: ["JCL"],
    extensions: [".jcl", ".proc", ".prc"],
    load: async () => (await import("./jcl/plugin.js")).jclPlugin,
  },
];

export const BUNDLED_PLUGIN_IDS: readonly string[] = BUNDLED_PLUGINS.map((p) => p.id);

const loading = new WeakMap<Wiki, Promise<PluginSet>>();
const loaded = new WeakMap<Wiki, PluginSet>();

/**
 * Load the plugins the workspace enables, once per Wiki: the bundled ones it names, and
 * the registered ones. Every tool call awaits this before it runs.
 */
export function loadWorkspacePlugins(wiki: Wiki): Promise<PluginSet> {
  let pending = loading.get(wiki);
  if (!pending) {
    pending = (async () => {
      const bundled = await Promise.all(
        wiki.config.plugins.enabled
          .map((id) => BUNDLED_PLUGINS.find((p) => p.id === id))
          .filter((p): p is BundledPlugin => p !== undefined)
          .map((p) => p.load()),
      );
      const set = new PluginSet([...bundled, ...registeredPlugins().list()]);
      loaded.set(wiki, set);
      return set;
    })();
    loading.set(wiki, pending);
  }
  return pending;
}

/** The workspace's plugins, once loadWorkspacePlugins has finished for it. */
export function workspacePlugins(wiki: Wiki): PluginSet {
  const set = loaded.get(wiki);
  if (!set) throw new Error("The workspace's language plugins were used before they were loaded (loadWorkspacePlugins).");
  return set;
}

/** Plugin names the workspace enables that this version does not have. */
export function unknownPlugins(config: WikiConfig): string[] {
  const registered = registeredPlugins();
  return config.plugins.enabled.filter((id) => !BUNDLED_PLUGIN_IDS.includes(id) && !registered.get(id));
}

/** Where the workspace's plugin setting is, for messages that tell how to change it. */
export function pluginSettingHint(config: WikiConfig, ids: string[]): string {
  const wanted = [...new Set([...config.plugins.enabled, ...ids])];
  if (config.plugins.from === "env") return `set AGENT_WIKI_PLUGINS=${wanted.join(",")}`;
  return `add \`plugins: [${wanted.join(", ")}]\` to .agent-wiki.yaml (or set AGENT_WIKI_PLUGINS=${wanted.join(",")})`;
}

/**
 * One line on the workspace's plugins that it should know, or null: a name in the setting
 * this version does not have, or, when nothing is set, output in raw/parsed/ of plugins
 * the workspace does not use (parsed by an earlier version, which turned them on by itself).
 */
export function pluginNote(config: WikiConfig): string | null {
  if (config.plugins.from === "default") {
    const parsed = BUNDLED_PLUGIN_IDS.filter((id) => existsSync(join(config.rawDir, "parsed", id)));
    if (parsed.length > 0) {
      const which = parsed.length === 1 ? `the ${parsed[0]} plugin` : `the ${parsed.slice(0, -1).join(", ")} and ${parsed[parsed.length - 1]} plugins`;
      return `raw/parsed/ has output of ${which}, which this workspace does not use: the code tools are off. ` +
        `To use ${parsed.length === 1 ? "it" : "them"}, ${pluginSettingHint(config, parsed)}.`;
    }
  }
  const unknown = unknownPlugins(config);
  if (unknown.length > 0) {
    return `Unknown language plugin${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} in the plugins setting; ` +
      `this version has ${BUNDLED_PLUGIN_IDS.join(", ")}.`;
  }
  return null;
}

/**
 * Why no plugin of this workspace reads a file, and what to do: the shipped plugin that
 * reads its extension and how to turn it on, or the plugins there are.
 */
export function noPluginFor(config: WikiConfig, set: PluginSet, filePath: string): string {
  const ext = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
  const bundled = BUNDLED_PLUGINS.find((p) => p.extensions.includes(ext));
  if (bundled && !set.get(bundled.id)) {
    return `${filePath} is ${bundled.languages.join("/")}, which the ${bundled.id} plugin reads, and this workspace does not use it. ` +
      `To use it, ${pluginSettingHint(config, [bundled.id])}.`;
  }
  const have = set.list();
  if (have.length === 0) {
    return `No language plugin reads ${filePath}: this workspace uses none. This version has ` +
      BUNDLED_PLUGINS.map((p) => `${p.id} (${p.extensions.join(", ")})`).join(" and ") + ".";
  }
  return `No language plugin of this workspace reads ${ext || filePath} files. It uses ` +
    have.map((p) => `${p.id} (${p.extensions.join(", ")})`).join(" and ") + ".";
}

/** The message for a code tool called in a workspace that uses no plugin. */
export function noPluginsEnabled(config: WikiConfig): string {
  return `The code tools need a language plugin, and this workspace uses none. This version has ` +
    BUNDLED_PLUGINS.map((p) => `${p.id} (${p.extensions.join(", ")})`).join(" and ") +
    `; to use them, ${pluginSettingHint(config, [...BUNDLED_PLUGIN_IDS])}.`;
}
