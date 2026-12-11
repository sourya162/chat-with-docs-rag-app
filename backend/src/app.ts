import express, { type Express } from "express";
import type pg from "pg";
import { pingDb } from "./db/queries.js";

// pg connection failures are AggregateErrors with an empty message; fall back to the code.
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.message) return err.message;
  const code = "code" in err ? err.code : undefined;
  return typeof code === "string" ? code : err.name;
}

export function createApp(pool: pg.Pool): Express {
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", async (_req, res) => {
    try {
      const ok = await pingDb(pool);
      if (ok) {
        res.status(200).json({ status: "ok", db: "ok" });
        return;
      }
    } catch (err) {
      console.error("[health] db check failed:", describeError(err));
    }
    res.status(503).json({ status: "error", db: "down" });
  });

  return app;
}
