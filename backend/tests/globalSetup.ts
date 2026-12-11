import pg from "pg";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

// Fail loud (not skip) when Postgres isn't up, so a green run always means the DB was tested.
export default async function setup(): Promise<void> {
  assertIsTestDatabase(TEST_DATABASE_URL);
  const client = new pg.Client({ connectionString: TEST_DATABASE_URL, connectionTimeoutMillis: 3_000 });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : "connection refused";
    const safeUrl = TEST_DATABASE_URL.replace(/\/\/[^@]*@/, "//***@");
    throw new Error(
      `Postgres not reachable at ${safeUrl} (${reason}).\n` +
        "Start it with: docker compose up -d db   (from the repo root)\n" +
        "If the db volume predates the test database, recreate it: docker compose down -v",
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}
