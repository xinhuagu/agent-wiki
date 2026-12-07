/**
 * .github/about.json is applied to the repository's About box by the Sync About workflow
 * after it reaches main. GitHub refuses a description, website or topic list it cannot
 * take, and by then the change is merged: check here what GitHub checks.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const about = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", ".github", "about.json"), "utf-8")) as {
  description: string;
  homepage: string;
  topics: string[];
};

describe(".github/about.json", () => {
  it("has only the fields the workflow applies", () => {
    expect(Object.keys(about).sort()).toEqual(["description", "homepage", "topics"]);
  });

  it("has a description GitHub takes: one line, at most 350 characters", () => {
    expect(about.description.length).toBeGreaterThan(0);
    expect(about.description.length).toBeLessThanOrEqual(350);
    expect(about.description).not.toMatch(/[\r\n]/);
  });

  it("has an https website", () => {
    expect(new URL(about.homepage).protocol).toBe("https:");
  });

  it("has at most 20 topics, each lowercase letters, digits and hyphens, at most 50 characters, none twice", () => {
    expect(about.topics.length).toBeGreaterThan(0);
    expect(about.topics.length).toBeLessThanOrEqual(20);
    for (const topic of about.topics) expect(topic).toMatch(/^[a-z0-9][a-z0-9-]{0,49}$/);
    expect(new Set(about.topics).size).toBe(about.topics.length);
  });
});
