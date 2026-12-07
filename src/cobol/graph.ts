/**
 * COBOL → code graph: canonical names of COBOL artifacts, and the bridge from
 * the COBOL model to the language-neutral graph in src/code-graph.ts (which
 * this module re-exports, so COBOL code keeps importing from here).
 */

import { basename } from "node:path";
import { withoutVersion } from "../raw-version.js";
import { KnowledgeGraphBuilder, canonicalNodeId, type ConfidenceLevel, type NodeKind } from "../code-graph.js";

export * from "../code-graph.js";


// ---------------------------------------------------------------------------
// Canonical ID resolution
// ---------------------------------------------------------------------------

/**
 * Strip COBOL source file extensions to produce the logical name.
 *
 * Design decision: the canonical node id for any COBOL artifact is its
 * **logical name without file extension**.  This matches how COBOL itself
 * resolves references — `COPY DATE-UTILS` refers to the logical name, not
 * a filename.  By normalising here we guarantee that:
 *
 *   1. A parsed copybook (DATE-UTILS.cpy → "DATE-UTILS") and a COPY
 *      reference (COPY DATE-UTILS → "DATE-UTILS") resolve to the SAME node.
 *   2. Programs with a PROGRAM-ID always use that id (already extension-free).
 *   3. Programs whose PROGRAM-ID is missing fall back to the filename
 *      stripped of its extension, consistent with copybook handling.
 *   4. A version suffix is dropped too: EMP-REC_v2.cpy is a new version of
 *      copybook EMP-REC (raw_ingest names a changed file that way).
 *
 * Supported extensions: .cbl, .cob, .cpy (case-insensitive).
 */
export function stripSourceExtension(filename: string): string {
  return basename(withoutVersion(filename)).replace(/\.(cpy|cbl|cob)$/i, "");
}

/**
 * Compute the canonical graph node id for a COBOL code model.
 *
 * - If programId is set (normal .cbl with PROGRAM-ID): use it as-is.
 * - Otherwise (standalone copybook, or .cbl missing PROGRAM-ID): strip
 *   the file extension from the basename of sourceFile to get the logical name.
 */
export function resolveCanonicalId(model: { programId: string; sourceFile: string }): string {
  return model.programId || stripSourceExtension(model.sourceFile);
}

/**
 * Canonicalize a copybook name for cross-reference lookup. Accepts either a
 * filename (`CUSTID.cpy`) or a logical name (`CUSTID`, the form used in
 * `COPY <name>` directives) and returns the uppercased basename without
 * extension. Lets us match `COPY CUSTID` from a program to the parsed
 * copybook model whose `sourceFile` is `CUSTID.cpy`.
 */
export function normalizeCopybookName(name: string): string {
  return resolveCanonicalId({ programId: "", sourceFile: name }).toUpperCase();
}


// ---------------------------------------------------------------------------
// COBOL model → graph population
// ---------------------------------------------------------------------------

import type { CobolCodeModel } from "./extractors.js";

/** A file of a program, as the graph keeps it for linking JCL DD statements to it. */
export interface ProgramFile {
  /** FD name */
  file: string;
  /** SELECT ... ASSIGN TO target, as written */
  assign: string;
  /** DD name the file is bound to at run time */
  ddname?: string;
  /** OPEN modes the program uses the file with: INPUT, OUTPUT, I-O, EXTEND */
  openModes: string[];
  line: number;
}

function programFiles(model: CobolCodeModel): ProgramFile[] {
  return (model.fileControl ?? []).map((entry) => {
    const modes = new Set<string>();
    for (const access of model.fileAccesses) {
      if (access.operation === "OPEN" && access.mode && access.file.toUpperCase() === entry.file.toUpperCase()) {
        modes.add(access.mode.toUpperCase());
      }
    }
    const file: ProgramFile = { file: entry.file, assign: entry.assign, openModes: [...modes].sort(), line: entry.loc.line };
    if (entry.ddname) file.ddname = entry.ddname;
    return file;
  });
}

/**
 * Populate a KnowledgeGraphBuilder from one or more COBOL code models.
 * This is the bridge between the COBOL-specific model and the universal graph.
 */
export function populateGraphFromCobol(
  builder: KnowledgeGraphBuilder,
  models: CobolCodeModel[],
): void {
  for (const model of models) {
    const logicalName = resolveCanonicalId(model);
    const isCpy = model.sourceFile.toLowerCase().endsWith(".cpy");
    const nodeKind: NodeKind = isCpy ? "Copybook" : "Program";
    const nodeId = canonicalNodeId(nodeKind, logicalName);

    // Add program/copybook node — resolved: true because we parsed the source
    builder.addNode({
      id: nodeId,
      kind: nodeKind,
      resolved: true,
      sourceFile: model.sourceFile,
      metadata: {
        divisions: model.divisions.map((d) => d.name),
        sectionCount: model.sections.length,
        paragraphCount: model.paragraphs.length,
        dataItemCount: model.dataItems.length,
        // The page code_parse writes for this file, so other plugins can link to it.
        wikiPage: isCpy
          ? `cobol/copybooks/${withoutVersion(model.sourceFile).replace(/\.(cpy|cbl|cob)$/i, "").toLowerCase()}.md`
          : `cobol/programs/${(model.programId || "UNKNOWN").toLowerCase()}.md`,
        ...(isCpy ? {} : { files: programFiles(model) }),
      },
    });

    // CALL edges → CALLS
    for (const call of model.calls) {
      const target = call.target;
      const isDynamic = !target.match(/^[A-Z0-9][-A-Z0-9]*$/i) || target.startsWith("WS-");
      const confidence: ConfidenceLevel = isDynamic ? "inferred-high" : "deterministic";
      const targetId = canonicalNodeId("Program", target);

      // Ensure target node exists — placeholder (resolved=false) until its source is parsed
      if (!builder.hasNode(targetId)) {
        builder.addNode({ id: targetId, kind: "Program", resolved: false });
      }

      builder.addEdge({
        from: nodeId,
        to: targetId,
        kind: "CALLS",
        confidence,
        evidence: {
          sourceFile: model.sourceFile,
          line: call.loc.line,
          reason: isDynamic
            ? `Dynamic CALL via variable (${call.fromParagraph})`
            : `Static CALL '${target}' in ${call.fromParagraph}`,
        },
        metadata: { fromParagraph: call.fromParagraph },
      });
    }

    // COPY edges → COPIES
    for (const copy of model.copies) {
      const copybookId = canonicalNodeId("Copybook", copy.copybook);

      // Ensure copybook node exists — placeholder (resolved=false) until its source is parsed
      if (!builder.hasNode(copybookId)) {
        builder.addNode({ id: copybookId, kind: "Copybook", resolved: false });
      }

      builder.addEdge({
        from: nodeId,
        to: copybookId,
        kind: "COPIES",
        confidence: "deterministic",
        evidence: {
          sourceFile: model.sourceFile,
          line: copy.loc.line,
          reason: `COPY ${copy.copybook}${copy.replacing ? " REPLACING ..." : ""}`,
        },
        metadata: copy.replacing ? { replacing: copy.replacing } : undefined,
      });
    }

    // File definitions → Dataset nodes + READS_WRITES edges
    for (const fd of model.fileDefinitions) {
      const datasetId = canonicalNodeId("Dataset", fd.fd);

      if (!builder.hasNode(datasetId)) {
        builder.addNode({
          id: datasetId,
          kind: "Dataset",
          resolved: true, // FD-backed: extracted from parsed source
          metadata: { recordName: fd.recordName },
        });
      } else {
        // Promote to resolved if previously created as placeholder
        const existing = builder.getNode(datasetId);
        if (existing && !existing.resolved) {
          existing.resolved = true;
        }
      }

      builder.addEdge({
        from: nodeId,
        to: datasetId,
        kind: "READS_WRITES",
        confidence: "deterministic",
        evidence: {
          sourceFile: model.sourceFile,
          line: fd.loc.line,
          reason: `FD ${fd.fd}${fd.recordName ? ` record ${fd.recordName}` : ""}`,
        },
        metadata: { recordName: fd.recordName },
      });
    }
  }
}

