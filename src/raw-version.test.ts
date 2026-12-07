import { describe, expect, it } from "vitest";
import { latestVersions, rawVersionOf, withoutVersion } from "./raw-version.js";

describe("raw version chains", () => {
  it("reads the chain and number from a file name", () => {
    expect(rawVersionOf("dir/report_v3.xlsx")).toEqual({ chain: "dir/report.xlsx", version: 3 });
    expect(rawVersionOf("dir/report.xlsx")).toEqual({ chain: "dir/report.xlsx", version: 1 });
    expect(withoutVersion("src/PAYPROC_v2.jcl")).toBe("src/PAYPROC.jcl");
    expect(withoutVersion("EMP-REC.cpy")).toBe("EMP-REC.cpy");
  });

  it("keeps the latest version of each chain, in the order given", () => {
    const models = [
      { sourceFile: "A.cbl" },
      { sourceFile: "B.cbl" },
      { sourceFile: "A_v3.cbl" },
      { sourceFile: "A_v2.cbl" },
      { sourceFile: "x/A.cbl" },
      { sourceFile: "A.cpy" },
    ];
    expect(latestVersions(models).map((m) => m.sourceFile)).toEqual(["B.cbl", "A_v3.cbl", "x/A.cbl", "A.cpy"]);
  });

  it("keeps a later version that is parsed while a newer one is not", () => {
    // A_v3.cbl is in raw/ but not parsed yet: what was parsed last still counts.
    expect(latestVersions([{ sourceFile: "A.cbl" }, { sourceFile: "A_v2.cbl" }]).map((m) => m.sourceFile)).toEqual(["A_v2.cbl"]);
  });
});
