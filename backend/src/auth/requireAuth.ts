import type { Request, RequestHandler } from "express";
import type pg from "pg";
import type { AuthConfig } from "../config.js";
import { getUserById } from "../db/queries.js";
import { verifyToken } from "./tokens.js";

// The security boundary for every protected route.
// Every failure gives the same 401 body, so callers learn nothing about why.
export const UNAUTHORIZED = { error: "unauthorized" } as const;
// "Bearer <header>.<payload>.<signature>", scheme case-insensitive (RFC 7235), base64url parts.
const BEARER_RE = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

export function requireAuth(deps: { pool: pg.Pool; auth: AuthConfig }): RequestHandler {
  return async (req, res, next) => {
    const match = BEARER_RE.exec(req.headers.authorization ?? "");
    const token = match?.[1];
    const userId = token ? await verifyToken(token, deps.auth) : null;
    // A valid token for a user who no longer exists is rejected on every route.
    if (!userId || !(await getUserById(deps.pool, userId))) {
      res.status(401).json(UNAUTHORIZED);
      return;
    }
    req.userId = userId;
    next();
  };
}

/** The authenticated user's id. Throws (500) if a route forgot requireAuth, rather than running unscoped. */
export function getUserId(req: Request): string {
  if (!req.userId) throw new Error("getUserId called on a route without requireAuth");
  return req.userId;
}
