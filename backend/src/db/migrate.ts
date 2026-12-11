// Minimal forward-only migration runner.
// - pg_advisory_lock so two backends starting at once can't race
// - each .sql file runs once, in name order, inside its own transaction
// - an applied file whose contents later change is an error, not a silent skip
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type pg from "pg";

// Resolves to backend/migrations from both src/db (tests) and dist/db (container).
const DEFAULT_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
// Arbitrary constant key for pg_advisory_lock, unique to this app's migrations.
const LOCK_KEY = 728_461_001;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function runMigrations(pool: pg.Pool, dir: string = DEFAULT_DIR): Promise<MigrationResult> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const client = await pool.connect();
  const result: MigrationResult = { applied: [], skipped: [] };

  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        sha256     text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ name: string; sha256: string }>(
      "SELECT name, sha256 FROM schema_migrations",
    );
    const appliedHashes = new Map(rows.map((r) => [r.name, r.sha256]));

    for (const name of files) {
      const sql = await readFile(`${dir}/${name}`, "utf8");
      const hash = createHash("sha256").update(sql).digest("hex");
      const previous = appliedHashes.get(name);

      if (previous !== undefined) {
        if (previous !== hash) {
          throw new Error(
            `Migration ${name} was changed after it was applied. Add a new migration instead (or wipe dev data with \`docker compose down -v\`).`,
          );
        }
        result.skipped.push(name);
        continue;
      }

      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)", [name, hash]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${name} failed: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
      result.applied.push(name);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
    client.release();
  }

  return result;
}
