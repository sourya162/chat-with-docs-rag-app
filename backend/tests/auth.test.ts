// Auth against ragapp_test over real HTTP: register, login, requireAuth, /auth/me.
import { tmpdir } from "node:os";
import { SignJWT, decodeJwt, decodeProtectedHeader } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyPassword } from "../src/auth/passwords.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { TEST_AUTH, type TestApp, recordingIngestion, request, startTestApp, fakeSearch, unusedGenerator } from "./helpers.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

assertIsTestDatabase(TEST_DATABASE_URL);
const pool = createPool(TEST_DATABASE_URL);

// Everything sensitive a test sends or receives; asserted never to reach the console.
const secretsSeen = new Set<string>();
const consoleSpies = (["log", "error", "warn", "info"] as const).map((m) => vi.spyOn(console, m));

const PASSWORD = "correct horse battery";
secretsSeen.add(PASSWORD);

// Real bcrypt compare, wrapped so tests can see which hash each login path compared against.
const verifySpy = vi.fn(verifyPassword);
let app: TestApp;

beforeAll(async () => {
  await runMigrations(pool);
  app = await startTestApp({ pool, auth: TEST_AUTH, verifyPassword: verifySpy, uploadsDir: tmpdir(), ingestion: recordingIngestion(), search: fakeSearch(), generator: unusedGenerator() });
});

beforeEach(async () => {
  await pool.query("TRUNCATE users CASCADE");
  verifySpy.mockClear();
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
      // emoji are 1 code point but 2 UTF-16 units and 4 UTF-8 bytes
      ["4 emoji (4 chars, 8 UTF-16 units)", "😀".repeat(4), 400],
      ["7 emoji (7 chars, 14 UTF-16 units)", "😀".repeat(7), 400],
      ["8 emoji (8 chars, 32 bytes)", "😀".repeat(8), 201],
      ["19 emoji (19 chars, 76 bytes)", "😀".repeat(19), 400],
      // NFC first: 7 decomposed é (14 code points) normalize to 7 composed é (7 code points)
      ["7 decomposed é (14 code points -> 7 after NFC)", "é".repeat(7), 400],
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

function login(json: unknown) {
  return request(`${app.url}/auth/login`, { json });
}

/** Register + log in; returns the user id and token. */
async function registerAndLogin(email = "user@x.com", password = PASSWORD): Promise<{ id: string; token: string }> {
  const reg = await register({ email, password });
  expect(reg.status).toBe(201);
  const res = await login({ email, password });
  expect(res.status).toBe(200);
  const token = (res.body as { token: string }).token;
  secretsSeen.add(token);
  return { id: (reg.body as { id: string }).id, token };
}

describe("POST /auth/login", () => {
  it("returns 200 {token} whose payload is only {sub, iat, exp}, HS256, 24h", async () => {
    const { id, token } = await registerAndLogin();
    const header = decodeProtectedHeader(token);
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    const payload = decodeJwt(token);
    expect(Object.keys(payload).sort()).toEqual(["exp", "iat", "sub"]);
    expect(payload.sub).toBe(id);
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(24 * 60 * 60);
    expect(JSON.stringify(payload)).not.toContain("user@x.com");
  });

  it("accepts the email in any case and with whitespace", async () => {
    await registerAndLogin("mixed@x.com");
    const res = await login({ email: "  MIXED@X.Com ", password: PASSWORD });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body as object)).toEqual(["token"]);
  });

  it("matches an NFC-composed password against a decomposed registration", async () => {
    const decomposed = "café-password"; // e + combining acute
    const composed = "café-password";    // precomposed é
    expect(decomposed).not.toBe(composed);
    await registerAndLogin("nfc@x.com", decomposed);
    expect((await login({ email: "nfc@x.com", password: composed })).status).toBe(200);
  });

  it("returns the SAME 401 for a wrong password and an unknown email", async () => {
    await registerAndLogin("known@x.com");
    const wrongPassword = await login({ email: "known@x.com", password: "wrong password" });
    const unknownEmail = await login({ email: "nobody@x.com", password: "wrong password" });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.body).toEqual({ error: "invalid email or password" });
    expect(unknownEmail.body).toEqual(wrongPassword.body);
    expect(unknownEmail.text).toBe(wrongPassword.text);
    expect(unknownEmail.contentType).toBe(wrongPassword.contentType);
  });

  it("unknown email still does one bcrypt compare, against the dummy hash", async () => {
    await registerAndLogin("known@x.com");
    const realHash = await storedHash("known@x.com");

    verifySpy.mockClear();
    await login({ email: "known@x.com", password: "wrong password" });
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(verifySpy.mock.calls[0]?.[1]).toBe(realHash);

    verifySpy.mockClear();
    await login({ email: "nobody@x.com", password: "wrong password" });
    expect(verifySpy).toHaveBeenCalledTimes(1);
    const dummy = verifySpy.mock.calls[0]?.[1];
    secretsSeen.add(dummy ?? "");
    expect(dummy).not.toBe(realHash);
    // a real bcrypt hash at the same cost as user hashes, so the compare costs the same
    expect(dummy).toMatch(new RegExp(`^\\$2[aby]\\$0${TEST_AUTH.bcryptCost}\\$.{53}$`));
  });

  it("returns 400 only for an empty or over-72-byte password; short ones get the generic 401", async () => {
    await registerAndLogin("v@x.com");
    const tooLong = await login({ email: "v@x.com", password: "a".repeat(73) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body).toEqual({ error: "password must be at most 72 bytes" });

    const empty = await login({ email: "v@x.com", password: "" });
    expect(empty.status).toBe(400);
    expect(empty.body).toEqual({ error: "password is required" });

    const short = await login({ email: "v@x.com", password: "abc" });
    expect(short.status).toBe(401);
    expect(short.body).toEqual({ error: "invalid email or password" });
  });

  it("does not let a >72-byte password log in by sharing the first 72 bytes", async () => {
    const base = "b".repeat(72);
    await registerAndLogin("trunc@x.com", base);
    const res = await login({ email: "trunc@x.com", password: `${base}EXTRA` });
    expect(res.status).toBe(400);
  });

  it("rejects malformed login bodies with 400 {error}", async () => {
    for (const json of [{}, { email: "x@x.com" }, { email: "nope", password: PASSWORD }, null]) {
      const res = await login(json);
      expect(res.status, JSON.stringify(json)).toBe(400);
      expect(res.body).toEqual({ error: expect.any(String) });
    }
  });
});

// ---------- token forgery helpers ----------
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const b64url = (obj: object): string => Buffer.from(JSON.stringify(obj)).toString("base64url");
const nowSec = (): number => Math.floor(Date.now() / 1000);

async function forge(
  claims: Record<string, unknown>,
  opts: { alg?: string; secret?: string } = {},
): Promise<string> {
  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: opts.alg ?? "HS256", typ: "JWT" })
    .sign(enc(opts.secret ?? TEST_AUTH.jwtSecret));
  secretsSeen.add(token);
  return token;
}

function me(authorization?: string) {
  return request(`${app.url}/auth/me`, authorization === undefined ? {} : { headers: { authorization } });
}

describe("GET /auth/me + requireAuth", () => {
  it("returns 200 {id, email} for a valid token (scheme is case-insensitive)", async () => {
    const { id, token } = await registerAndLogin("me@x.com");
    const res = await me(`Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id, email: "me@x.com" });
    expect((await me(`bearer ${token}`)).status).toBe(200);
  });

  it("returns the same 401 {error: 'unauthorized'} for every bad header or token", async () => {
    const { id, token } = await registerAndLogin("victim@x.com");
    const { id: otherId } = await registerAndLogin("other@x.com");
    const now = nowSec();
    const valid = { sub: id, iat: now, exp: now + 3600 };
    const [, validPayload, validSig] = token.split(".");

    const cases: Array<[string, string | undefined]> = [
      ["missing header", undefined],
      ["empty header", ""],
      ["Basic scheme", "Basic dXNlcjpwYXNz"],
      ["Bearer without token", "Bearer"],
      ["Bearer + space only", "Bearer "],
      ["two-part token", "Bearer a.b"],
      ["token without scheme", token],
      ["other scheme with valid token", `Token ${token}`],
      ["trailing junk after token", `Bearer ${token} extra`],
      ["wrong secret", `Bearer ${await forge(valid, { secret: "some-other-secret-0123456789abcdef0123456789" })}`],
      ["expired", `Bearer ${await forge({ sub: id, iat: now - 2 * 86400, exp: now - 86400 })}`],
      ["alg none, empty signature", `Bearer ${b64url({ alg: "none", typ: "JWT" })}.${b64url(valid)}.`],
      ["alg none, fake signature", `Bearer ${b64url({ alg: "none", typ: "JWT" })}.${b64url(valid)}.${validSig}`],
      ["HS512 with the right secret", `Bearer ${await forge(valid, { alg: "HS512" })}`],
      ["HS384 with the right secret", `Bearer ${await forge(valid, { alg: "HS384" })}`],
      ["tampered payload (other user's sub)", `Bearer ${token.split(".")[0]}.${b64url({ ...decodeJwt(token), sub: otherId })}.${validSig}`],
      ["tampered header (alg none, real sig)", `Bearer ${b64url({ alg: "none", typ: "JWT" })}.${validPayload}.${validSig}`],
      ["sub not a uuid", `Bearer ${await forge({ ...valid, sub: "1 OR 1=1" })}`],
      ["sub missing", `Bearer ${await forge({ iat: now, exp: now + 3600 })}`],
      ["exp missing", `Bearer ${await forge({ sub: id, iat: now })}`],
      ["garbage", "Bearer not.a.jwt"],
    ];

    for (const [name, header] of cases) {
      const res = await me(header);
      expect(res.status, name).toBe(401);
      expect(res.body, name).toEqual({ error: "unauthorized" });
    }
    // and the real token still works, so the 401s above aren't a broken endpoint
    expect((await me(`Bearer ${token}`)).status).toBe(200);
  });

  it("returns 401 when the token's user no longer exists", async () => {
    const { id, token } = await registerAndLogin("gone@x.com");
    expect((await me(`Bearer ${token}`)).status).toBe(200);
    await pool.query("DELETE FROM users WHERE id = $1", [id]);
    const res = await me(`Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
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
