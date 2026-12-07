/**
 * Code-analysis plugin system — language-agnostic model and plugin registry.
 *
 * The NormalizedCodeModel is the shared representation that all language
 * plugins emit. The core wiki layer consumes only this model, never
 * language-specific ASTs. This keeps COBOL/Java/JCL details out of wiki.ts
 * and server.ts.
 */

// ---------------------------------------------------------------------------
// Normalized code knowledge model (language-agnostic)
// ---------------------------------------------------------------------------

export interface SourceLocation {
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
}

/** A compilation unit, module, program, or class. */
export interface CodeUnit {
  name: string;
  kind: string;  // "program", "class", "module", "copybook", "job", ...
  language: string;
  sourceFile: string;
  loc?: SourceLocation;
}

/** A procedure, function, method, paragraph, or section. */
export interface CodeProcedure {
  name: string;
  kind: string;  // "paragraph", "section", "method", "function", ...
  parentUnit?: string;
  parentProcedure?: string;
  loc: SourceLocation;
}

/** A variable, field, data item, or constant. */
export interface CodeSymbol {
  name: string;
  kind: string;  // "variable", "field", "constant", "parameter", "condition", ...
  dataType?: string;
  parentSymbol?: string;
  loc: SourceLocation;
}

/** A relation between code elements. */
export interface CodeRelation {
  type: string;  // "call", "perform", "include", "import", "extends", "implements", ...
  from: string;
  to: string;
  loc: SourceLocation;
  metadata?: Record<string, unknown>;
}

/** A diagnostic or parser warning. */
export interface CodeDiagnostic {
  severity: "error" | "warning" | "info";
  message: string;
  loc?: SourceLocation;
}

/**
 * The normalized code model shared across all language plugins.
 * Every plugin must map its AST into this structure.
 */
export interface NormalizedCodeModel {
  units: CodeUnit[];
  procedures: CodeProcedure[];
  symbols: CodeSymbol[];
  relations: CodeRelation[];
  diagnostics: CodeDiagnostic[];
}

// ---------------------------------------------------------------------------
// Code summary (derived from NormalizedCodeModel)
// ---------------------------------------------------------------------------

export interface NormalizedCodeSummary {
  unitName: string;
  language: string;
  sourceFile: string;
  unitCount: number;
  procedureCount: number;
  symbolCount: number;
  relationsByType: Record<string, number>;
  diagnosticsByLevel: Record<string, number>;
}

export function summarizeModel(model: NormalizedCodeModel): NormalizedCodeSummary {
  const unit = model.units[0];
  const relationsByType: Record<string, number> = {};
  for (const r of model.relations) {
    relationsByType[r.type] = (relationsByType[r.type] ?? 0) + 1;
  }
  const diagnosticsByLevel: Record<string, number> = {};
  for (const d of model.diagnostics) {
    diagnosticsByLevel[d.severity] = (diagnosticsByLevel[d.severity] ?? 0) + 1;
  }
  return {
    unitName: unit?.name ?? "",
    language: unit?.language ?? "",
    sourceFile: unit?.sourceFile ?? "",
    unitCount: model.units.length,
    procedureCount: model.procedures.length,
    symbolCount: model.symbols.length,
    relationsByType,
    diagnosticsByLevel,
  };
}

// ---------------------------------------------------------------------------
// Variable reference (language-agnostic)
// ---------------------------------------------------------------------------

export type AccessMode = "read" | "write" | "both";

export interface VariableReference {
  variable: string;
  qualifiedName?: string;
  procedure: string;
  section: string;
  line: number;
  access: AccessMode;
  statement: string;
  verb: string;
}

// ---------------------------------------------------------------------------
// Plugin interface
// ---------------------------------------------------------------------------

export interface CodeAnalysisPlugin {
  /** Unique plugin identifier, e.g. "cobol" */
  id: string;
  /** Human-readable language names, e.g. ["COBOL"] */
  languages: string[];
  /** File extensions handled, e.g. [".cbl", ".cob", ".cpy"] */
  extensions: string[];
  /** Parse source into a language-specific AST (opaque to the core). */
  parse(source: string, filename: string): unknown;
  /** Normalize the AST into the shared model. */
  normalize(ast: unknown): NormalizedCodeModel;
  /** Generate wiki page content from the normalized model.
   *  The AST is passed so language plugins can use richer structures for
   *  full-fidelity pages (e.g. PIC clauses, level numbers) that the
   *  normalized model intentionally does not carry. */
  generateWikiPages(model: NormalizedCodeModel, sourceFile: string, ast?: unknown): Array<{ path: string; content: string }>;
  /** Optional: trace variable references. */
  traceVariable?(ast: unknown, variable: string): VariableReference[];
  /**
   * Optional: the name a source file's parsed artifacts are saved under in
   * raw/parsed/<lang>/ (<stem>.ast.json, <stem>.normalized.json, ...). The default
   * is the path without its extension. A plugin whose extensions may share a file
   * name (a job PAY.jcl and a PROC PAY.proc) keeps the extension.
   */
  artifactStem?(filePath: string): string;
  /**
   * Optional: extract a language-specific model richer than NormalizedCodeModel.
   * Returned object is persisted as <stem>.model.json alongside the normalized
   * artifacts. Plugins that need language-specific detail (e.g. COBOL PIC
   * clauses, Java annotations) should implement this.
   */
  extractLanguageModel?(ast: unknown): unknown;
  /**
   * Optional: rebuild an aggregated page from all previously parsed models
   * of this language (e.g. call graph, dependency map).
   * Called after each code_parse with the raw/parsed/<lang>/ directory path.
   * Return null to skip.
   */
  rebuildAggregatePages?(parsedDir: string): Array<{ path: string; content: string }>;
  /**
   * Optional: ids of other plugins whose compiled graph this plugin's graph
   * reads, for links between artifacts (a JCL step to the COBOL program it
   * runs). Those graphs are built first and passed to buildKnowledgeGraph as
   * `inputs.graphs[id]`; when one of them is rebuilt, this plugin's graph and
   * pages are rebuilt after it. The plugin reads the other plugin's graph, never
   * its parsed models.
   */
  graphInputs?: string[];
  /**
   * Optional: build a cross-file knowledge graph from all previously parsed
   * models.  Returns a serialised graph (persisted as JSON artifact) and any
   * wiki pages derived from it (e.g. system-map, diagnostics).
   * Called after each code_parse with the raw/parsed/<lang>/ directory path,
   * and with the graphs named in graphInputs that have been built.
   */
  buildKnowledgeGraph?(parsedDir: string, inputs?: { graphs: Record<string, unknown> }): {
    serialized: unknown;
    wikiPages: Array<{ path: string; content: string }>;
  } | null;
  /**
   * Optional: build additional machine-readable derived artifacts from all
   * previously parsed models of this language (e.g. lineage JSON, summary
   * tables) plus any wiki pages derived from them.
   * Artifact paths are relative to raw/parsed/<lang>/.
   *
   * `options.config` carries the full WikiConfig — plugins that need
   * project-local configuration (e.g., COBOL's `systemCalleesAdditional`
   * from #26 phase 2) read it from there. Optional and backward-compatible:
   * existing plugins ignore it.
   */
  buildDerivedArtifacts?(
    parsedDir: string,
    options?: { config?: import("./wiki.js").WikiConfig },
  ): {
    artifacts: Array<{ path: string; content: string }>;
    wikiPages: Array<{ path: string; content: string }>;
    staleArtifacts?: string[];
    staleWikiPages?: string[];
  } | null;
}

// ---------------------------------------------------------------------------
// Plugin registry
// ---------------------------------------------------------------------------

const plugins = new Map<string, CodeAnalysisPlugin>();

export function registerPlugin(plugin: CodeAnalysisPlugin): void {
  plugins.set(plugin.id, plugin);
}

export function getPluginForFile(filename: string): CodeAnalysisPlugin | null {
  if (!filename) return null;
  const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  for (const plugin of plugins.values()) {
    if (plugin.extensions.includes(ext)) return plugin;
  }
  return null;
}

export function getPlugin(id: string): CodeAnalysisPlugin | null {
  return plugins.get(id) ?? null;
}

export function listPlugins(): CodeAnalysisPlugin[] {
  return [...plugins.values()];
}

/**
 * Plugins in the order their graphs are built: each after the plugins named in
 * its graphInputs. A cycle (or an input that is not registered) is ignored.
 */
export function pluginsInGraphOrder(): CodeAnalysisPlugin[] {
  const ordered: CodeAnalysisPlugin[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (plugin: CodeAnalysisPlugin): void => {
    if (state.get(plugin.id)) return;
    state.set(plugin.id, "visiting");
    for (const input of plugin.graphInputs ?? []) {
      const dependency = plugins.get(input);
      if (dependency && !state.get(input)) visit(dependency);
    }
    state.set(plugin.id, "done");
    ordered.push(plugin);
  };
  for (const plugin of plugins.values()) visit(plugin);
  return ordered;
}

/** Plugins that read `id`'s graph, directly or through another plugin, in build order. */
export function pluginsReadingGraph(id: string): CodeAnalysisPlugin[] {
  const affected = new Set<string>([id]);
  const out: CodeAnalysisPlugin[] = [];
  for (const plugin of pluginsInGraphOrder()) {
    if (plugin.id === id) continue;
    if ((plugin.graphInputs ?? []).some((input) => affected.has(input))) {
      affected.add(plugin.id);
      out.push(plugin);
    }
  }
  return out;
}
