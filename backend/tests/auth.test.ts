// Auth against ragapp_test over real HTTP: register, login, requireAuth, /auth/me.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { TEST_AUTH, type TestApp, request, startTestApp } from "./helpers.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

assertIsTestDatabase(TEST_DATABASE_URL);
const pool = createPool(TEST_DATABASE_URL);

// Everything sensitive a test sends or receives; asserted never to reach the console.
const secretsSeen = new Set<string>();
const consoleSpies = (["log", "error", "warn", "info"] as const).map((m) => vi.spyOn(console, m));

const PASSWORD = "correct horse battery";
secretsSeen.add(PASSWORD);

let app: TestApp;

beforeAll(async () => {
  await runMigrations(pool);
  app = await startTestApp({ pool, auth: TEST_AUTH });
});

beforeEach(async () => {
  await pool.query("TRUNCATE users CASCADE");
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

function register(json: unknown) {
  return request(`${app.url}/auth/register`, { json });
}

async function storedHash(email: string): Promise<string> {
  const { rows } = await pool.query<{ password_hash: string }>(
    "SELECT password_hash FROM users WHERE email = $1", [email],
  );
  const hash = rows[0]?.password_hash;
  if (hash === undefined) throw new Error(`no user ${email}`);
  secretsSeen.add(hash);
  return hash;
}

describe("POST /auth/register", () => {
  it("returns 201 with exactly {id, email} and stores a bcrypt hash, never the password", async () => {
    const res = await register({ email: "  Foo@Example.COM ", password: PASSWORD });
    expect(res.status).toBe(201);
    expect(res.contentType).toMatch(/application\/json/);
    expect(Object.keys(res.body as object).sort()).toEqual(["email", "id"]);
    expect(res.body).toMatchObject({ email: "foo@example.com" });

    const hash = await storedHash("foo@example.com");
    expect(hash).toMatch(/^\$2[aby]\$04\$/);
    expect(hash).not.toContain(PASSWORD);
    expect(res.text).not.toContain(hash);
    expect(res.text).not.toContain("password");
  });

  it("returns 409 for the same email in a different case / with whitespace", async () => {
    expect((await register({ email: "foo@x.com", password: PASSWORD })).status).toBe(201);
    const dup = await register({ email: " FOO@X.com ", password: "another password" });
    expect(dup.status).toBe(409);
    expect(dup.body).toEqual({ error: "email already registered" });
    expect((await pool.query("SELECT 1 FROM users")).rowCount).toBe(1);
  });

  describe("password length", () => {
    const cases: Array<[string, string, number]> = [
      ["7 chars", "a".repeat(7), 400],
      ["8 chars", "a".repeat(8), 201],
      ["72 ASCII bytes", "a".repeat(72), 201],
      ["73 ASCII bytes", "a".repeat(73), 400],
      ["25 x € (25 chars, 75 bytes)", "€".repeat(25), 400],
      ["24 x € (24 chars, 72 bytes)", "€".repeat(24), 201],
    ];
    for (const [name, password, status] of cases) {
      it(`${name} -> ${status}`, async () => {
        const res = await register({ email: "len@x.com", password });
        expect(res.status).toBe(status);
        if (status === 400) {
          expect(res.body).toEqual({ error: expect.stringMatching(/password must be/) });
        }
      });
    }
  });

  it("rejects bad input with 400 {error: string}", async () => {
    const bad: Array<{ json?: unknown; rawBody?: string; headers?: Record<string, string> }> = [
      { json: { email: "not-an-email", password: PASSWORD } },
      { json: { password: PASSWORD } },
      { json: { email: "a@x.com" } },
      { json: { email: 42, password: PASSWORD } },
      { json: { email: "a@x.com", password: 12345678 } },
      { json: [] },
      { rawBody: "{not json", headers: { "content-type": "application/json" } },
      { rawBody: "email=a@x.com", headers: { "content-type": "application/x-www-form-urlencoded" } },
      {},
    ];
    for (const init of bad) {
      const res = await request(`${app.url}/auth/register`, { method: "POST", ...init });
      expect(res.status, JSON.stringify(init)).toBe(400);
      expect(res.body, JSON.stringify(init)).toEqual({ error: expect.any(String) });
      expect(Object.keys(res.body as object)).toEqual(["error"]);
    }
    expect((await pool.query("SELECT 1 FROM users")).rowCount).toBe(0);
  });
});

describe("logging", () => {
  it("never logs passwords, hashes or tokens", () => {
    const logged = consoleSpies.flatMap((spy) => spy.mock.calls.flat().map((arg) => String(arg))).join("\n");
    for (const secret of secretsSeen) expect(logged).not.toContain(secret);
    expect(logged).not.toMatch(/\$2[aby]\$\d\d\$/);
    expect(logged).not.toMatch(/eyJ[A-Za-z0-9_-]+\.eyJ/);
  });
});
