/**
 * Wiki.read reuses a parsed page while its file is unchanged. These tests change files
 * behind its back, the way an editor or `git checkout` would, and check that the change
 * is always seen.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Wiki } from "./wiki.js";

let root: string;
let wiki: Wiki;
const file = () => join(wiki.config.wikiDir, "cached.md");
const text = (word: string) => `---\ntitle: Cached\ntype: note\n---\nThe value is ${word}.`;
/** Make the file look as if it was last written an hour ago, outside the racy window. */
const age = (seconds = 3600) => {
  const then = new Date(Date.now() - seconds * 1000);
  utimesSync(file(), then, then);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "page-cache-"));
  Wiki.init(root);
  wiki = new Wiki(root);
  wiki.write("cached.md", text("alpha"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("parsed page cache", () => {
  it("returns the same parsed page for an unchanged file, once it is out of the racy window", async () => {
    const fresh = wiki.read("cached.md");
    expect(wiki.read("cached.md")).not.toBe(fresh); // just written: parsed again
    // The change time cannot be set back, so wait for it to age.
    await new Promise((r) => setTimeout(r, 2_100));
    const first = wiki.read("cached.md");
    expect(wiki.read("cached.md")).toBe(first);
  });

  it("sees an edit made outside agent-wiki", () => {
    age();
    expect(wiki.read("cached.md")!.content).toMatch(/alpha/);
    writeFileSync(file(), text("bravo-longer"));
    age(1800);
    expect(wiki.read("cached.md")!.content).toMatch(/bravo-longer/);
  });

  it("sees a same-size edit that keeps the old modification time", () => {
    age();
    expect(wiki.read("cached.md")!.content).toMatch(/alpha/);
    // Same length, and the modification time put back: only the change time moves.
    writeFileSync(file(), text("omega"));
    age();
    expect(wiki.read("cached.md")!.content).toMatch(/omega/);
  });

  it("sees a same-size edit made within the same moment as the last read", () => {
    expect(wiki.read("cached.md")!.content).toMatch(/alpha/);
    writeFileSync(file(), text("gamma"));
    expect(wiki.read("cached.md")!.content).toMatch(/gamma/);
  });

  it("sees its own writes and deletes", () => {
    age();
    wiki.read("cached.md");
    wiki.write("cached.md", text("delta"));
    expect(wiki.read("cached.md")!.content).toMatch(/delta/);
    wiki.delete("cached.md");
    expect(wiki.read("cached.md")).toBeNull();
  });

  it("keeps the path the caller asked for", () => {
    age();
    expect(wiki.read("cached.md")!.path).toBe("cached.md");
    expect(wiki.read("cached")!.path).toBe("cached.md");
    expect(wiki.read("./cached.md")!.path).toBe("./cached.md");
  });
});
