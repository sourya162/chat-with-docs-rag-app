import { Router } from "express";
import type pg from "pg";
import type { z } from "zod";
import type { AuthConfig } from "../config.js";
import { createUser, getUserByEmail, getUserById } from "../db/queries.js";
import { HttpError } from "../http/errors.js";
import { type VerifyPassword, hashPassword, makeDummyHash, verifyPassword } from "./passwords.js";
import { formatZodError, loginBody, registerBody } from "./schemas.js";
import { UNAUTHORIZED, getUserId, requireAuth } from "./requireAuth.js";
import { signToken } from "./tokens.js";

export interface AuthDeps {
  pool: pg.Pool;
  auth: AuthConfig;
  /** Override only in tests, to assert which hash each login path compares against. */
  verifyPassword?: VerifyPassword;
}

/** One body for every login failure: wrong password and unknown email are indistinguishable. */
const INVALID_CREDENTIALS = "invalid email or password";

/** Validate at the boundary; a failure becomes 400 {error}. */
function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body);
  if (!result.success) throw new HttpError(400, formatZodError(result.error));
  return result.data;
}

export function createAuthRouter(deps: AuthDeps): Router {
  const { pool, auth } = deps;
  const verify = deps.verifyPassword ?? verifyPassword;
  const router = Router();

  // Made once, at the same cost as real hashes; started now so the first login doesn't pay for it.
  const dummyHash = makeDummyHash(auth.bcryptCost);
  dummyHash.catch(() => undefined); // a failure surfaces when awaited in /login, not as an unhandled rejection

  router.post("/register", async (req, res) => {
    const { email, password } = parse(registerBody, req.body);
    const hash = await hashPassword(password, auth.bcryptCost);
    const user = await createUser(pool, email, hash);
    if (!user) throw new HttpError(409, "email already registered");
    res.status(201).json({ id: user.id, email: user.email });
  });

  router.post("/login", async (req, res) => {
    const { email, password } = parse(loginBody, req.body);
    const user = await getUserByEmail(pool, email);
    // Unknown email still does exactly one bcrypt compare, so timing doesn't reveal which accounts exist.
    const matches = await verify(password, user ? user.passwordHash : await dummyHash);
    if (!user || !matches) throw new HttpError(401, INVALID_CREDENTIALS);
    res.status(200).json({ token: await signToken(user.id, auth) });
  });

  // Exists to prove requireAuth works.
  router.get("/me", requireAuth(deps), async (req, res) => {
    const user = await getUserById(pool, getUserId(req));
    if (!user) {
      res.status(401).json(UNAUTHORIZED); // deleted between requireAuth and here
      return;
    }
    res.status(200).json({ id: user.id, email: user.email });
  });

  return router;
}
