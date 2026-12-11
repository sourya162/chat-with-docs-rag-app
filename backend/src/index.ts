import { createApp } from "./app.js";
import { UPLOADS_DIR, loadConfig } from "./config.js";
import { runMigrations } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { recoverInterruptedDocuments } from "./db/queries.js";
import { createBgeEmbedder, loadBgeTokenizer, warmBgeModel } from "./embedding/bge.js";
import type { EmbeddingModels } from "./embedding/types.js";
import { createIngestionQueue } from "./ingest/createIngestion.js";
import { INGEST_REASONS } from "./ingest/errors.js";
import { type AnswerGenerator, generateAnswer } from "./services/generation.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);

  const migrations = await runMigrations(pool);
  console.log(
    `[migrate] applied ${migrations.applied.length} (${migrations.applied.join(", ") || "none"}), ` +
      `${migrations.skipped.length} already applied, 0 pending`,
  );

  // The ingestion queue lives in memory: rows left 'processing' by a previous run will never finish.
  const recovered = await recoverInterruptedDocuments(pool, INGEST_REASONS.interrupted);
  console.log(`[ingest] restart recovery: ${recovered} interrupted document(s) marked error`);

  // One tokenizer + embedder for ingestion and search. Loaders are memoized in bge.ts and retry after a failure.
  const loadModels = async (): Promise<EmbeddingModels> => {
    const tokenizer = await loadBgeTokenizer();
    return { tokenizer, embedder: createBgeEmbedder(tokenizer) };
  };
  const ingestion = createIngestionQueue({ pool, uploadsDir: UPLOADS_DIR, loadModels });
  // Load the model in the background so the first upload doesn't wait for the download (first run only).
  const warmStart = Date.now();
  warmBgeModel().then(
    () => console.log(`[embedding] model ready in ${Date.now() - warmStart} ms`),
    (err: unknown) => console.error(`[embedding] model failed to load: ${err instanceof Error ? err.name : "unknown"}; retried on the next upload`),
  );

  const search = { loadModels };
  // Document text goes to Gemini's free tier (may be used to improve Google's products): test documents only.
  const geminiDeps = { apiKey: config.geminiApiKey, model: config.answerModel };
  const generator: AnswerGenerator = { generateAnswer: (prompt) => generateAnswer(prompt, geminiDeps) };
  const app = createApp({ pool, auth: config.auth, uploadsDir: UPLOADS_DIR, ingestion, search, generator });
  const server = app.listen(config.port, () => {
    console.log(`[server] listening on :${config.port}`);
  });

  const shutdown = (signal: string): void => {
    console.log(`[server] ${signal} received, shutting down`);
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  console.error("[server] failed to start:", err instanceof Error ? err.message : err);
  process.exit(1);
});
