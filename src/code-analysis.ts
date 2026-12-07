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
  } | null;  /**
   * Optional: code_query types this plugin answers, beyond the ones every plugin
   * gets from the core (trace_variable, impact, procedure_flow, dataflow_edges).
   * COBOL answers `field_lineage`. code_query lists a plugin's query types, and
   * their parameters, only in a workspace that enables the plugin.
   */
  queries?: Record<string, CodeQuery>;
}

/** A code_query type a plugin answers. */
export interface CodeQuery {
  /** What the query returns, for code_query's description (one line). */
  description: string;
  /**
   * The parameters it reads, added to code_query's input schema. Start each
   * description with the query type in brackets (`[field_lineage] ...`), as the
   * core parameters do.
   */
  parameters?: Record<string, { type: string; description: string; enum?: string[] }>;
  /** True when it reads what a graph rebuild writes, so a batch rebuilds pending graphs first. */
  readsCompiledArtifacts?: boolean;
  /** The answer, returned to the caller as JSON. Throw an Error to refuse, with a message that says what to do. */
  run(args: Record<string, unknown>, context: CodeQueryContext): Promise<unknown> | unknown;
}

/** What a plugin's query can read. */
export interface CodeQueryContext {
  /** The id of the plugin the query runs for. */
  pluginId: string;
  /** The text of a file under raw/ (e.g. `parsed/cobol/field-lineage.json`), or null when there is none. */
  readRaw(path: string): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Plugin sets
// ---------------------------------------------------------------------------

/**
 * The plugins a workspace uses. The server builds one per workspace from the
 * plugins the workspace enables (see src/plugins.ts) and the ones registered
 * with registerPlugin; every lookup the code tools make goes through it.
 */
export class PluginSet {
  private readonly byId = new Map<string, CodeAnalysisPlugin>();

  constructor(plugins: Iterable<CodeAnalysisPlugin> = []) {
    for (const plugin of plugins) this.byId.set(plugin.id, plugin);
  }

  /** The plugin for a file, by its extension; null when no plugin here handles it. */
  forFile(filename: string): CodeAnalysisPlugin | null {
    if (!filename) return null;
    const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
    for (const plugin of this.byId.values()) {
      if (plugin.extensions.includes(ext)) return plugin;
    }
    return null;
  }

  get(id: string): CodeAnalysisPlugin | null {
    return this.byId.get(id) ?? null;
  }

  list(): CodeAnalysisPlugin[] {
    return [...this.byId.values()];
  }

  get size(): number {
    return this.byId.size;
  }

  /**
   * Plugins in the order their graphs are built: each after the plugins named in
   * its graphInputs. A cycle (or an input that is not in the set) is ignored.
   */
  inGraphOrder(): CodeAnalysisPlugin[] {
    const ordered: CodeAnalysisPlugin[] = [];
    const state = new Map<string, "visiting" | "done">();
    const visit = (plugin: CodeAnalysisPlugin): void => {
      if (state.get(plugin.id)) return;
      state.set(plugin.id, "visiting");
      for (const input of plugin.graphInputs ?? []) {
        const dependency = this.byId.get(input);
        if (dependency && !state.get(input)) visit(dependency);
      }
      state.set(plugin.id, "done");
      ordered.push(plugin);
    };
    for (const plugin of this.byId.values()) visit(plugin);
    return ordered;
  }

  /** Plugins that read `id`'s graph, directly or through another plugin, in build order. */
  readingGraph(id: string): CodeAnalysisPlugin[] {
    const affected = new Set<string>([id]);
    const out: CodeAnalysisPlugin[] = [];
    for (const plugin of this.inGraphOrder()) {
      if (plugin.id === id) continue;
      if ((plugin.graphInputs ?? []).some((input) => affected.has(input))) {
        affected.add(plugin.id);
        out.push(plugin);
      }
    }
    return out;
  }

  /** The plugins that answer a code_query type, in the set's order. */
  answering(queryType: string): CodeAnalysisPlugin[] {
    return this.list().filter((plugin) => plugin.queries?.[queryType] !== undefined);
  }
}

// ---------------------------------------------------------------------------
// Registered plugins
// ---------------------------------------------------------------------------

/**
 * Plugins registered in code. A program that embeds agent-wiki and registers a
 * plugin opts in by doing so: a registered plugin is in every workspace's set,
 * whatever the workspace enables. The plugins this package ships are not
 * registered; a workspace enables them by name (src/plugins.ts).
 */
const registered = new Map<string, CodeAnalysisPlugin>();

export function registerPlugin(plugin: CodeAnalysisPlugin): void {
  registered.set(plugin.id, plugin);
}

/** The registered plugins, as a set. */
export function registeredPlugins(): PluginSet {
  return new PluginSet(registered.values());
}

export function getPluginForFile(filename: string): CodeAnalysisPlugin | null {
  return registeredPlugins().forFile(filename);
}

/** The name a source file's parsed artifacts are saved under in raw/parsed/<lang>/: the
 *  plugin's, else the path without its extension. */
export function parsedArtifactStem(plugin: CodeAnalysisPlugin, filePath: string): string {
  return plugin.artifactStem ? plugin.artifactStem(filePath) : filePath.replace(/\.[^.]+$/, "");
}

export function getPlugin(id: string): CodeAnalysisPlugin | null {
  return registered.get(id) ?? null;
}

export function listPlugins(): CodeAnalysisPlugin[] {
  return [...registered.values()];
}

/** Registered plugins in graph order: see PluginSet.inGraphOrder. */
export function pluginsInGraphOrder(): CodeAnalysisPlugin[] {
  return registeredPlugins().inGraphOrder();
}

/** Registered plugins that read `id`'s graph: see PluginSet.readingGraph. */
export function pluginsReadingGraph(id: string): CodeAnalysisPlugin[] {
  return registeredPlugins().readingGraph(id);
}
