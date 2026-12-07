/**
 * code_query says when what a result was read off is not the code as it is now: a file
 * changed after it was parsed, a newer version not parsed, a file never parsed, or a part
 * the parser could not read. Such a result is at most weak and names the files to parse.
 */

import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";
import { withPlugins } from "./__tests__/use-plugins.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function fresh(): Wiki {
  const dir = mkdtempSync(join(tmpdir(), "code-freshness-"));
  dirs.push(dir);
  return Wiki.init(dir);
}

const program = (name: string, body: string[]) => [
  "       IDENTIFICATION DIVISION.",
  `       PROGRAM-ID. ${name}.`,
  "       DATA DIVISION.",
  "       WORKING-STORAGE SECTION.",
  "       01 WS-COUNT PIC 9(4) VALUE 0.",
  "       01 WS-TOTAL PIC 9(6) VALUE 0.",
  "       PROCEDURE DIVISION.",
  "       MAIN-PARA.",
  ...body.map((line) => `           ${line}`),
  "           STOP RUN.",
].join("\n");

const ORDERS = program("ORDERS", ["MOVE WS-COUNT TO WS-TOTAL.", "CALL 'BILLING'."]);
const BILLING = program("BILLING", ["ADD 1 TO WS-COUNT."]);

/** Files in raw/ never change through the tools; a tool that keeps raw/ in step with a
 *  repository may rewrite one, and its sidecar's hash with it. */
function rewriteRaw(wiki: Wiki, name: string, content: string): void {
  const file = join(wiki.config.rawDir, name);
  writeFileSync(file, content);
  const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
  writeFileSync(`${file}.meta.yaml`, readFileSync(`${file}.meta.yaml`, "utf-8").replace(/^sha256: .*$/m, `sha256: ${sha}`));
}

type Answer = {
  evidence: { confidence: string; abstain: boolean; rationale: string };
  freshness?: { current: boolean; total: number; files: Array<{ raw: string; reason: string; action: string; rests_on: boolean }> };
  summary?: Record<string, unknown>;
};

const ask = async (wiki: Wiki, args: Record<string, unknown>): Promise<Answer> =>
  JSON.parse((await handleTool(wiki, "code_query", args)) as string) as Answer;

describe("code_query: results read off one file", () => {
  it("are weak while the file has changed since it was parsed, and strong again once parsed", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS });
      await handleTool(wiki, "code_parse", { path: "ORDERS.cbl" });
      const before = await ask(wiki, { query_type: "dataflow_edges", path: "ORDERS.cbl" });
      expect(before.evidence.confidence).toBe("strong");
      expect(before.freshness).toBeUndefined();

      rewriteRaw(wiki, "ORDERS.cbl", ORDERS.replace("MOVE WS-COUNT TO WS-TOTAL.", "MOVE WS-TOTAL TO WS-COUNT."));
      const edges = await ask(wiki, { query_type: "dataflow_edges", path: "ORDERS.cbl" });
      expect(edges.evidence.confidence).toBe("weak");
      expect(edges.evidence.rationale).toContain("Not current: raw/ORDERS.cbl changed after it was parsed");
      expect(edges.freshness).toEqual({
        current: false,
        total: 1,
        files: [{
          raw: "ORDERS.cbl",
          reason: "raw/ORDERS.cbl changed after it was parsed: the result describes it as it was.",
          action: 'code_parse path:"ORDERS.cbl", then ask again.',
          rests_on: true,
        }],
      });
      expect((await ask(wiki, { query_type: "procedure_flow", path: "ORDERS.cbl" })).evidence.confidence).toBe("weak");
      expect((await ask(wiki, { query_type: "dataflow_edges", path: "ORDERS.cbl", field: "WS-COUNT", transitive: true }))
        .freshness?.total).toBe(1);
      // A trace reads the file itself, as it is now.
      const trace = await ask(wiki, { query_type: "trace_variable", path: "ORDERS.cbl", variable: "WS-TOTAL" });
      expect(trace.evidence.confidence).toBe("strong");
      expect(trace.freshness).toBeUndefined();

      await handleTool(wiki, "code_parse", { path: "ORDERS.cbl" });
      const after = await ask(wiki, { query_type: "dataflow_edges", path: "ORDERS.cbl" });
      expect(after.evidence.confidence).toBe("strong");
      expect(after.freshness).toBeUndefined();
    }, "cobol");
  });

  it("say so when the question names an earlier version of the file", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS });
      await handleTool(wiki, "code_parse", { path: "ORDERS.cbl" });
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS.replace("CALL 'BILLING'.", "CALL 'INVOICE'."), autoVersion: true });

      const old = await ask(wiki, { query_type: "dataflow_edges", path: "ORDERS.cbl" });
      expect(old.evidence.confidence).toBe("weak");
      expect(old.freshness?.files).toEqual([{
        raw: "ORDERS_v2.cbl",
        reason: "raw/ORDERS_v2.cbl is a newer version of raw/ORDERS.cbl: the result describes the earlier one.",
        action: 'code_parse path:"ORDERS_v2.cbl", then ask again with path:"ORDERS_v2.cbl".',
        rests_on: true,
      }]);
      const trace = await ask(wiki, { query_type: "trace_variable", path: "ORDERS.cbl", variable: "WS-TOTAL" });
      expect(trace.evidence.confidence).toBe("weak");
      // However the path is spelled.
      expect((await ask(wiki, { query_type: "dataflow_edges", path: "./ORDERS.cbl" })).freshness?.files[0]?.raw).toBe("ORDERS_v2.cbl");

      await handleTool(wiki, "code_parse", { path: "ORDERS_v2.cbl" });
      expect((await ask(wiki, { query_type: "dataflow_edges", path: "ORDERS.cbl" })).freshness?.files[0]?.action)
        .toBe('Ask again with path:"ORDERS_v2.cbl".');
      const latest = await ask(wiki, { query_type: "dataflow_edges", path: "ORDERS_v2.cbl" });
      expect(latest.evidence.confidence).toBe("strong");
      expect(latest.freshness).toBeUndefined();
    }, "cobol");
  });

  it("are weak when the parser could not read all of the file", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS });
      await handleTool(wiki, "code_parse", { path: "ORDERS.cbl" });
      const artifact = join(wiki.config.rawDir, "parsed/cobol/ORDERS.normalized.json");
      const model = JSON.parse(readFileSync(artifact, "utf-8"));
      model.diagnostics = [{ severity: "error", message: "unexpected token at line 9" }];
      writeFileSync(artifact, JSON.stringify(model));

      const edges = await ask(wiki, { query_type: "dataflow_edges", path: "ORDERS.cbl" });
      expect(edges.evidence.confidence).toBe("weak");
      expect(edges.evidence.rationale).toContain("The parser reported 1 error(s) in ORDERS.cbl (unexpected token at line 9)");
      expect((await ask(wiki, { query_type: "procedure_flow", path: "ORDERS.cbl" })).evidence.confidence).toBe("weak");
    }, "cobol");
  });
});

describe("code_query: results read off the graph", () => {
  it("are weak while a code file of the graph is not parsed as it is, naming the files the result rests on first", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS });
      wiki.rawAdd("BILLING.cbl", { content: BILLING });
      wiki.rawAdd("notes.md", { content: "Orders are billed nightly." });
      for (const path of ["ORDERS.cbl", "BILLING.cbl"]) await handleTool(wiki, "code_parse", { path });
      const parsed = await ask(wiki, { query_type: "impact", node_id: "BILLING" });
      expect(parsed.evidence.confidence).toBe("strong");
      expect(parsed.freshness).toBeUndefined();

      // A program nobody parsed may call BILLING too.
      wiki.rawAdd("SHIPPING.cbl", { content: program("SHIPPING", ["CALL 'BILLING'."]) });
      // ORDERS, which the answer names, has a newer version.
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS.replace("MOVE", "ADD 1 TO WS-COUNT. MOVE"), autoVersion: true });
      const impact = await ask(wiki, { query_type: "impact", node_id: "BILLING" });
      expect(impact.evidence.confidence).toBe("weak");
      expect(impact.evidence.rationale).toContain("Not current: 2 code files are not parsed as they are now, 1 of them named in the result");
      expect(impact.freshness?.total).toBe(2);
      expect(impact.freshness?.files).toEqual([
        {
          raw: "ORDERS_v2.cbl",
          reason: "raw/ORDERS_v2.cbl is a newer version of raw/ORDERS.cbl, the version parsed: the graph describes the earlier one.",
          action: 'code_parse path:"ORDERS_v2.cbl", then ask again.',
          rests_on: true,
        },
        {
          raw: "SHIPPING.cbl",
          reason: "raw/SHIPPING.cbl has not been parsed: what it holds is not in the graph.",
          action: 'code_parse path:"SHIPPING.cbl", then ask again.',
          rests_on: false,
        },
      ]);

      // Nothing found stays nothing found, with the reason it may be incomplete.
      const none = await ask(wiki, { query_type: "impact", node_id: "ORDERS" });
      expect(none.evidence).toMatchObject({ confidence: "absent", abstain: true });
      expect(none.evidence.rationale).toContain("Not current:");

      for (const path of ["ORDERS_v2.cbl", "SHIPPING.cbl"]) await handleTool(wiki, "code_parse", { path });
      const current = await ask(wiki, { query_type: "impact", node_id: "BILLING" });
      expect(current.evidence.confidence).toBe("strong");
      expect(current.freshness).toBeUndefined();
    }, "cobol");
  });

  it("count only the files of the graphs the question reads", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS });
      wiki.rawAdd("BILLING.cbl", { content: BILLING });
      for (const path of ["ORDERS.cbl", "BILLING.cbl"]) await handleTool(wiki, "code_parse", { path });
      wiki.rawAdd("NIGHTLY.jcl", { content: "//NIGHTLY JOB\n//BILL EXEC PGM=BILLING\n" });

      // The COBOL graph is not built from JCL; impact over every graph is.
      expect((await ask(wiki, { query_type: "impact", node_id: "BILLING", language: "cobol" })).evidence.confidence).toBe("strong");
      const all = await ask(wiki, { query_type: "impact", node_id: "BILLING" });
      expect(all.evidence.confidence).toBe("weak");
      expect(all.freshness?.files.map((f) => f.raw)).toEqual(["NIGHTLY.jcl"]);
    }, "cobol,jcl");
  });

  it("are weak when the job an impact reaches has a step that could not be expanded", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS });
      wiki.rawAdd("LOOP.proc", { content: "//LOOP PROC\n//L EXEC LOOP\n" });
      wiki.rawAdd("NIGHTLY.jcl", { content: "//NIGHTLY JOB\n//PREP EXEC LOOP\n//RUN EXEC PGM=ORDERS\n" });
      for (const path of ["ORDERS.cbl", "LOOP.proc", "NIGHTLY.jcl"]) await handleTool(wiki, "code_parse", { path });

      const impact = await ask(wiki, { query_type: "impact", node_id: "ORDERS" }) as Answer & {
        diagnostics: Array<{ severity: string; message: string; sourceFile?: string; nodes?: string[] }>;
      };
      expect(impact.summary).toMatchObject({ affectedNodes: 2, unresolvedNodes: 0, lowerConfidencePaths: 0, errorDiagnostics: 1 });
      // The error is in the PROC and its message names no node: it reaches the result through the job it was found in.
      expect(impact.diagnostics.find((d) => d.severity === "error")).toMatchObject({
        sourceFile: "LOOP.proc",
        nodes: ["job:NIGHTLY"],
      });
      expect(impact.diagnostics.find((d) => d.severity === "error")?.message).toContain("calls itself");
      expect(impact.evidence.confidence).toBe("weak");
      expect(impact.evidence.rationale).toContain("1 error(s) were reported on them");
    }, "cobol,jcl");
  });

  it("keep every job a shared PROC could not be expanded in when the graphs are merged", async () => {
    await withPlugins(async () => {
      const wiki = fresh();
      wiki.rawAdd("ORDERS.cbl", { content: ORDERS });
      wiki.rawAdd("SHIPPING.cbl", { content: program("SHIPPING", ["ADD 1 TO WS-COUNT."]) });
      wiki.rawAdd("LOOP.proc", { content: "//LOOP PROC\n//L EXEC LOOP\n" });
      wiki.rawAdd("NIGHTLY.jcl", { content: "//NIGHTLY JOB\n//PREP EXEC LOOP\n//RUN EXEC PGM=ORDERS\n" });
      wiki.rawAdd("WEEKLY.jcl", { content: "//WEEKLY JOB\n//PREP EXEC LOOP\n//SHIP EXEC PGM=SHIPPING\n" });
      for (const path of ["ORDERS.cbl", "SHIPPING.cbl", "LOOP.proc", "NIGHTLY.jcl", "WEEKLY.jcl"]) {
        await handleTool(wiki, "code_parse", { path });
      }

      // Both jobs report the same error at the same line of LOOP.proc: merged, it is one error about both.
      const impact = await ask(wiki, { query_type: "impact", node_id: "SHIPPING" }) as Answer & {
        diagnostics: Array<{ severity: string; nodes?: string[] }>;
      };
      expect(impact.summary).toMatchObject({ affectedNodes: 2, errorDiagnostics: 1 });
      expect(impact.diagnostics.find((d) => d.severity === "error")?.nodes).toEqual(["job:NIGHTLY", "job:WEEKLY"]);
      expect(impact.evidence.confidence).toBe("weak");
    }, "cobol,jcl");
  });
});
