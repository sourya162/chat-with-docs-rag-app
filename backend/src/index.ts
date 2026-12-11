import { createApp } from "./app.js";
import { UPLOADS_DIR, loadConfig } from "./config.js";
import { runMigrations } from "./db/migrate.js";
import { createPool } from "./db/pool.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);

  const migrations = await runMigrations(pool);
  console.log(
    `[migrate] applied ${migrations.applied.length} (${migrations.applied.join(", ") || "none"}), ` +
      `${migrations.skipped.length} already applied, 0 pending`,
  );

  const app = createApp({ pool, auth: config.auth, uploadsDir: UPLOADS_DIR });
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
