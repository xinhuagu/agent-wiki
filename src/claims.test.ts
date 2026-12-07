/**
 * The claim rules of the contradiction detector (plan A4), one by one. Their score on the
 * labelled set is in src/__tests__/contradiction-set.test.ts; these tests pin the edges.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import yaml from "js-yaml";
import { Wiki } from "./wiki.js";
import {
  affirmedClaims, claimProseOf, headingsDiffer, nameBefore, negatedIndex, numberClaims, pageIdentities,
  pageSubject, polarClaims, proseOf, sameDate, sameMeasure, sameVersion, scopeAt, scopesDiffer, unitTable, versionClaims,
  headingsOf,
} from "./claims.js";

/** Where the end of `text` stands, by its headings. */
const scopeOf = (text: string) => scopeAt(headingsOf(text), text.length);

const units = unitTable();
const measure = (text: string) => {
  const [c] = numberClaims(text, units);
  if (!c) throw new Error(`no number in ${text}`);
  return c;
};

describe("number claims", () => {
  it("compares at the precision written, across units", () => {
    expect(sameMeasure(measure("takes 1.5 s."), measure("takes 1500 ms."))).toBe(true);
    expect(sameMeasure(measure("takes 2 s."), measure("takes 2500 ms."))).toBe(false);
    expect(sameMeasure(measure("reaches 91% accuracy."), measure("reaches 91.2% accuracy."))).toBe(true);
    expect(sameMeasure(measure("reaches 91.2% accuracy."), measure("reaches 91.4% accuracy."))).toBe(false);
    expect(sameMeasure(measure("within 2 weeks."), measure("within 14 days."))).toBe(true);
    expect(sameMeasure(measure("has 7 billion parameters."), measure("has 7000 million parameters."))).toBe(true);
    expect(sameMeasure(measure("holds 1,500 MB."), measure("holds 1.5 GB."))).toBe(true);
  });

  it("keeps a condition in parentheses in what is compared", () => {
    const table = unitTable();
    const [linux] = numberClaims("The timeout is 30 s (on Linux).", table);
    const [windows] = numberClaims("The timeout is 60 s (on Windows).", table);
    expect(linux!.key).not.toBe(windows!.key);
    expect(linux!.key).toBe(numberClaims("The timeout is 60 s (on Linux).", table)[0]!.key);
  });

  it("keeps a comparison sign in what is compared, as the words for it", () => {
    const table = unitTable();
    const key = (text: string) => numberClaims(text, table)[0]!.key;
    expect(key("Tool T latency is < 30 ms.")).not.toBe(key("Tool T latency is > 10 ms."));
    expect(key("Tool T latency is < 30 ms.")).not.toBe(key("Tool T latency is 30 ms."));
    expect(key("Tool T latency is < 30 ms.")).toBe(key("Tool T latency is less than 40 ms."));
    expect(key("Tool T latency is <= 30 ms.")).toBe(key("Tool T latency is ≤ 40 ms."));
    expect(key("Tool T latency is ≥ 30 ms.")).toBe(key("Tool T latency is at least 40 ms."));
    expect(key("Tool T latency is ≥30 ms.")).not.toBe(key("Tool T latency is ≤30 ms."));
  });

  it("does not read a question as a measurement", () => {
    expect(numberClaims("Is the timeout 30 s?", unitTable())).toEqual([]);
    expect(numberClaims("The timeout is 30 s?", unitTable())).toEqual([]);
  });

  it("finds a large, precisely written measurement equal to itself and to its neighbours in range", () => {
    const big = measure("Holds 1,000,000,000,000 bytes.");
    expect(big).toMatchObject({ value: 1e12, half: 0.5 });
    expect(sameMeasure(big, big)).toBe(true);
    expect(sameMeasure(big, measure("Holds 1,000,000,000,000.3 bytes."))).toBe(true);
    expect(sameMeasure(big, measure("Holds 1,000,000,000,001 bytes."))).toBe(false);
    expect(sameMeasure(measure("Holds 1 TB."), measure("Holds 1,000 GB."))).toBe(true);
  });

  it("keys a number by its whole sentence, with other numbers and years kept", () => {
    expect(measure("Revenue grew 12% in 2023.").key).toBe("revenue grew N % in 2023");
    expect(measure("Service A responds in 120 ms.").label).toBe("service a responds in ? s");
    expect(measure("Product Y has 2 million users.").label).toBe("product y has ? users");
    expect(measure("Model N reaches 91.2% top-1 accuracy, measured on ImageNet.").key)
      .not.toBe(measure("Model N reaches 78.4% top-1 accuracy, measured on ObjectNet.").key);
  });

  it("reads currencies before or after the amount, and keeps them apart", () => {
    expect(measure("costs €49 per month.").key).toBe("costs N eur per month");
    expect(measure("costs 49 EUR per month.").key).toBe("costs N eur per month");
    expect(measure("costs $2 million.").value).toBe(2e6);
    expect(measure("costs $55 per month.").key).toBe("costs N usd per month");
    expect(numberClaims("costs $5k.", units)).toHaveLength(1);
  });

  it("does not read a decade, a version or a word that starts with a unit", () => {
    expect(numberClaims("Popular in the 1990s.", units)).toEqual([]);
    expect(numberClaims("YOLOv3 achieves great results.", units)).toEqual([]);
    expect(numberClaims("Ships 10 apples.", units)).toEqual([]);
  });

  it("takes configured units, alone or as a multiple of another", () => {
    const table = unitTable([{ name: "rps" }, { name: "krps", as: "rps", factor: 1000 }, { name: "hops", as: "unknown" }]);
    const [a] = numberClaims("The gateway handles 2 krps.", table);
    const [b] = numberClaims("The gateway handles 2000 rps.", table);
    expect(a!.key).toBe(b!.key);
    expect(sameMeasure(a!, b!)).toBe(true);
    expect(numberClaims("Takes 3 hops.", table)[0]!.key).toBe("takes N unknown");
    expect(numberClaims("The gateway handles 2 krps.", units)).toEqual([]);
  });

  it("takes the name written before the number, not after, and not after an article", () => {
    expect(nameBefore("YOLOv3 achieves 57.9% mAP on COCO.", 15)).toBe("yolov3");
    expect(nameBefore("The API responds in 120 ms.", 20)).toBeNull();
    expect(nameBefore("p99 latency is 120 ms.", 15)).toBeNull();
    expect(nameBefore("Startup takes 103 ms.", 14)).toBeNull();
  });

  it("tells a condition in a heading from a different section name", () => {
    expect(headingsDiffer(["measured", "with", "a", "cold", "cache"], ["measured", "with", "a", "warm", "cache"])).toBe(true);
    expect(headingsDiffer(["performance"], ["benchmarks"])).toBe(false);
    expect(headingsDiffer([], ["warm", "cache"])).toBe(false);
    expect(scopesDiffer(scopeOf("## On Linux\nx"), scopeOf("## On Windows\nx"))).toBe(true);
    expect(scopesDiffer(scopeOf("## On Linux\nx"), scopeOf("x"))).toBe(true);
    expect(scopesDiffer(scopeOf("## On Linux\n### Notes\nx"), scopeOf("## On Linux\n### Notes\nx"))).toBe(false);
    expect(scopesDiffer(scopeOf("## On Linux\n### Notes\nx"), scopeOf("## On Windows\n### Notes\nx"))).toBe(true);
    // A condition heading closed by a heading at its level no longer applies.
    expect(scopesDiffer(scopeOf("## On Linux\n## Notes\nx"), scopeOf("## Notes\nx"))).toBe(false);
    expect(scopesDiffer(scopeOf("## Features\nx"), scopeOf("## Limitations\nx"))).toBe(false);
  });

  it("does not read code", () => {
    const text = "Intro.\n\n```\nsleep 30 s\n```\n\nRun `wait 5 s` first.";
    expect(numberClaims(proseOf(text), units)).toEqual([]);
    expect(numberClaims(claimProseOf(text), units)).toEqual([]);
  });

  it("does not read code in any fence CommonMark allows: indented, longer, or left open", () => {
    const blanked = (text: string) => proseOf(text).trim();
    expect(blanked("  ```\n  Tool T cannot run offline.\n  ```")).toBe("");
    expect(blanked("   ~~~ sh\nTool T cannot run offline.\n   ~~~")).toBe("");
    // A longer fence closes only on one at least as long; the shorter line is code.
    expect(blanked("````\n```\nTool T cannot run offline.\n````")).toBe("");
    // A fence never closed runs to the end of the page.
    expect(blanked("Intro.\n\n```\nTool T cannot run offline.")).toBe("Intro.");
    expect(polarClaims(claimProseOf("  ```\n  Tool T cannot run offline.\n  ```"), "tool t").claims).toEqual([]);
    // A line opening with backticks that it closes again is inline code, not a fence.
    expect(blanked("```x``` is inline.\n\nTool T cannot run offline.")).toMatch(/Tool T cannot run offline\.$/);
    // Four spaces is an indented code block's line, not a fence; the prose after it is read.
    expect(polarClaims(claimProseOf("    ```\n\nTool T cannot run offline."), "tool t").claims).toHaveLength(1);
  });

  it("does not read an indented code block, with spaces or a tab, but reads indented text in a list", () => {
    const read = (text: string) => polarClaims(claimProseOf(text), "tool t").claims.map((c) => c.excerpt);
    expect(read("Example:\n\n    Tool T cannot run offline.\n\nTool T can run offline.")).toEqual(["Tool T can run offline"]);
    expect(read("Example:\n\n\tTool T cannot run offline.\n\nTool T can run offline.")).toEqual(["Tool T can run offline"]);
    // Offsets are kept.
    const text = "Example:\n\n    Tool T cannot run offline.\n\nTool T can run offline.";
    expect(proseOf(text)).toHaveLength(text.length);
    // An indented line that carries on a paragraph or a list item is text.
    expect(read("Tool T works offline. It syncs later\n    and Tool T cannot run offline.")).toHaveLength(1);
    expect(read("- Notes:\n\n    Tool T cannot run offline.")).toEqual(["Tool T cannot run offline"]);
    // A line of an indented block is code whatever it holds, a fence too.
    expect(read("Example:\n\n    x = 1\n    ```\n\nTool T cannot run offline.")).toEqual(["Tool T cannot run offline"]);
  });

  it("does not read code in a span that crosses a line break", () => {
    const text = "See `An example\nTool T cannot run offline.\nEnd of example` here.\n\nTool T can run offline.";
    expect(polarClaims(claimProseOf(text), "tool t").claims.map((c) => c.excerpt)).toEqual(["Tool T can run offline"]);
    expect(proseOf(text)).not.toContain("cannot");
    expect(proseOf(text)).toHaveLength(text.length);
  });

  it("reads a sentence wrapped over lines as one, but not across a list item, heading or table row", () => {
    const read = (text: string) => polarClaims(claimProseOf(text), "tool t").claims;
    const linux = read("Tool T can run offline\non Linux.");
    const windows = read("Tool T cannot run offline\non Windows.");
    expect(linux.map((c) => c.excerpt)).toEqual(["Tool T can run offline on Linux"]);
    expect(linux[0]!.key).not.toBe(windows[0]!.key);
    const text = "Tool T can run offline\non Linux.";
    expect(claimProseOf(text)).toHaveLength(text.length);
    // A list ending "or 21" on the next line is still a list.
    expect(versionClaims(claimProseOf("Service Z requires Java 17\nor 21."), "service z")).toEqual([]);
    // Each list item, heading and table row is a block of its own.
    expect(read("- Tool T can run offline\n- Tool T cannot sync").map((c) => c.excerpt)).toEqual(["- Tool T can run offline", "- Tool T cannot sync"]);
    expect(read("## Tool T can run offline\nTool T cannot sync.").map((c) => c.excerpt)).toEqual(["Tool T cannot sync"]);
    expect(read("Tool T cannot sync\n=====\nTool T can run offline.").map((c) => c.excerpt)).toEqual(["Tool T cannot sync", "Tool T can run offline"]);
    expect(claimProseOf("| a | b |\n|---|---|\n| Tool T | 2 GB |")).toContain("\n|---|---|\n");
    // A list item's wrapped line carries on the item.
    expect(read("- Tool T can run offline\n  on Linux.").map((c) => c.excerpt)).toEqual(["- Tool T can run offline   on Linux"]);
  });

  it("does not read a sentence with inline code, which says less without it", () => {
    // Without the code both would be "Tool T can use", one of them denied.
    expect(polarClaims(claimProseOf("Tool T can use `Postgres`."), "tool t").claims).toEqual([]);
    expect(polarClaims(claimProseOf("Tool T cannot use `SQLite`."), "tool t").claims).toEqual([]);
    expect(numberClaims(claimProseOf("The `alpha` service times out after 30 s."), units)).toEqual([]);
    // The sentences around it are read, at the same offsets.
    const text = "Tool T is rate limited. It reads `a.b` first. Tool T needs 2 GB.";
    const prose = claimProseOf(text);
    expect(prose).toHaveLength(text.length);
    expect(polarClaims(prose, "tool t").claims.map((c) => c.excerpt)).toEqual(["Tool T is rate limited"]);
    expect(numberClaims(prose, units).map((c) => c.excerpt)).toEqual(["Tool T needs 2 GB"]);
  });
});

describe("dates and versions", () => {
  it("compares dates at the precision both give", () => {
    expect(sameDate("2021-03-01", "2021-11-30")).toBe(false);
    expect(sameDate("2019-04-01", "2019")).toBe(true);
    expect(sameDate("2019", "2020")).toBe(false);
  });

  it("compares versions at the precision both give", () => {
    expect(sameVersion("17", "17.0.2")).toBe(true);
    expect(sameVersion("17", "21")).toBe(false);
    expect(sameVersion("3.10", "3.9")).toBe(false);
  });

  it("reads a requirement, and passes over lists and ranges", () => {
    expect(versionClaims("Service Z requires Java 17.", "service z")[0]).toMatchObject({ subject: "service z", version: "17", label: "requires java ?" });
    expect(versionClaims("It requires at least Node.js 18 or later.", "cli")[0]).toMatchObject({ label: "requires at least node.js ? or later" });
    expect(versionClaims("Service Z requires Java 17 or 21.", "service z")).toEqual([]);
    expect(versionClaims("Service Z requires Java 17-21.", "service z")).toEqual([]);
    // A requirement denied is not one: "does not require Java 17" and "… Java 21" agree.
    expect(versionClaims("Service Z does not require Java 17.", "service z")).toEqual([]);
    expect(versionClaims("Service Z doesn't need Java 21.", "service z")).toEqual([]);
    expect(versionClaims("Service Z no longer depends on Java 11.", "service z")).toEqual([]);
  });

  it("does not read a requirement said only to be possible", () => {
    // "may require Java 17" and "may require Java 21" are two possibilities, not a disagreement.
    expect(versionClaims("Service Z may require Java 17.", "service z")).toEqual([]);
    expect(versionClaims("Service Z might need Java 21.", "service z")).toEqual([]);
    expect(versionClaims("Service Z could depend on Java 11.", "service z")).toEqual([]);
    expect(versionClaims("Service Z would also require Java 21.", "service z")).toEqual([]);
    expect(versionClaims("Service Z possibly requires Java 17.", "service z")).toEqual([]);
    // A word that only holds the letters is not one.
    expect(versionClaims("Mayday requires Java 17.", "mayday")).toHaveLength(1);
  });

  it("does not read a question as a requirement", () => {
    expect(versionClaims("Service Z requires Java 17?", "service z")).toEqual([]);
    expect(versionClaims("Service Z requires Java 17？", "service z")).toEqual([]);
  });

  it("keeps a condition in parentheses in the requirement", () => {
    const linux = versionClaims("Service Z requires Java 17 (on Linux).", "service z")[0]!;
    const windows = versionClaims("Service Z requires Java 21 (on Windows).", "service z")[0]!;
    expect(linux.key).not.toBe(windows.key);
    expect(linux.key).toBe(versionClaims("Service Z requires Java 21 (on Linux).", "service z")[0]!.key);
  });
});

describe("statements and their negation", () => {
  const keyOf = (text: string, page = "page") => polarClaims(text, page).claims[0];

  it("keys the subject, the auxiliary and the whole rest of the sentence", () => {
    const yes = keyOf("The public API is rate limited.")!;
    const no = keyOf("The public API is not rate limited.")!;
    expect(yes.key).toBe(no.key);
    expect([yes.positive, no.positive]).toEqual([true, false]);
    expect(keyOf("The API is rate limited for external callers.")!.key).not.toBe(keyOf("The API is not rate limited for internal callers.")!.key);
    expect(keyOf("Tool T is rate limited.")!.key).not.toBe(keyOf("Tool T was not rate limited.")!.key);
  });

  it("reads an antonym as a negation", () => {
    const on = keyOf("Encryption at rest is enabled by default.")!;
    const off = keyOf("Encryption at rest is disabled by default.")!;
    expect(on.key).toBe(off.key);
    expect(off.positive).toBe(false);
    expect(keyOf("Feature F will be disabled in 2.0.")!.key).toBe(keyOf("Feature F will be enabled in 2.0.")!.key);
    expect(keyOf("Feature F is currently unsupported.")!.key).toBe(keyOf("Feature F is currently supported.")!.key);
  });

  it("does not read a question as the statement it asks about", () => {
    const negated = negatedIndex(polarClaims("Tool T does not support batch mode.", "tool t").doNegatives);
    expect(affirmedClaims("Tool T supports batch mode.", "tool t", negated)).toHaveLength(1);
    expect(affirmedClaims("Tool T supports batch mode?", "tool t", negated)).toEqual([]);
  });

  it("keeps a condition in parentheses in what is compared", () => {
    // "(on Linux)" and "(on Windows)" say where each holds: both can be true.
    expect(keyOf("Tool T can run offline (on Linux).")!.key).not.toBe(keyOf("Tool T cannot run offline (on Windows).")!.key);
    expect(keyOf("Tool T (on Linux) can run offline.")!.key).not.toBe(keyOf("Tool T (on Windows) cannot run offline.")!.key);
    expect(keyOf("Tool T can run offline (on Linux).")!.key).toBe(keyOf("Tool T cannot run offline (on Linux).")!.key);
    const negated = negatedIndex(polarClaims("Tool T does not support batch mode (on Windows).", "tool t").doNegatives);
    expect(affirmedClaims("Tool T supports batch mode (on Linux).", "tool t", negated)).toEqual([]);
    expect(affirmedClaims("Tool T supports batch mode (on Windows).", "tool t", negated)).toHaveLength(1);
  });

  it("reads an antonym as a negation only where it says what the subject is", () => {
    // The adjective describes what the subject has or does, not the subject: both can hold.
    const optional = keyOf("Plugin P has optional dependencies.")!;
    const required = keyOf("Plugin P has required dependencies.")!;
    expect([optional.positive, required.positive]).toEqual([true, true]);
    // What can be done is not denied by its opposite being possible too.
    const enable = keyOf("Tool T can be enabled.")!;
    const disable = keyOf("Tool T can be disabled.")!;
    expect([enable.positive, disable.positive]).toEqual([true, true]);
    expect(enable.key).not.toBe(disable.key);
    expect(keyOf("Tool T cannot be enabled.")!.key).toBe(enable.key);
    const unsupported = keyOf("Tool T can run unsupported versions.")!;
    expect(unsupported.positive).toBe(true);
    expect(unsupported.key).not.toBe(keyOf("Tool T can run supported versions.")!.key);
  });

  it("passes over questions, conditions, clauses before the subject and hedges", () => {
    expect(keyOf("Is the API rate limited?")).toBeUndefined();
    expect(keyOf("If the flag is set, the API is not rate limited.")).toBeUndefined();
    expect(keyOf("In version 1, Tool T is not rate limited.")).toBeUndefined();
    expect(keyOf("Tool T is not only fast but cheap.")).toBeUndefined();
  });

  it("reads a missing subject as the page, and a personal one as about the page", () => {
    expect(keyOf("- Does not support single sign-on.", "tool r")!.subject).toBe("tool r");
    expect(keyOf("You cannot change the region.", "free plan")!.subject).toBe("free plan you");
  });
});

describe("what a page is about", () => {
  it("takes aspect words off the end of a title", () => {
    expect(pageSubject("Refund Policy FAQ")).toBe("refund policy");
    expect(pageSubject("Product X Release Notes")).toBe("product x");
    expect(pageSubject("Kafka Streams")).toBe("kafka streams");
    expect(pageSubject("Overview")).toBe("overview");
  });

  it("does not take a generic title as an identity", () => {
    expect(pageIdentities("Overview", {})).toEqual([]);
    expect(pageIdentities("Billing Service", { aliases: ["Billing", "FAQ"] })).toEqual(["billing service", "billing"]);
  });
});

describe("in a wiki", () => {
  let root: string;
  let wiki: Wiki;
  const page = (title: string, body: string, extra = "") => `---\ntitle: ${title}\ntype: concept\ntags: [gateway]\n${extra}---\n${body}\n`;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "claims-"));
    Wiki.init(root);
    wiki = new Wiki(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("uses the units in lint.units", () => {
    wiki.write("gateway.md", page("Gateway", "The gateway handles 2 krps."));
    wiki.write("gateway-load.md", page("Gateway Load Test", "The gateway handles 2500 rps."));
    expect(wiki.contradictionState().active).toEqual([]);

    const configPath = join(root, ".agent-wiki.yaml");
    const config = yaml.load(readFileSync(configPath, "utf-8")) as { lint: Record<string, unknown> };
    config.lint.units = ["rps", { name: "krps", as: "rps", factor: 1000 }];
    writeFileSync(configPath, yaml.dump(config));
    const configured = new Wiki(root);
    expect(configured.contradictionState().active).toMatchObject([{ kind: "number", claim: "the gateway handles ? rps" }]);
  });

  it("still takes a reconciliation page that names a number claim the way the rule labelled it before", () => {
    wiki.write("service-a.md", page("Service A", "Service A responds in 120 ms."));
    wiki.write("service-a-bench.md", page("Service A Benchmarks", "Service A responds in 180 ms."));
    const [found] = wiki.contradictionState().active;
    expect(found).toMatchObject({ kind: "number", claim: "service a responds in ? s" });

    wiki.write("reconciliation.md", `---\ntitle: Latency\ntype: synthesis\nreconciles: [service-a.md, service-a-bench.md]\nreconciled_claims: ["service a responds in ? s."]\n---\nSettled.\n`);
    const state = wiki.contradictionState();
    expect(state.active).toEqual([]);
    expect(state.reconciled.map((c) => c.claim)).toEqual(["service a responds in ? s."]);
  });

  it("does not set a bound against a bound the other way", () => {
    wiki.write("tool-t.md", page("Tool T", "Tool T latency is < 30 ms on a warm cache. Tool T memory is > 2 GB."));
    wiki.write("tool-t-notes.md", page("Tool T Notes", "Tool T latency is > 10 ms on a warm cache. Tool T memory is < 8 GB."));
    expect(wiki.contradictionState().active).toEqual([]);
    wiki.write("tool-t-notes.md", page("Tool T Notes", "Tool T latency is less than 50 ms on a warm cache."));
    expect(wiki.contradictionState().active.map((c) => c.kind)).toEqual(["number"]);
  });

  it("does not compare statements made under different conditions in their headings", () => {
    wiki.write("tool-t.md", page("Tool T", "## On Linux\n\nTool T can run offline. Tool T requires Java 17. Startup takes 30 ms.\n\n### Notes\n\nTool T supports batch mode."));
    wiki.write("tool-t-windows.md", page("Tool T Platforms", "## On Windows\n\nTool T cannot run offline. Tool T requires Java 21. Startup takes 60 ms.\n\n### Notes\n\nTool T does not support batch mode."));
    expect(wiki.contradictionState().active).toEqual([]);
  });

  it("compares each condition a page states, not only its first statement", () => {
    wiki.write("tool-t.md", page("Tool T", "## On Linux\n\nTool T can run offline.\n\n## On Windows\n\nTool T cannot run offline."));
    wiki.write("tool-t-platforms.md", page("Tool T Platforms", "## On Linux\n\nTool T can run offline.\n\n## On Windows\n\nTool T can run offline."));
    const found = wiki.contradictionState().active;
    expect(found.map((c) => c.kind)).toEqual(["negation"]);
    expect([found[0]!.excerptA, found[0]!.excerptB].sort()).toEqual(["Tool T can run offline", "Tool T cannot run offline"]);
  });

  it("does not set a page's other condition against a statement it also makes", () => {
    wiki.write("tool-t.md", page("Tool T", "## Measured with a cold cache\n\nTool T startup takes 30 ms.\n\n## Measured with a warm cache\n\nTool T startup takes 5 ms."));
    wiki.write("tool-t-notes.md", page("Tool T Notes", "Tool T startup takes 30 ms."));
    expect(wiki.contradictionState().active).toEqual([]);
    wiki.write("tool-t-notes.md", page("Tool T Notes", "Tool T startup takes 80 ms."));
    expect(wiki.contradictionState().active.map((c) => c.kind)).toEqual(["number"]);
  });

  it("still compares statements under headings that only name sections", () => {
    wiki.write("tool-t.md", page("Tool T", "## Features\n\nTool T can run offline. Tool T supports batch mode."));
    wiki.write("tool-t-limits.md", page("Tool T Limits", "## Limitations\n\nTool T cannot run offline. Tool T does not support batch mode."));
    expect(wiki.contradictionState().active.map((c) => c.kind).sort()).toEqual(["negation", "negation"]);
  });

  it("compares frontmatter only between pages of one type about one thing", () => {
    wiki.write("billing.md", page("Billing Service", "Sends invoices.", "owner: team-a\ntier: 1\n"));
    wiki.write("billing-2.md", page("Billing", "Charges cards.", "aliases: [Billing Service]\nowner: team-b\ntier: 1\nupdated: 2020-01-01\n"));
    wiki.write("billing-guide.md", `---\ntitle: Billing Service\ntype: guide\ntags: [gateway]\nowner: sre\n---\nHow to restart it.\n`);
    const found = wiki.contradictionState().active;
    expect(found).toMatchObject([{ kind: "attribute", claim: "frontmatter owner", subject: "billing service" }]);
    expect([found[0]!.excerptA, found[0]!.excerptB].sort()).toEqual(["owner: team-a", "owner: team-b"]);
  });
});
