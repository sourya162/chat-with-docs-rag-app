import { Router } from "express";
import type pg from "pg";
import type { z } from "zod";
import type { AuthConfig } from "../config.js";
import { createUser } from "../db/queries.js";
import { HttpError } from "../http/errors.js";
import { hashPassword } from "./passwords.js";
import { formatZodError, registerBody } from "./schemas.js";

export interface AuthDeps {
  pool: pg.Pool;
  auth: AuthConfig;
}

/** Validate at the boundary; a failure becomes 400 {error}. */
function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body);
  if (!result.success) throw new HttpError(400, formatZodError(result.error));
  return result.data;
}

export function createAuthRouter(deps: AuthDeps): Router {
  const { pool, auth } = deps;
  const router = Router();

  router.post("/register", async (req, res) => {
    const { email, password } = parse(registerBody, req.body);
    const hash = await hashPassword(password, auth.bcryptCost);
    const user = await createUser(pool, email, hash);
    if (!user) throw new HttpError(409, "email already registered");
    res.status(201).json({ id: user.id, email: user.email });
  });

  return router;
}
