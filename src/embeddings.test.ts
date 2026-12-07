import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  createEmbedder,
  EMBEDDING_INSTALL_HINT,
  EmbeddingUnavailableError,
  embeddingPackageLoader,
  findEmbeddingPackage,
} from "./embeddings.js";
import { SearchEngine } from "./search.js";
import { Wiki } from "./wiki.js";
import { handleTool } from "./server.js";

const notFound = (name: string) =>
  Object.assign(new Error(`Cannot find package '${name}' imported from /app/dist/embeddings.js`), { code: "ERR_MODULE_NOT_FOUND" });

/** A fake transformers.js module whose pipeline returns `vector` and records how it was made. */
function fakePackage(vector = [0.6, 0.8]) {
  const extractor = vi.fn(async () => ({ data: Float32Array.from(vector) }));
  const pipeline = vi.fn(async () => extractor);
  return { module: { pipeline }, pipeline, extractor };
}

/** Make the loader see only these packages. */
function installed(packages: Record<string, unknown>) {
  return vi.spyOn(embeddingPackageLoader, "load").mockImplementation(async (name: string) => {
    if (name in packages) {
      const found = packages[name];
      if (found instanceof Error) throw found;
      return found;
    }
    throw notFound(name);
  });
}

afterEach(() => vi.restoreAllMocks());

describe("findEmbeddingPackage", () => {
  it("prefers @huggingface/transformers", async () => {
    installed({ "@huggingface/transformers": fakePackage().module, "@xenova/transformers": fakePackage().module });
    expect((await findEmbeddingPackage()).name).toBe("@huggingface/transformers");
  });

  it("uses @xenova/transformers when it is the one installed, as before this change", async () => {
    installed({ "@xenova/transformers": { default: fakePackage().module } });
    expect((await findEmbeddingPackage()).name).toBe("@xenova/transformers");
  });

  it("says what to install when neither is there", async () => {
    installed({});
    const err = await findEmbeddingPackage().catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingUnavailableError);
    expect(err.message).toBe(EMBEDDING_INSTALL_HINT);
    expect(err.message).toContain("npm install @huggingface/transformers");
  });

  it("reports a package that is installed but fails to load, not 'not installed'", async () => {
    const broken = Object.assign(new Error("Cannot find module 'sharp-linux-x64.node'"), { code: "MODULE_NOT_FOUND" });
    installed({ "@huggingface/transformers": broken });
    await expect(findEmbeddingPackage()).rejects.toThrow(/@huggingface\/transformers is installed but did not load: Cannot find module 'sharp-linux-x64\.node'/);
  });

  it("reports a package without a pipeline function", async () => {
    installed({ "@huggingface/transformers": { something: 1 } });
    await expect(findEmbeddingPackage()).rejects.toThrow(/has no pipeline function/);
  });

  it("finds neither package in this repository, through Node's own import", () => {
    // Neither package is a dependency, so a plain install has none: this is what every
    // upgraded hybrid user sees until they install one. Vitest resolves import() itself and
    // fails differently, so this runs the module in plain Node, as the built server does.
    const module = pathToFileURL(join(import.meta.dirname, "embeddings.ts")).href;
    const out = execFileSync(process.execPath, [
      "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e",
      `const m = await import(${JSON.stringify(module)}); process.stdout.write(JSON.stringify(await m.embeddingStatus()));`,
    ], { encoding: "utf-8" });
    expect(JSON.parse(out)).toEqual({ available: false, reason: EMBEDDING_INSTALL_HINT });
  });
});

describe("createEmbedder", () => {
  it("asks @huggingface/transformers for the quantized model that @xenova/transformers loads by default", async () => {
    const hf = fakePackage([0.6, 0.8]);
    installed({ "@huggingface/transformers": hf.module });
    const embedder = await createEmbedder("Xenova/all-MiniLM-L6-v2");
    expect(hf.pipeline).toHaveBeenCalledWith("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" });
    const v = await embedder.embed("hello");
    expect(v[0]).toBeCloseTo(0.6);
    expect(v[1]).toBeCloseTo(0.8);
    expect(hf.extractor).toHaveBeenCalledWith("hello", { pooling: "mean", normalize: true });
  });

  it("passes no options to @xenova/transformers", async () => {
    const xe = fakePackage();
    installed({ "@xenova/transformers": xe.module });
    expect((await createEmbedder("m")).backend).toBe("@xenova/transformers");
    expect(xe.pipeline).toHaveBeenCalledWith("feature-extraction", "m", undefined);
  });

  it("names the model and package when the model does not load", async () => {
    const hf = fakePackage();
    hf.pipeline.mockRejectedValue(new Error("fetch failed"));
    installed({ "@huggingface/transformers": hf.module });
    const err = await createEmbedder("Xenova/all-MiniLM-L6-v2").catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingUnavailableError);
    expect(err.message).toBe("Could not load the embedding model Xenova/all-MiniLM-L6-v2 with @huggingface/transformers: fetch failed");
  });
});

describe("SearchEngine with embeddings", () => {
  const pages = [
    { path: "alpha.md", title: "Alpha Topic", type: "concept", tags: [], content: "alpha topic", sources: [], links: [], frontmatter: {} },
    { path: "beta.md", title: "Beta Topic", type: "concept", tags: [], content: "beta topic", sources: [], links: [], frontmatter: {} },
  ] as any[];

  it("loads the model once and tries again after a failure", async () => {
    const hf = fakePackage();
    const load = installed({});
    const engine = new SearchEngine();
    await expect(engine.embedText("x")).rejects.toBeInstanceOf(EmbeddingUnavailableError);
    load.mockImplementation(async () => hf.module); // the user installs the package
    await engine.embedText("x");
    await engine.embedText("y");
    expect(hf.pipeline).toHaveBeenCalledTimes(1);
  });

  it("falls back to BM25 and says why once on stderr", async () => {
    installed({});
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const engine = new SearchEngine();
    engine.setLoader(() => pages);
    engine.setConfig({ hybrid: true });
    engine.updateVector("alpha.md", [1, 0]);

    const first = await engine.searchHybrid("topic", 2);
    await engine.searchHybrid("alpha", 2);
    expect(first.map((r) => r.path).sort()).toEqual(["alpha.md", "beta.md"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toBe(`[agent-wiki] hybrid search is searching with BM25 only. ${EMBEDDING_INSTALL_HINT}`);
  });
});

describe("hybrid search without an embedding package", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "embeddings-"));
    Wiki.init(root);
    const cfg = join(root, ".agent-wiki.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf-8")}\nsearch:\n  hybrid: true\n`);
    installed({});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("stops a rebuild at once, says why, and keeps the stored vectors", async () => {
    const seed = new Wiki(root);
    seed.write("one.md", "---\ntitle: One\ntype: concept\n---\nFirst page.");
    seed.write("two.md", "---\ntitle: Two\ntype: concept\n---\nSecond page.");
    const stored = JSON.stringify({ model: seed.config.search.model, vectors: { "one.md": [1, 0] } });
    writeFileSync(seed.vectorIndexPath, stored);

    const wiki = new Wiki(root);
    const embed = vi.spyOn((wiki as any).searchEngine, "embedText");
    expect(await wiki.rebuildVectorIndex()).toEqual({ pagesProcessed: 0, errors: 0, unavailable: EMBEDDING_INSTALL_HINT });
    expect(embed).toHaveBeenCalledTimes(1);
    expect(readFileSync(wiki.vectorIndexPath, "utf-8")).toBe(stored);
  });

  it("reports it in wiki_config and in the rebuild result", async () => {
    const wiki = new Wiki(root);
    wiki.write("one.md", "---\ntitle: One\ntype: concept\n---\nFirst page.");
    const config = JSON.parse((await handleTool(wiki, "wiki_config", {})) as string);
    expect(config.search.embeddings).toEqual({ available: false, reason: EMBEDDING_INSTALL_HINT });

    const rebuilt = (await handleTool(wiki, "wiki_admin", { action: "rebuild" })) as string;
    expect(rebuilt).toContain(`Vector index not rebuilt: ${EMBEDDING_INSTALL_HINT}`);
    expect(existsSync(wiki.vectorIndexPath)).toBe(false);
  });
});
