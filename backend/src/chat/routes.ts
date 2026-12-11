// POST /chat {question} -> {found, answer, citations}. GET /chat -> the caller's history, newest last.
// Each question stands alone: no earlier messages go into the prompt.
import { Router } from "express";
import type pg from "pg";
import { z } from "zod";
import { getUserId, requireAuth } from "../auth/requireAuth.js";
import { type AuthConfig, HISTORY_LIMIT } from "../config.js";
import { listChatHistory } from "../db/queries.js";
import type { EmbeddingModels } from "../embedding/types.js";
import { HttpError } from "../http/errors.js";
import { queryFitsModel, questionText, tooLongMessage } from "../retrieval/query.js";
import type { SearchDeps } from "../search/routes.js";
import { type AnswerGenerator, AnswerServiceError } from "../services/generation.js";
import { answerQuestion } from "./answerQuestion.js";

export interface ChatDeps {
  pool: pg.Pool;
  auth: AuthConfig;
  search: SearchDeps["search"];
  generator: AnswerGenerator;
}

const QUESTION_REQUIRED = "question is required";
const chatBody = z.object({ question: questionText("question") });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createChatRouter(deps: ChatDeps): Router {
  const router = Router();
  router.use(requireAuth(deps));

  router.post("/", async (req, res) => {
    const userId = getUserId(req);
    const body: unknown = req.body;
    const parsed = chatBody.safeParse(isPlainObject(body) ? body : {});
    if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? QUESTION_REQUIRED);
    const { question } = parsed.data;

    let models: EmbeddingModels;
    try {
      models = await deps.search.loadModels();
    } catch (err) {
      console.error(`[chat] embedding model unavailable: ${err instanceof Error ? err.name : "unknown"}`);
      throw new HttpError(503, "chat is temporarily unavailable");
    }
    if (!queryFitsModel(models.tokenizer, question)) throw new HttpError(400, tooLongMessage("question"));

    try {
      res.status(200).json(await answerQuestion(deps, models.embedder, userId, question));
    } catch (err) {
      // Never a made-up answer: a failed or slow model call is a 503 and nothing is saved.
      if (err instanceof AnswerServiceError) {
        throw new HttpError(503, err.reason === "unavailable" ? "answer service is unavailable" : "answer service is busy, try again");
      }
      throw err;
    }
  });

  router.get("/", async (req, res) => {
    res.status(200).json({ messages: await listChatHistory(deps.pool, getUserId(req), HISTORY_LIMIT) });
  });

  return router;
}
