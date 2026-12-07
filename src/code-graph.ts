/**
 * Code graph — the language-neutral graph every code-analysis plugin builds.
 *
 * Nodes: Program, Copybook, Job, Step, Dataset
 * Edges: CALLS, COPIES, EXECUTES, READS_WRITES
 *
 * Each edge carries a confidence tier and evidence provenance. Plugins
 * populate it through the builder API (COBOL: src/cobol/graph.ts; JCL:
 * src/jcl/graph.ts); the core reads, merges and queries it, and never
 * imports a plugin to do so.
 */

// ---------------------------------------------------------------------------
// Confidence model (3-tier)
// ---------------------------------------------------------------------------

/**
 * Three-tier confidence model for relationship edges.
 *
 * - deterministic: parsed directly from source — no inference
 * - inferred-high: dynamic but target is resolvable/unique
 * - inferred-low:  heuristic match, naming convention, or guess
 */
export type ConfidenceLevel = "deterministic" | "inferred-high" | "inferred-low";

export interface Evidence {
  /** Source file where this relationship was found */
  sourceFile: string;
  /** Line number in source (0 if not applicable) */
  line: number;
  /** Human-readable reason for the confidence level */
  reason?: string;
}

// ---------------------------------------------------------------------------
// Node types
// ---------------------------------------------------------------------------

export type NodeKind = "Program" | "Copybook" | "Job" | "Step" | "Dataset";

export interface GraphNode {
  /** Unique identifier (e.g. program-id, copybook name, job name) */
  id: string;
  /** Node type */
  kind: NodeKind;
  /**
   * Whether this node was backed by a parsed source artifact.
   *
   * - `true`  — created from a parsed source file (has sourceFile + metadata).
   * - `false` — placeholder created from a CALL/COPY/EXEC reference whose
   *             target was never parsed.  Downstream consumers MUST treat
   *             unresolved nodes as uncertain — they represent references,
   *             not verified artifacts.
   *
   * Defaults to `false` when omitted (placeholder semantics).
   * The builder promotes a placeholder to resolved when a source-backed
   * addNode() call supplies the same id with `resolved: true`.
   */
  resolved?: boolean;
  /** Source file this node was extracted from (undefined for placeholders) */
  sourceFile?: string;
  /** Additional metadata (language, division count, etc.) */
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Edge types
// ---------------------------------------------------------------------------

export type EdgeKind = "CALLS" | "COPIES" | "EXECUTES" | "READS_WRITES";

export interface GraphEdge {
  /** Source node id */
  from: string;
  /** Target node id */
  to: string;
  /** Relationship type */
  kind: EdgeKind;
  /** Confidence level */
  confidence: ConfidenceLevel;
  /** Evidence chain */
  evidence: Evidence;
  /** Additional metadata (e.g. THRU target, REPLACING clauses, access mode) */
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Knowledge Graph
// ---------------------------------------------------------------------------

export interface KnowledgeGraph {
  /** All nodes keyed by id */
  nodes: Map<string, GraphNode>;
  /** All edges */
  edges: GraphEdge[];
  /** Diagnostics: unresolved references, ambiguities */
  diagnostics: GraphDiagnostic[];
}

export interface GraphDiagnostic {
  severity: "warning" | "error" | "info";
  message: string;
  sourceFile?: string;
  line?: number;
  /** Nodes the diagnostic is about that its message does not name (the job a PROC could not be expanded in, say). */
  nodes?: string[];
}

/** Get all edges from a given node in a built graph. */
export function graphEdgesFrom(graph: KnowledgeGraph, nodeId: string): GraphEdge[] {
  return graph.edges.filter((e) => e.from === nodeId);
}

/** Get all edges to a given node in a built graph. */
export function graphEdgesTo(graph: KnowledgeGraph, nodeId: string): GraphEdge[] {
  return graph.edges.filter((e) => e.to === nodeId);
}

/** Get nodes that directly depend on the given node (reverse lookup). */
export function graphDependentsOf(graph: KnowledgeGraph, nodeId: string): GraphNode[] {
  const fromIds = graphEdgesTo(graph, nodeId).map((e) => e.from);
  return [...new Set(fromIds)].map((id) => graph.nodes.get(id)).filter(Boolean) as GraphNode[];
}

/**
 * Impact analysis over a built graph: given a changed node, find all transitively
 * affected nodes grouped by reverse-dependency depth.
 */
export function graphImpactOf(graph: KnowledgeGraph, nodeId: string, maxDepth = 10): Map<number, GraphNode[]> {
  const result = new Map<number, GraphNode[]>();
  const visited = new Set<string>([nodeId]);
  let frontier = [nodeId];
  let depth = 0;

  while (frontier.length > 0 && depth < maxDepth) {
    depth++;
    const nextFrontier: string[] = [];
    const levelNodes: GraphNode[] = [];

    for (const id of frontier) {
      for (const dep of graphDependentsOf(graph, id)) {
        if (!visited.has(dep.id)) {
          visited.add(dep.id);
          nextFrontier.push(dep.id);
          levelNodes.push(dep);
        }
      }
    }

    if (levelNodes.length > 0) {
      result.set(depth, levelNodes);
    }
    frontier = nextFrontier;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

export class KnowledgeGraphBuilder {
  private nodes = new Map<string, GraphNode>();
  private edges: GraphEdge[] = [];
  private diagnostics: GraphDiagnostic[] = [];

  // ---- nodes --------------------------------------------------------------

  addNode(node: GraphNode): this {
    // Default resolved to false (placeholder) when omitted
    const resolved = node.resolved ?? false;
    const existing = this.nodes.get(node.id);
    if (existing) {
      // Merge metadata — don't overwrite, extend
      existing.metadata = { ...existing.metadata, ...node.metadata };
      if (node.sourceFile && !existing.sourceFile) {
        existing.sourceFile = node.sourceFile;
      }
      // Promote: if the new node is resolved, upgrade the existing one.
      // A placeholder (resolved=false) that later gets parsed becomes resolved.
      if (resolved && !existing.resolved) {
        existing.resolved = true;
      }
    } else {
      this.nodes.set(node.id, { ...node, resolved });
    }
    return this;
  }

  hasNode(id: string): boolean {
    return this.nodes.has(id);
  }

  getNode(id: string): GraphNode | undefined {
    return this.nodes.get(id);
  }

  // ---- edges --------------------------------------------------------------

  addEdge(edge: GraphEdge): this {
    this.edges.push({ ...edge });
    return this;
  }

  // ---- diagnostics --------------------------------------------------------

  addDiagnostic(diag: GraphDiagnostic): this {
    this.diagnostics.push(diag);
    return this;
  }

  // ---- queries ------------------------------------------------------------

  /** Get all edges from a given node */
  edgesFrom(nodeId: string): GraphEdge[] {
    return this.edges.filter((e) => e.from === nodeId);
  }

  /** Get all edges to a given node */
  edgesTo(nodeId: string): GraphEdge[] {
    return this.edges.filter((e) => e.to === nodeId);
  }

  /** Get all edges of a specific kind */
  edgesOfKind(kind: EdgeKind): GraphEdge[] {
    return this.edges.filter((e) => e.kind === kind);
  }

  /** Get nodes that directly depend on the given node (reverse lookup) */
  dependentsOf(nodeId: string): GraphNode[] {
    const fromIds = this.edgesTo(nodeId).map((e) => e.from);
    return [...new Set(fromIds)].map((id) => this.nodes.get(id)).filter(Boolean) as GraphNode[];
  }

  /** Get nodes that the given node depends on (forward lookup) */
  dependenciesOf(nodeId: string): GraphNode[] {
    const toIds = this.edgesFrom(nodeId).map((e) => e.to);
    return [...new Set(toIds)].map((id) => this.nodes.get(id)).filter(Boolean) as GraphNode[];
  }

  /**
   * Impact analysis: given a changed node, find all transitively affected nodes.
   * Uses BFS over reverse edges (dependentsOf).
   * Returns nodes grouped by distance from the changed node.
   */
  impactOf(nodeId: string, maxDepth = 10): Map<number, GraphNode[]> {
    const result = new Map<number, GraphNode[]>();
    const visited = new Set<string>([nodeId]);
    let frontier = [nodeId];
    let depth = 0;

    while (frontier.length > 0 && depth < maxDepth) {
      depth++;
      const nextFrontier: string[] = [];
      const levelNodes: GraphNode[] = [];

      for (const id of frontier) {
        for (const dep of this.dependentsOf(id)) {
          if (!visited.has(dep.id)) {
            visited.add(dep.id);
            nextFrontier.push(dep.id);
            levelNodes.push(dep);
          }
        }
      }

      if (levelNodes.length > 0) {
        result.set(depth, levelNodes);
      }
      frontier = nextFrontier;
    }

    return result;
  }

  // ---- build --------------------------------------------------------------

  build(): KnowledgeGraph {
    const validationDiagnostics: GraphDiagnostic[] = [];

    // Validate: warn about edges referencing non-existent nodes
    for (const edge of this.edges) {
      if (!this.nodes.has(edge.from)) {
        validationDiagnostics.push({
          severity: "warning",
          message: `Edge references unknown source node: ${edge.from}`,
          sourceFile: edge.evidence.sourceFile,
          line: edge.evidence.line,
        });
      }
      if (!this.nodes.has(edge.to)) {
        validationDiagnostics.push({
          severity: "warning",
          message: `Edge references unknown target node: ${edge.to} (unresolved ${edge.kind} from ${edge.from})`,
          sourceFile: edge.evidence.sourceFile,
          line: edge.evidence.line,
        });
      }
    }

    // Validate: surface unresolved nodes as diagnostics.
    // Nodes with resolved=false were created as placeholders from CALL/COPY
    // targets that were never backed by a parsed source file.  Collect the
    // referencing edges so the diagnostic carries provenance.
    for (const [id, node] of this.nodes) {
      if (!node.resolved) {
        const referencingEdges = this.edges.filter((e) => e.to === id);
        if (node.metadata?.systemProgram === true) {
          // An IBM utility (IEFBR14, SORT, IDCAMS, ...): there is no source to parse.
          validationDiagnostics.push({
            severity: "info",
            message: `${id} is a system program; it has no source to parse.`,
            sourceFile: referencingEdges[0]?.evidence.sourceFile,
            line: referencingEdges[0]?.evidence.line,
          });
          continue;
        }
        const referrers = referencingEdges.map((e) => e.from).join(", ");
        const firstRef = referencingEdges[0];
        validationDiagnostics.push({
          severity: "warning",
          message: `Unresolved ${node.kind} "${id}" — referenced by [${referrers}] but never parsed from source`,
          sourceFile: firstRef?.evidence.sourceFile,
          line: firstRef?.evidence.line,
        });
      }
    }

    return {
      nodes: new Map(this.nodes),
      edges: [...this.edges],
      diagnostics: [...this.diagnostics, ...validationDiagnostics],
    };
  }
}

// ---------------------------------------------------------------------------
// Canonical node ids
// ---------------------------------------------------------------------------

/**
 * Build a namespaced canonical node ID.
 *
 * Format: `kind:LOGICAL-NAME` (lowercase kind prefix).
 * Examples: "program:PAYROLL", "copybook:DATE-UTILS", "dataset:EMP-FILE"
 *
 * Prevents identity collisions between node kinds that share a logical name
 * and makes the kind immediately visible in serialized/displayed graphs.
 */
export function canonicalNodeId(kind: NodeKind, logicalName: string): string {
  return `${kind.toLowerCase()}:${logicalName}`;
}

/**
 * Extract the display label (logical name without kind prefix) from a
 * canonical node ID.  Returns the input unchanged if no prefix is present.
 */
export function displayLabel(canonicalId: string): string {
  const i = canonicalId.indexOf(":");
  return i >= 0 ? canonicalId.substring(i + 1) : canonicalId;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

export interface SerializedGraph {
  nodes: Array<GraphNode & { id: string }>;
  edges: GraphEdge[];
  diagnostics: GraphDiagnostic[];
}

/**
 * One graph from the graphs several plugins built (COBOL and JCL): nodes with
 * the same id become one (resolved if any is, metadata combined), and edges and
 * diagnostics found in more than one graph are kept once. A JCL step that runs
 * program:PAYROLL and the COBOL CALL to program:PAYROLL then meet, so impact
 * goes from a copybook through programs to the steps and jobs that run them.
 */
export function mergeGraphs(graphs: SerializedGraph[]): KnowledgeGraph {
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const diagnostics: GraphDiagnostic[] = [];
  const edgeKeys = new Set<string>();
  const diagnosticAt = new Map<string, number>();
  for (const graph of graphs) {
    for (const node of graph.nodes ?? []) {
      const existing = nodes.get(node.id);
      if (!existing) {
        nodes.set(node.id, { ...node, resolved: node.resolved ?? false, ...(node.metadata ? { metadata: { ...node.metadata } } : {}) });
        continue;
      }
      if (node.metadata) existing.metadata = { ...existing.metadata, ...node.metadata };
      if (node.resolved && !existing.resolved) {
        existing.resolved = true;
        if (node.sourceFile) existing.sourceFile = node.sourceFile;
      } else if (node.sourceFile && !existing.sourceFile) {
        existing.sourceFile = node.sourceFile;
      }
    }
    for (const edge of graph.edges ?? []) {
      const key = [edge.from, edge.to, edge.kind, edge.evidence.sourceFile, edge.evidence.line, edge.evidence.reason ?? ""].join("\u0000");
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      edges.push(edge);
    }
    for (const diag of graph.diagnostics ?? []) {
      const key = [diag.severity, diag.message, diag.sourceFile ?? "", diag.line ?? ""].join("\u0000");
      const at = diagnosticAt.get(key);
      if (at === undefined) {
        diagnosticAt.set(key, diagnostics.length);
        diagnostics.push(diag.nodes ? { ...diag, nodes: [...diag.nodes] } : diag);
        continue;
      }
      // The same PROC error found in two jobs is one diagnostic about both jobs.
      const kept = diagnostics[at]!;
      const extra = (diag.nodes ?? []).filter((id) => !kept.nodes?.includes(id));
      if (extra.length > 0) diagnostics[at] = { ...kept, nodes: [...(kept.nodes ?? []), ...extra] };
    }
  }
  // A placeholder that another graph resolved is no longer unresolved.
  const stale = (diag: GraphDiagnostic): boolean => {
    const m = diag.message.match(/^Unresolved \w+ "([^"]+)"/);
    return Boolean(m && nodes.get(m[1]!)?.resolved);
  };
  return { nodes, edges, diagnostics: diagnostics.filter((d) => !stale(d)) };
}

export function serializeGraph(graph: KnowledgeGraph): SerializedGraph {
  return {
    nodes: Array.from(graph.nodes.values()),
    edges: graph.edges,
    diagnostics: graph.diagnostics,
  };
}

export function deserializeGraph(data: SerializedGraph): KnowledgeGraph {
  const nodes = new Map<string, GraphNode>();
  for (const node of data.nodes) {
    nodes.set(node.id, node);
  }
  return {
    nodes,
    edges: data.edges,
    diagnostics: data.diagnostics,
  };
}

// ---------------------------------------------------------------------------
// Export formats
// ---------------------------------------------------------------------------

/** Export graph as Mermaid flowchart */
export function toMermaid(graph: KnowledgeGraph): string {
  const lines: string[] = ["graph LR"];
  const nodeStyles = new Map<NodeKind, string>([
    ["Program", ":::program"],
    ["Copybook", ":::copybook"],
    ["Job", ":::job"],
    ["Step", ":::step"],
    ["Dataset", ":::dataset"],
  ]);

  // Node declarations
  for (const [id, node] of graph.nodes) {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "_");
    const label = displayLabel(id);
    const shape = node.kind === "Program" ? `[${label}]`
      : node.kind === "Copybook" ? `([${label}])`
      : node.kind === "Dataset" ? `[(${label})]`
      : node.kind === "Job" ? `{{${label}}}`
      : `(${label})`;
    lines.push(`  ${safeId}${shape}`);
  }

  // Edge declarations
  for (const edge of graph.edges) {
    const from = edge.from.replace(/[^a-zA-Z0-9_-]/g, "_");
    const to = edge.to.replace(/[^a-zA-Z0-9_-]/g, "_");
    const label = edge.kind;
    const arrow = edge.confidence === "deterministic" ? "-->"
      : edge.confidence === "inferred-high" ? "-.->|?|"
      : "-..->|??|";
    lines.push(`  ${from} ${arrow} ${to}`);
  }

  // Style classes
  lines.push("");
  lines.push("  classDef program fill:#4A90D9,stroke:#2C5F8A,color:#fff");
  lines.push("  classDef copybook fill:#7B68EE,stroke:#5B48CE,color:#fff");
  lines.push("  classDef job fill:#F5A623,stroke:#D48B0F,color:#fff");
  lines.push("  classDef step fill:#F5D76E,stroke:#C9B458,color:#333");
  lines.push("  classDef dataset fill:#50C878,stroke:#3AA861,color:#fff");

  return lines.join("\n");
}

/** Export graph as DOT (Graphviz) */
export function toDot(graph: KnowledgeGraph): string {
  const lines: string[] = ["digraph KnowledgeGraph {"];
  lines.push("  rankdir=LR;");
  lines.push("  node [fontname=\"Helvetica\", fontsize=10];");
  lines.push("  edge [fontname=\"Helvetica\", fontsize=8];");

  const shapes: Record<NodeKind, string> = {
    Program: "box",
    Copybook: "ellipse",
    Job: "hexagon",
    Step: "parallelogram",
    Dataset: "cylinder",
  };

  const colors: Record<NodeKind, string> = {
    Program: "#4A90D9",
    Copybook: "#7B68EE",
    Job: "#F5A623",
    Step: "#F5D76E",
    Dataset: "#50C878",
  };

  // Nodes
  for (const [id, node] of graph.nodes) {
    const safeId = `"${id}"`;
    const label = displayLabel(id);
    const shape = shapes[node.kind] || "box";
    const color = colors[node.kind] || "#ccc";
    lines.push(`  ${safeId} [shape=${shape}, style=filled, fillcolor="${color}", label="${label}"];`);
  }

  // Edges
  for (const edge of graph.edges) {
    const from = `"${edge.from}"`;
    const to = `"${edge.to}"`;
    const style = edge.confidence === "deterministic" ? "solid"
      : edge.confidence === "inferred-high" ? "dashed"
      : "dotted";
    lines.push(`  ${from} -> ${to} [label="${edge.kind}", style=${style}];`);
  }

  lines.push("}");
  return lines.join("\n");
}
