import express, { type Express } from "express";
import { type AuthDeps, createAuthRouter } from "./auth/routes.js";
import { type ChatDeps, createChatRouter } from "./chat/routes.js";
import { pingDb } from "./db/queries.js";
import { type DocumentsDeps, createDocumentsRouter } from "./documents/routes.js";
import { errorHandler, notFound } from "./http/errors.js";
import { type SearchDeps, createSearchRouter } from "./search/routes.js";

export type AppDeps = AuthDeps & DocumentsDeps & SearchDeps & ChatDeps;

// pg connection failures are AggregateErrors with an empty message; fall back to the code.
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.message) return err.message;
  const code = "code" in err ? err.code : undefined;
  return typeof code === "string" ? code : err.name;
}

export function createApp(deps: AppDeps): Express {
  const { pool } = deps;
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "16kb" }));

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

  app.use("/auth", createAuthRouter(deps));
  app.use("/documents", createDocumentsRouter(deps));
  app.use("/search", createSearchRouter(deps)); // DEBUG: scores for tuning
  app.use("/chat", createChatRouter(deps));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
