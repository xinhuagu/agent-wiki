/**
 * How well code_parse and code_query read real COBOL and JCL (plan 4c).
 *
 * The facts in fixtures/code-accuracy-zopeneditor.yaml were read by hand off the IBM Z Open
 * Editor sample: who calls whom, which copybooks each program copies, which DD each file is
 * assigned to, the PERFORMs between paragraphs, the jobs, steps and datasets of the JCL, and
 * what an impact query should reach. This test parses the sample through the tools, reads
 * the same facts off what they produce, and scores each family by precision and recall.
 *
 * The sample is not copied into this repository. With CODE_ACCURACY_CORPUS set to a checkout
 * at the pinned commit (CI clones it), the report must equal the one in docs/code-accuracy.md:
 * a change that reads the sample better or worse shows up as a diff there. Write the new
 * report with CODE_ACCURACY_UPDATE=1 and say in the commit what moved and why.
 */

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import yaml from "js-yaml";
import { Wiki } from "../wiki.js";
import { handleTool } from "../server.js";
import { mergeGraphs, type KnowledgeGraph, type SerializedGraph } from "../code-graph.js";
import { withPlugins } from "./use-plugins.js";

const FAMILIES = [
  "calls",
  "copies",
  "files",
  "paragraphs",
  "performs",
  "jobs",
  "steps",
  "step_datasets",
  "program_datasets",
  "impact",
] as const;
type Family = (typeof FAMILIES)[number];

interface WorkspaceSpec {
  name: string;
  /** Path in the corpus → name in raw/ */
  files: Record<string, string>;
  expected: Partial<Record<Exclude<Family, "impact">, string[]>>;
  /** Node → the nodes an impact query from it should reach */
  impact?: Record<string, string[]>;
}

interface Spec {
  corpus: { repository: string; commit: string; license: string };
  workspaces: WorkspaceSpec[];
}

const SPEC_PATH = resolve(process.cwd(), "src/__tests__/fixtures/code-accuracy-zopeneditor.yaml");
const DOC_PATH = resolve(process.cwd(), "docs/code-accuracy.md");
const START = "<!-- code-accuracy:zopeneditor-sample:start -->";
const END = "<!-- code-accuracy:zopeneditor-sample:end -->";
const spec = yaml.load(readFileSync(SPEC_PATH, "utf-8")) as Spec;

/** A workspace's expected facts, impact written as `from => reached`. */
function expectedFacts(ws: WorkspaceSpec): Partial<Record<Family, string[]>> {
  const out: Partial<Record<Family, string[]>> = { ...ws.expected };
  if (ws.impact) out.impact = Object.entries(ws.impact).flatMap(([from, reached]) => reached.map((to) => `${from} => ${to}`));
  return out;
}

export interface Score {
  expected: number;
  found: number;
  correct: number;
  missed: string[];
  extra: string[];
}

export function score(expected: string[], found: string[]): Score {
  const want = new Set(expected);
  const got = new Set(found);
  return {
    expected: want.size,
    found: got.size,
    correct: [...got].filter((f) => want.has(f)).length,
    missed: [...want].filter((f) => !got.has(f)).sort(),
    extra: [...got].filter((f) => !want.has(f)).sort(),
  };
}

const pct = (n: number, d: number): string => (d === 0 ? "–" : `${Math.round((100 * n) / d)}%`);
const name = (id: string): string => id.slice(id.indexOf(":") + 1);

interface Observed {
  facts: Record<Family, string[]>;
  /** Warnings and errors in the merged graph, and impact queries that failed */
  problems: string[];
}

async function observe(corpus: string, ws: WorkspaceSpec): Promise<Observed> {
  const root = mkdtempSync(join(tmpdir(), "code-accuracy-"));
  try {
    return await withPlugins(async () => {
      const wiki = Wiki.init(root);
      for (const [from, to] of Object.entries(ws.files)) wiki.rawAdd(to, { content: readFileSync(join(corpus, from), "utf-8") });
      for (const file of Object.values(ws.files)) await handleTool(wiki, "code_parse", { path: file });

      const graphs: SerializedGraph[] = ["cobol", "jcl"]
        .map((plugin) => join(wiki.config.rawDir, "parsed", plugin, "knowledge-graph.json"))
        .filter((path) => existsSync(path))
        .map((path) => JSON.parse(readFileSync(path, "utf-8")) as SerializedGraph);
      const graph: KnowledgeGraph = mergeGraphs(graphs);
      const facts = Object.fromEntries(FAMILIES.map((f) => [f, [] as string[]])) as Record<Family, string[]>;
      const problems: string[] = [];

      for (const edge of graph.edges) {
        if (edge.kind === "CALLS") facts.calls.push(`${name(edge.from)} -> ${name(edge.to)}`);
        if (edge.kind === "COPIES") facts.copies.push(`${name(edge.from)} -> ${name(edge.to)}`);
        if (edge.kind === "READS_WRITES" && edge.from.startsWith("program:")) {
          const modes = (edge.metadata?.openModes as string[] | undefined) ?? [];
          facts.program_datasets.push(`${name(edge.from)} -> ${name(edge.to)}${modes.length ? ` (${modes.join(", ")})` : ""}`);
        }
      }

      for (const node of graph.nodes.values()) {
        const meta = node.metadata ?? {};
        if (node.kind === "Program" && Array.isArray(meta.files)) {
          for (const file of meta.files as Array<{ file: string; assign?: string; ddname?: string; openModes?: string[] }>) {
            facts.files.push(`${name(node.id)} ${file.file} -> ${file.ddname ?? file.assign} (${(file.openModes ?? []).join(", ")})`);
          }
        }
        if (node.kind === "Job") facts.jobs.push(`${node.sourceFile} ${name(node.id)}`);
        if (node.kind === "Step") {
          // The member the job is in: two members can hold jobs with the same name.
          const jobFile = graph.nodes.get(`job:${meta.job}`)?.sourceFile;
          const runs = graph.edges.filter((e) => e.kind === "EXECUTES" && e.from === node.id && e.to.startsWith("program:"));
          for (const run of runs) facts.steps.push(`${jobFile} ${meta.job} #${meta.order} ${meta.step} -> ${name(run.to)}`);
          const uses = graph.edges.filter((e) => e.kind === "READS_WRITES" && e.from === node.id);
          for (const use of uses) {
            const disp = (use.metadata?.disp as { status?: string } | undefined)?.status ?? "-";
            facts.step_datasets.push(`${meta.job}.${meta.step} ${use.metadata?.dd} -> ${name(use.to)} ${disp}`);
          }
        }
      }

      for (const file of Object.values(ws.files).filter((f) => /\.cbl$/i.test(f))) {
        const flow = JSON.parse((await handleTool(wiki, "code_query", { query_type: "procedure_flow", path: file })) as string) as {
          unit: { name: string };
          procedures: { paragraphs: Array<{ name: string }> };
          performs: Array<{ from: { name: string }; to: { name: string } }>;
        };
        for (const p of flow.procedures.paragraphs) facts.paragraphs.push(`${flow.unit.name} ${p.name}`);
        for (const p of flow.performs) facts.performs.push(`${flow.unit.name} ${p.from.name} -> ${p.to.name}`);
      }

      for (const from of Object.keys(ws.impact ?? {})) {
        try {
          const result = JSON.parse((await handleTool(wiki, "code_query", { query_type: "impact", node_id: from })) as string) as {
            impactedByDepth: Array<{ nodes: Array<{ node_id: string }> }>;
          };
          for (const level of result.impactedByDepth) for (const n of level.nodes) facts.impact.push(`${from} => ${n.node_id}`);
        } catch (err) {
          problems.push(`impact from ${from} failed: ${(err as Error).message}`);
        }
      }

      for (const d of graph.diagnostics) {
        if (d.severity === "info") continue;
        problems.push(`${d.severity}: ${d.message}${d.sourceFile ? ` (${d.sourceFile}${d.line ? `:${d.line}` : ""})` : ""}`);
      }
      return { facts, problems: problems.sort() };
    }, "cobol,jcl");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function renderWorkspace(ws: WorkspaceSpec, observed: Observed): { lines: string[]; scores: Array<[Family, Score]> } {
  const expected = expectedFacts(ws);
  const scores = FAMILIES.filter((f) => expected[f] !== undefined).map((f): [Family, Score] => [f, score(expected[f]!, observed.facts[f])]);
  const lines = [
    `### ${ws.name}`,
    "",
    `Files: ${Object.values(ws.files).join(", ")}.`,
    "",
    "| Facts | Expected | Found | Correct | Precision | Recall |",
    "|-------|---------:|------:|--------:|----------:|-------:|",
    ...scores.map(([f, s]) => `| ${f} | ${s.expected} | ${s.found} | ${s.correct} | ${pct(s.correct, s.found)} | ${pct(s.correct, s.expected)} |`),
    "",
  ];
  for (const [f, s] of scores) {
    if (s.missed.length === 0 && s.extra.length === 0) continue;
    lines.push(`<details><summary>${f}: ${s.missed.length} missed, ${s.extra.length} not expected</summary>`, "");
    for (const m of s.missed) lines.push(`- missed: \`${m}\``);
    for (const x of s.extra) lines.push(`- not expected: \`${x}\``);
    lines.push("", "</details>", "");
  }
  if (observed.problems.length > 0) {
    lines.push("Warnings and errors the tools reported:", "");
    for (const p of observed.problems) lines.push(`- ${p}`);
    lines.push("");
  }
  return { lines, scores };
}

async function report(corpus: string): Promise<string> {
  const parts: string[] = [];
  const totals = new Map<Family, Score>();
  for (const ws of spec.workspaces) {
    const { lines, scores } = renderWorkspace(ws, await observe(corpus, ws));
    parts.push(...lines);
    for (const [f, s] of scores) {
      const t = totals.get(f) ?? { expected: 0, found: 0, correct: 0, missed: [], extra: [] };
      totals.set(f, { ...t, expected: t.expected + s.expected, found: t.found + s.found, correct: t.correct + s.correct });
    }
  }
  const summary = [
    `Corpus: [${spec.corpus.repository.replace("https://github.com/", "")}](${spec.corpus.repository}) at \`${spec.corpus.commit.slice(0, 12)}\`.`,
    "",
    "| Facts | Expected | Found | Correct | Precision | Recall |",
    "|-------|---------:|------:|--------:|----------:|-------:|",
    ...FAMILIES.filter((f) => totals.has(f)).map((f) => {
      const t = totals.get(f)!;
      return `| ${f} | ${t.expected} | ${t.found} | ${t.correct} | ${pct(t.correct, t.found)} | ${pct(t.correct, t.expected)} |`;
    }),
    "",
  ];
  return [...summary, ...parts].join("\n").trimEnd() + "\n";
}

describe("accuracy on real COBOL and JCL", () => {
  it("scores a family by the facts found and missed", () => {
    expect(score(["a", "b", "c"], ["b", "c", "d", "d"])).toEqual({
      expected: 3,
      found: 3,
      correct: 2,
      missed: ["a"],
      extra: ["d"],
    });
  });

  it("has well-formed labels", () => {
    expect(spec.corpus.commit).toMatch(/^[0-9a-f]{40}$/);
    for (const ws of spec.workspaces) {
      expect(Object.keys(ws.files).length).toBeGreaterThan(0);
      for (const family of Object.keys(ws.expected)) expect(FAMILIES).toContain(family);
      for (const facts of Object.values(expectedFacts(ws))) expect(new Set(facts).size).toBe(facts!.length);
    }
  });

  const corpus = process.env.CODE_ACCURACY_CORPUS;
  it.runIf(Boolean(corpus))("reads the IBM Z Open Editor sample as docs/code-accuracy.md reports", async () => {
    const head = execFileSync("git", ["-C", corpus!, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
    expect(head, `CODE_ACCURACY_CORPUS must be checked out at ${spec.corpus.commit}`).toBe(spec.corpus.commit);
    const block = `${START}\n${await report(corpus!)}${END}`;
    const doc = readFileSync(DOC_PATH, "utf-8");
    const at = doc.indexOf(START);
    const end = doc.indexOf(END);
    expect(at, `${DOC_PATH} has no ${START} … ${END} block`).toBeGreaterThanOrEqual(0);
    const current = doc.slice(at, end + END.length);
    if (process.env.CODE_ACCURACY_UPDATE) {
      writeFileSync(DOC_PATH, doc.replace(current, block));
      return;
    }
    expect(current).toBe(block);
  }, 120_000);
});
