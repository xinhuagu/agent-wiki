/**
 * Sentence embeddings for hybrid search, from whichever transformers.js package is installed.
 *
 * Neither package is a dependency of agent-wiki. They bring ONNX Runtime and sharp, several
 * hundred MB, to every install, while hybrid search is off by default. The old
 * @xenova/transformers also carries advisories (protobufjs, sharp, onnxruntime-web) that have
 * no fix in that line. So whoever turns hybrid search on installs a package next to agent-wiki:
 *
 *   npm install @huggingface/transformers   (maintained; used first)
 *   npm install @xenova/transformers        (the older name; used when it is the one present)
 *
 * Both are asked for the same quantized ONNX file of the model, so vectors stored with one
 * stay comparable with queries embedded by the other.
 */

export const EMBEDDING_PACKAGES = ["@huggingface/transformers", "@xenova/transformers"] as const;

export const EMBEDDING_INSTALL_HINT =
  "Hybrid search needs an embedding package installed next to agent-wiki: npm install @huggingface/transformers " +
  "(with npx: npx -y -p @agent-wiki/mcp -p @huggingface/transformers agent-wiki ...).";

/** No embedding package could be loaded. The message says what to install. */
export class EmbeddingUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingUnavailableError";
  }
}

/** Imports a package by name. Tests replace `load`: the real packages are large and fetch models. */
export const embeddingPackageLoader = {
  load: (name: string): Promise<unknown> => import(name),
};

export interface Embedder {
  /** The package that computes the embeddings. */
  backend: string;
  embed(text: string): Promise<number[]>;
}

type Pipeline = (task: string, model: string, options?: Record<string, unknown>) => Promise<
  (text: string, options: Record<string, unknown>) => Promise<{ data: ArrayLike<number> }>
>;

function isMissingPackage(err: unknown, name: string): boolean {
  const code = (err as { code?: string } | null)?.code;
  // Only the package itself missing; a package that is there but fails to load is reported.
  return (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") && String((err as Error).message).includes(`'${name}'`);
}

/** The first installed embedding package with a usable `pipeline`, without loading a model. */
export async function findEmbeddingPackage(): Promise<{ name: string; pipeline: Pipeline }> {
  const problems: string[] = [];
  for (const name of EMBEDDING_PACKAGES) {
    let mod: unknown;
    try {
      mod = await embeddingPackageLoader.load(name);
    } catch (err) {
      if (!isMissingPackage(err, name)) problems.push(`${name} is installed but did not load: ${(err as Error).message.replace(/\.$/, "")}`);
      continue;
    }
    const m = mod as { pipeline?: unknown; default?: { pipeline?: unknown } } | null;
    const pipeline = m?.pipeline ?? m?.default?.pipeline;
    if (typeof pipeline === "function") return { name, pipeline: pipeline as Pipeline };
    problems.push(`${name} has no pipeline function`);
  }
  throw new EmbeddingUnavailableError(problems.length ? `${EMBEDDING_INSTALL_HINT} ${problems.join("; ")}.` : EMBEDDING_INSTALL_HINT);
}

/** Load `model` with the first installed embedding package. The first call may download the model. */
export async function createEmbedder(model: string): Promise<Embedder> {
  const { name, pipeline } = await findEmbeddingPackage();
  // @xenova/transformers loads the quantized model by default; ask the newer package for the same file.
  const options = name === "@huggingface/transformers" ? { dtype: "q8" } : undefined;
  let extractor: Awaited<ReturnType<Pipeline>>;
  try {
    extractor = await pipeline("feature-extraction", model, options);
  } catch (err) {
    throw new EmbeddingUnavailableError(`Could not load the embedding model ${model} with ${name}: ${(err as Error).message}`);
  }
  return {
    backend: name,
    embed: async (text) => Array.from((await extractor(text, { pooling: "mean", normalize: true })).data),
  };
}

/** Whether an embedding package is installed, for status reports. Loads no model. */
export async function embeddingStatus(): Promise<{ available: true; package: string } | { available: false; reason: string }> {
  try {
    return { available: true, package: (await findEmbeddingPackage()).name };
  } catch (err) {
    return { available: false, reason: (err as Error).message };
  }
}
