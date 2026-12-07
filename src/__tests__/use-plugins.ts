/**
 * For tests of the code tools: the workspaces a describe block creates use the shipped
 * language plugins, as a workspace with `plugins: [cobol, jcl]` does. The core loads no
 * plugin unless a workspace names it (src/plugins.ts).
 */

import { afterAll, beforeAll } from "vitest";

export function usePlugins(ids = "cobol,jcl"): void {
  let before: string | undefined;
  beforeAll(() => {
    before = process.env.AGENT_WIKI_PLUGINS;
    process.env.AGENT_WIKI_PLUGINS = ids;
  });
  afterAll(() => {
    if (before === undefined) delete process.env.AGENT_WIKI_PLUGINS;
    else process.env.AGENT_WIKI_PLUGINS = before;
  });
}

/** Run `fn` with AGENT_WIKI_PLUGINS set, and put it back after. */
export async function withPlugins<T>(fn: () => Promise<T> | T, ids = "cobol,jcl"): Promise<T> {
  const before = process.env.AGENT_WIKI_PLUGINS;
  process.env.AGENT_WIKI_PLUGINS = ids;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.AGENT_WIKI_PLUGINS;
    else process.env.AGENT_WIKI_PLUGINS = before;
  }
}
