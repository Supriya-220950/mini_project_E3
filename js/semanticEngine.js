const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';

let extractorPromise = null;
let semanticStatus = 'idle'; // 'idle' | 'loading' | 'ready' | 'unavailable'
let lastSemanticError = null;

export function getSemanticStatus() {
  return semanticStatus;
}

export function getLastSemanticError() {
  return lastSemanticError;
}

/**
 * Lazily initializes the local Transformers.js sentence-embedding pipeline in the browser.
 * No user documents or queries are ever sent to external AI services.
 */
export async function initSemanticModel() {
  if (extractorPromise) {
    return extractorPromise;
  }

  semanticStatus = 'loading';
  lastSemanticError = null;
  console.info(`[SemanticEngine] Loading local embedding model: ${MODEL_ID}`);

  extractorPromise = (async () => {
    try {
      const { pipeline, env } = await import('../vendor/transformers.web.min.js');
      env.useBrowserCache = true;
      env.allowLocalModels = false;

      const extractor = await pipeline('feature-extraction', MODEL_ID, {
        dtype: 'q8'
      });

      semanticStatus = 'ready';
      console.info(`[SemanticEngine] Model loaded successfully (${MODEL_ID}).`);
      return extractor;
    } catch (err) {
      semanticStatus = 'unavailable';
      lastSemanticError = err ? String(err.message || err) : 'Unknown model load failure';
      extractorPromise = null;
      console.warn('[SemanticEngine] Failed to load embedding model:', lastSemanticError);
      return null;
    }
  })();

  return extractorPromise;
}

/**
 * Converts a single text string into a normalized 384-dim sentence embedding array.
 */
export async function embedText(text) {
  const clean = String(text ?? '').trim();
  if (!clean) {
    return null;
  }

  const extractor = await initSemanticModel();
  if (!extractor) {
    console.warn('[SemanticEngine] Query embedding skipped; model unavailable.');
    return null;
  }

  const start = performance.now();
  const output = await extractor(clean, {
    pooling: 'mean',
    normalize: true
  });
  const vec = Array.from(output.data);
  console.info(
    `[SemanticEngine] Query embedded (${vec.length} dims) in ${Math.round(performance.now() - start)}ms.`
  );
  return vec;
}

/**
 * Computes cosine similarity between two L2-normalized embedding vectors.
 */
export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length || vecA.length === 0) {
    return 0;
  }

  let dot = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    dot += vecA[i] * vecB[i];
  }
  return dot;
}

/**
 * Builds the text representation used to embed an indexed entry.
 */
function buildEntryEmbeddingText(file, entry) {
  const parts = [file.fileName];
  if (entry.sheetName) {
    parts.push(entry.sheetName);
  }
  if (entry.text) {
    parts.push(entry.text);
  }
  return parts.join(' — ');
}

/**
 * Computes and attaches embeddings for any entries in `files` that do not yet have one.
 * Returns true if any new embeddings were generated.
 */
export async function ensureEmbeddingsForFiles(files) {
  const extractor = await initSemanticModel();
  if (!extractor) {
    return false;
  }

  let updated = false;
  let generatedCount = 0;
  let reusedCount = 0;

  for (const file of files) {
    for (const entry of file.entries || []) {
      if (entry.kind === 'header') {
        continue;
      }
      if (Array.isArray(entry.embedding) && entry.embedding.length > 0) {
        reusedCount += 1;
        continue;
      }

      const textToEmbed = buildEntryEmbeddingText(file, entry);
      if (!textToEmbed.trim()) {
        continue;
      }

      const output = await extractor(textToEmbed, {
        pooling: 'mean',
        normalize: true
      });
      entry.embedding = Array.from(output.data);
      generatedCount += 1;
      updated = true;
    }
  }

  console.info(
    `[SemanticEngine] Embeddings ready: ${generatedCount} generated, ${reusedCount} reused from cache.`
  );
  return updated;
}
