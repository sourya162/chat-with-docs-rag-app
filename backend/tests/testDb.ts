// The tests run on the host against the compose db published on localhost:5433.
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://ragapp:ragapp@localhost:5433/ragapp_test";

/** Tests drop and recreate the public schema: refuse anything that isn't a *_test database. */
export function assertIsTestDatabase(url: string): void {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing to run tests against "${dbName}": database name must end in _test.`);
  }
}
