// DEBUG endpoint: GET /search?q=... returns the caller's top chunks with every score, for tuning
// thresholds on a real PDF. Step 6 (answers) calls searchChunks directly; this route adds nothing to it.
import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { getUserId, requireAuth } from "../auth/requireAuth.js";
import { type AuthConfig, MAX_QUERY_CHARS, SEARCH_TOP_K } from "../config.js";
import { searchChunks } from "../db/queries.js";
import type { EmbeddingModels } from "../embedding/types.js";
import { HttpError } from "../http/errors.js";
import { QUERY_TOO_LONG, queryFitsModel } from "../retrieval/query.js";

export interface SearchDeps {
  pool: pg.Pool;
  auth: AuthConfig;
  search: {
    /** Lazy + memoized: the first call may wait for the model download. Throws if it can't load. */
    loadModels: () => Promise<EmbeddingModels>;
  };
}

const QUERY_REQUIRED = "q is required";
const QUERY_TOO_MANY_CHARS = `q must be at most ${MAX_QUERY_CHARS} characters`;

/** Fixed messages only: the query text is never echoed back or logged. Length in code points. */
const searchQuery = z.object({
  q: z
    .string(QUERY_REQUIRED)
    .trim()
    .refine((q) => q.length > 0, QUERY_REQUIRED)
    .refine((q) => [...q].length <= MAX_QUERY_CHARS, QUERY_TOO_MANY_CHARS),
});

export function createSearchRouter(deps: SearchDeps): Router {
  const { pool } = deps;
  const router = Router();
  router.use(requireAuth(deps));

  router.get("/", async (req, res) => {
    const userId = getUserId(req);
    const parsed = searchQuery.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? QUERY_REQUIRED);
    const { q } = parsed.data;

    let models: EmbeddingModels;
    try {
      models = await deps.search.loadModels();
    } catch (err) {
      // name only, like the boot-time warm-up: load errors can carry cache paths or URLs
      console.error(`[search] embedding model unavailable: ${err instanceof Error ? err.name : "unknown"}`);
      throw new HttpError(503, "search is temporarily unavailable");
    }
    if (!queryFitsModel(models.tokenizer, q)) throw new HttpError(400, QUERY_TOO_LONG);
    const embedding = await models.embedder.embedQuery(q);
    const results = await searchChunks(pool, userId, q, embedding, SEARCH_TOP_K);
    res.status(200).json({ results });
  });

  return router;
}
