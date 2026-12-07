import { describe, expect, it } from "vitest";
import { parseJcl, parseOperands, splitOperands, subparameters, unquote } from "../parser.js";
import { ddnameOf } from "../../cobol/parser.js";
import { parse as parseCobol } from "../../cobol/parser.js";
import { extractModel } from "../../cobol/extractors.js";

describe("parseJcl", () => {
  it("reads name, operation and operands, and drops comments and columns 72-80", () => {
    const ast = parseJcl(
      [
        "//PAYJOB   JOB (ACCT),'J SMITH',CLASS=A          A COMMENT              00010000",
        "//* a comment statement",
        "//STEP1    EXEC PGM=PAYCALC                                            00020000",
      ].join("\n"),
      "PAYJOB.jcl",
    );
    expect(ast.statements.map((s) => [s.name, s.op, s.operands])).toEqual([
      ["PAYJOB", "JOB", "(ACCT),'J SMITH',CLASS=A"],
      ["STEP1", "EXEC", "PGM=PAYCALC"],
    ]);
    expect(ast.diagnostics).toEqual([]);
  });

  it("joins continuation lines after a trailing comma, skipping comment lines between them", () => {
    const ast = parseJcl(
      [
        "//OUT      DD DSN=PROD.MASTER,      first part",
        "//* note",
        "//            DISP=(NEW,CATLG),",
        "//            SPACE=(CYL,(10,5))",
      ].join("\n"),
      "X.jcl",
    );
    expect(ast.statements).toHaveLength(1);
    expect(ast.statements[0]).toMatchObject({
      name: "OUT",
      op: "DD",
      operands: "DSN=PROD.MASTER,DISP=(NEW,CATLG),SPACE=(CYL,(10,5))",
      line: 1,
      endLine: 4,
    });
  });

  it("continues a quoted value from column 16 of the next line", () => {
    const head = "//S1       EXEC PGM=X,PARM='";
    const first = head + "A".repeat(71 - head.length);
    expect(first.length).toBe(71);
    const ast = parseJcl([first, "//             NOPQ'      comment"].join("\n"), "X.jcl");
    expect(ast.statements[0]!.operands).toBe(`PGM=X,PARM='${"A".repeat(71 - head.length)}NOPQ'`);
  });

  it("keeps in-stream data with its DD and never reads it as statements", () => {
    const ast = parseJcl(
      [
        "//S1   EXEC PGM=SORT",
        "//SYSIN DD *",
        "  SORT FIELDS=(1,10,CH,A)",
        "//S2   EXEC PGM=IEFBR14",
        "//IN   DD DATA,DLM=@@",
        "//NOT A STATEMENT",
        "@@",
        "//S3   EXEC PGM=X",
      ].join("\n"),
      "X.jcl",
    );
    expect(ast.statements.map((s) => s.name)).toEqual(["S1", "SYSIN", "S2", "IN", "S3"]);
    expect(ast.statements[1]!.instream).toEqual({ lines: ["  SORT FIELDS=(1,10,CH,A)"], total: 1 });
    expect(ast.statements[3]!.instream).toEqual({ lines: ["//NOT A STATEMENT"], total: 1 });
  });

  it("ends DD * data at the next statement also when DLM names another delimiter, as JES2 does", () => {
    const ast = parseJcl(
      [
        "//ONE  EXEC PGM=IKJEFT01",
        "//SYSTSIN DD *,DLM=@@",
        " RUN PROGRAM(PAYDB2)",
        "/* IS DATA HERE",
        "//TWO  EXEC PGM=PAYROLL",
        "//IN   DD DSN=PROD.IN,DISP=SHR",
        "//THREE EXEC PGM=X",
        "//SYSIN DD *,DLM=@@",
        " CARD",
        "@@",
        "//FOUR EXEC PGM=Y",
      ].join("\n"),
      "X.jcl",
    );
    expect(ast.statements.map((s) => s.name)).toEqual(["ONE", "SYSTSIN", "TWO", "IN", "THREE", "SYSIN", "FOUR"]);
    expect(ast.statements[1]!.instream).toEqual({ lines: [" RUN PROGRAM(PAYDB2)", "/* IS DATA HERE"], total: 2 });
    expect(ast.statements[5]!.instream).toEqual({ lines: [" CARD"], total: 1 });
  });

  it("reads data with no DD in front of it as SYSIN, as the system does", () => {
    const ast = parseJcl(["//S1 EXEC PGM=X", "DATA LINE 1", "DATA LINE 2", "/*"].join("\n"), "X.jcl");
    expect(ast.statements[1]).toMatchObject({ name: "SYSIN", op: "DD", operands: "*", instream: { total: 2 } });
    expect(ast.diagnostics[0]!.message).toContain("read as //SYSIN DD *");
  });

  it("reads an IF condition with blanks and continuation up to THEN", () => {
    const ast = parseJcl(
      ["//         IF (STEP1.RC = 0 &", "//            STEP2.RC < 8) THEN", "//         ELSE", "//         ENDIF"].join("\n"),
      "X.jcl",
    );
    expect(ast.statements.map((s) => [s.op, s.operands])).toEqual([
      ["IF", "(STEP1.RC = 0 & STEP2.RC < 8)"],
      ["ELSE", ""],
      ["ENDIF", ""],
    ]);
  });

  it("marks the null statement and warns about a comma that nothing continues", () => {
    const ast = parseJcl(["//S1 EXEC PGM=X,", "//NEXT DD DUMMY", "//"].join("\n"), "X.jcl");
    expect(ast.statements.map((s) => s.op)).toEqual(["EXEC", "DD", "NULL"]);
    expect(ast.diagnostics.some((d) => d.message.includes("ends with a comma"))).toBe(true);
  });
});

describe("operands", () => {
  it("splits on commas outside quotes and parentheses", () => {
    expect(splitOperands("DSN=A.B,DISP=(NEW,CATLG),PARM='X,Y'")).toEqual(["DSN=A.B", "DISP=(NEW,CATLG)", "PARM='X,Y'"]);
  });

  it("separates positional and keyword operands, keeping step qualifiers on keys", () => {
    expect(parseOperands("MYPROC,HLQ=TEST,PARM.STEP1='A=1'")).toEqual({
      positional: ["MYPROC"],
      keywords: { HLQ: "TEST", "PARM.STEP1": "'A=1'" },
      order: ["HLQ", "PARM.STEP1"],
    });
  });

  it("reads subparameters and quoted values", () => {
    expect(subparameters("(NEW,CATLG,DELETE)")).toEqual(["NEW", "CATLG", "DELETE"]);
    expect(subparameters("(,PASS)")).toEqual(["", "PASS"]);
    expect(subparameters("SHR")).toEqual(["SHR"]);
    expect(unquote("'O''BRIEN'")).toBe("O'BRIEN");
  });
});

describe("COBOL FILE-CONTROL", () => {
  it("reads SELECT ... ASSIGN and the DD name the target binds", () => {
    const source = [
      "       IDENTIFICATION DIVISION.",
      "       PROGRAM-ID. X.",
      "       ENVIRONMENT DIVISION.",
      "       INPUT-OUTPUT SECTION.",
      "       FILE-CONTROL.",
      "           SELECT OPTIONAL EMP-FILE ASSIGN TO EMPFILE",
      "               ORGANIZATION IS SEQUENTIAL.",
      "           SELECT RPT-FILE ASSIGN UT-S-RPTOUT.",
      '           SELECT LOCAL-FILE ASSIGN TO "employee.dat".',
      "       DATA DIVISION.",
      "       FILE SECTION.",
      "       FD  EMP-FILE.",
      "       01  EMP-REC PIC X(80).",
      "       PROCEDURE DIVISION.",
      "           STOP RUN.",
    ].join("\n");
    const model = extractModel(parseCobol(source, "X.cbl"));
    expect(model.fileControl.map(({ file, assign, ddname }) => ({ file, assign, ddname }))).toEqual([
      { file: "EMP-FILE", assign: "EMPFILE", ddname: "EMPFILE" },
      { file: "RPT-FILE", assign: "UT-S-RPTOUT", ddname: "RPTOUT" },
      { file: "LOCAL-FILE", assign: "employee.dat", ddname: undefined },
    ]);
    expect(model.fileDefinitions.map((f) => f.fd)).toEqual(["EMP-FILE"]);
  });

  it("takes a DD name only from targets that can be one", () => {
    expect(ddnameOf("EMPFILE")).toBe("EMPFILE");
    expect(ddnameOf("S-EMPFILE")).toBe("EMPFILE");
    expect(ddnameOf("UT-S-EMPFILE")).toBe("EMPFILE");
    expect(ddnameOf("AS-VSAMDD")).toBe("VSAMDD");
    expect(ddnameOf("EMP-FILE")).toBeUndefined();
    expect(ddnameOf("TOOLONGNAME")).toBeUndefined();
  });
});
