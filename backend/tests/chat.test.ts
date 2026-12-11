// POST /chat + GET /chat against ragapp_test, with the fake embedder (real tokenizer) and a fake generator.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { NOT_FOUND_ANSWER, NOT_FOUND_TOKEN } from "../src/chat/prompt.js";
import { KEYWORD_MIN, MAX_QUERY_CHARS, SEARCH_TOP_K, SIMILARITY_MIN, SNIPPET_CHARS } from "../src/config.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { searchChunks } from "../src/db/queries.js";
import { loadBgeTokenizer } from "../src/embedding/bge.js";
import { type AnswerPrompt, AnswerServiceError, generateAnswer } from "../src/services/generation.js";
import { type FakeEmbedder, createFakeEmbedder, fakeVector } from "./fakeEmbedder.js";
import {
  type FakeGenerator,
  TEST_AUTH,
  type TestApp,
  fakeGenerator,
  makeUploadsDir,
  recordingIngestion,
  removeDir,
  request,
  startTestApp,
} from "./helpers.js";
import { type SeedChunk, seedDoc } from "./seed.js";
import { TEST_DATABASE_URL, assertIsTestDatabase } from "./testDb.js";

assertIsTestDatabase(TEST_DATABASE_URL);
const pool = createPool(TEST_DATABASE_URL);

let app: TestApp;
let uploadsDir: string;
let embedder: FakeEmbedder;
let generator: FakeGenerator;
const consoleSpies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
for (const spy of consoleSpies) spy.mockImplementation(() => undefined);

beforeAll(async () => {
  await runMigrations(pool);
  uploadsDir = await makeUploadsDir();
});

beforeEach(async () => {
  await pool.query("TRUNCATE users CASCADE");
  embedder = createFakeEmbedder();
  generator = fakeGenerator();
  for (const spy of consoleSpies) spy.mockClear();
  app = await startTestApp({
    pool,
    auth: TEST_AUTH,
    uploadsDir,
    ingestion: recordingIngestion(),
    search: { loadModels: async () => ({ tokenizer: await loadBgeTokenizer(), embedder }) },
    generator,
  });
});

afterEach(async () => {
  await app.close();
});

afterAll(async () => {
  for (const spy of consoleSpies) spy.mockRestore();
  await pool.query("TRUNCATE users CASCADE");
  await pool.end();
  await removeDir(uploadsDir);
});

// ---------- helpers ----------

let userCounter = 0;
async function login(): Promise<{ id: string; token: string }> {
  const email = `c${++userCounter}@chat.test`;
  const password = "password-123";
  const reg = await request(`${app.url}/auth/register`, { json: { email, password } });
  const res = await request(`${app.url}/auth/login`, { json: { email, password } });
  return { id: (reg.body as { id: string }).id, token: (res.body as { token: string }).token };
}

const citationShape = z.object({
  n: z.number().int().min(1),
  documentId: z.uuid(),
  filename: z.string(),
  version: z.number().int().min(1),
  page: z.number().int().min(1),
  snippet: z.string(),
}).strict();
const chatResponse = z.object({ found: z.boolean(), answer: z.string(), citations: z.array(citationShape) }).strict();
const historyResponse = z.object({
  messages: z.array(z.object({
    id: z.uuid(), question: z.string(), answer: z.string(), found: z.boolean(), createdAt: z.string(), citations: z.array(citationShape),
  }).strict()),
}).strict();

type ChatResponse = z.infer<typeof chatResponse>;

async function ask(token: string, question: unknown): Promise<{ status: number; body: unknown; text: string }> {
  return request(`${app.url}/chat`, { json: { question }, headers: { authorization: `Bearer ${token}` } });
}

/** POST /chat that must succeed; the body is checked against the response shape. */
async function askOk(token: string, question: string): Promise<ChatResponse> {
  const res = await ask(token, question);
  expect(res.status, res.text).toBe(200);
  return chatResponse.parse(res.body);
}

async function history(token: string): Promise<z.infer<typeof historyResponse>["messages"]> {
  const res = await request(`${app.url}/chat`, { headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return historyResponse.parse(res.body).messages;
}

const NOT_FOUND = { found: false, answer: NOT_FOUND_ANSWER, citations: [] };

/** A chunk the fake embedder scores as a perfect vector match (similarity 1) for `question`. */
const matching = (question: string, content: string, page = 1): SeedChunk => ({ content, embedding: fakeVector(question), page });

/** The [n] of the source in this prompt whose content contains `text` (order-independent tests). */
function sourceNumberContaining(prompt: AnswerPrompt, text: string): number {
  const blocks = prompt.user.split('<retrieved_document source="').slice(1);
  const index = blocks.findIndex((b) => b.includes(text));
  if (index < 0) throw new Error("no source contains the marker");
  return index + 1;
}

const sourceCount = (prompt: AnswerPrompt | undefined): number => prompt?.user.match(/<retrieved_document source=/g)?.length ?? 0;

// ---------- the not-found gate ----------

describe("POST /chat: not found without calling the model", () => {
  it("no documents at all: not found, generator never called, exchange saved", async () => {
    const a = await login();
    expect(await askOk(a.token, "What was revenue?")).toEqual(NOT_FOUND);
    expect(generator.prompts).toHaveLength(0);
    expect((await history(a.token)).map((h) => [h.question, h.answer, h.found])).toEqual([["What was revenue?", NOT_FOUND_ANSWER, false]]);
  });

  it("weak evidence (no strong vector or keyword hit): not found, generator never called", async () => {
    const a = await login();
    await seedDoc(pool, a.id, "a.pdf", [{ content: "alpha beta gamma delta" }, { content: "epsilon zeta eta" }]);
    const q = "completely unrelated wording";
    // precondition: there ARE results, they are just weak
    const results = await searchChunks(pool, a.id, q, fakeVector(q), SEARCH_TOP_K);
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => (r.vectorSimilarity ?? 0) < SIMILARITY_MIN && (r.keywordScore ?? 0) < KEYWORD_MIN)).toBe(true);

    expect(await askOk(a.token, q)).toEqual(NOT_FOUND);
    expect(generator.prompts).toHaveLength(0);
  });

  it("a strong keyword hit alone (weak vectors) is enough to ask the model", async () => {
    const a = await login();
    await seedDoc(pool, a.id, "a.pdf", [{ content: "Turbine maintenance: turbine blades, turbine bearings, turbine oil." }]);
    const q = "turbine maintenance";
    const results = await searchChunks(pool, a.id, q, fakeVector(q), SEARCH_TOP_K);
    expect(results.every((r) => (r.vectorSimilarity ?? 0) < SIMILARITY_MIN)).toBe(true);
    expect(results.some((r) => (r.keywordScore ?? 0) >= KEYWORD_MIN)).toBe(true);

    generator.reply = async () => "Blades and bearings [1].";
    expect((await askOk(a.token, q)).found).toBe(true);
    expect(generator.prompts).toHaveLength(1);
  });
});

// ---------- the prompt contains only the caller's own ready chunks ----------

describe("POST /chat: what goes into the prompt", () => {
  it("only the caller's READY chunks: not B's, not processing, error or superseded versions", async () => {
    const a = await login();
    const b = await login();
    const q = "shared topic quarterly figures";
    await seedDoc(pool, a.id, "a-ready.pdf", [matching(q, "MARK-A-READY-1 shared topic"), matching(q, "MARK-A-READY-2 quarterly figures")]);
    await seedDoc(pool, a.id, "a-proc.pdf", [matching(q, "MARK-A-PROC shared topic")], "processing");
    await seedDoc(pool, a.id, "a-err.pdf", [matching(q, "MARK-A-ERR shared topic")], "error");
    await seedDoc(pool, a.id, "v.pdf", [matching(q, "MARK-A-OLD shared topic")]);
    await seedDoc(pool, a.id, "v.pdf", [matching(q, "MARK-A-NEW shared topic")]); // supersedes v1
    await seedDoc(pool, b.id, "b-secret.pdf", [matching(q, "MARK-B shared topic quarterly figures"), { content: q }]);

    generator.reply = async () => NOT_FOUND_TOKEN;
    await askOk(a.token, q);
    const prompt = generator.prompts[0];
    if (!prompt) throw new Error("generator not called");
    for (const mine of ["MARK-A-READY-1", "MARK-A-READY-2", "MARK-A-NEW", "a-ready.pdf"]) expect(prompt.user).toContain(mine);
    for (const leak of ["MARK-A-PROC", "MARK-A-ERR", "MARK-A-OLD", "MARK-B", "b-secret.pdf", "a-proc.pdf", "a-err.pdf"]) {
      expect(prompt.user).not.toContain(leak);
      expect(prompt.system).not.toContain(leak);
    }
    expect(sourceCount(prompt)).toBe(3);
    // no document text in the system instruction
    expect(prompt.system).not.toContain("shared topic");
  });

  it("each question stands alone: earlier exchanges never reach the prompt", async () => {
    const a = await login();
    await seedDoc(pool, a.id, "a.pdf", [matching("second question", "fact two"), matching("first question MARK-OLD-Q", "fact one")]);
    generator.reply = async () => "fact [1]";
    await askOk(a.token, "first question MARK-OLD-Q");
    await askOk(a.token, "second question");
    expect(generator.prompts[1]?.user).not.toContain("MARK-OLD-Q");
    expect(generator.prompts[1]?.system).not.toContain("MARK-OLD-Q");
  });
});

// ---------- citation validation ----------

describe("POST /chat: citations", () => {
  it("valid [n]: citations are built from OUR data (doc id, filename, version, page, 200-char snippet), never model text", async () => {
    const a = await login();
    const q = "where is the warranty clause";
    const long = `WARRANTY-MARK ${"x".repeat(300)}`;
    await seedDoc(pool, a.id, "contract.pdf", [{ content: "old version" }]);
    const { docId, version } = await seedDoc(pool, a.id, "contract.pdf", [
      matching(q, "intro text", 2),
      matching(q, long, 5),
      matching(q, "appendix text", 9),
    ]);
    expect(version).toBe(2);
    generator.reply = async (p) => `The clause is on its own page [${sourceNumberContaining(p, "WARRANTY-MARK")}] (file evil.pdf, page ninety).`;

    const res = await askOk(a.token, q);
    const n = sourceNumberContaining(generator.prompts[0] as AnswerPrompt, "WARRANTY-MARK");
    expect(res.found).toBe(true);
    expect(res.citations).toEqual([
      { n, documentId: docId, filename: "contract.pdf", version: 2, page: 5, snippet: long.slice(0, SNIPPET_CHARS) },
    ]);
    // and the same in history
    const [saved] = await history(a.token);
    expect(saved?.answer).toBe(res.answer);
    expect(saved?.citations).toEqual(res.citations);
  });

  it(`${NOT_FOUND_TOKEN}, no marker, a number we didn't send, or one bad number among good ones: all become not found`, async () => {
    const a = await login();
    const q = "what does the policy say";
    await seedDoc(pool, a.id, "p.pdf", [matching(q, "one"), matching(q, "two"), matching(q, "three")]);
    const replies = [NOT_FOUND_TOKEN, "The policy says to be nice.", "It says so [9].", "Both [1] and [9].", "Zero [0].", ""];
    for (const reply of replies) {
      generator.reply = async () => reply;
      expect(await askOk(a.token, q), reply).toEqual(NOT_FOUND);
    }
    expect(generator.prompts).toHaveLength(replies.length);
    expect(sourceCount(generator.prompts[0])).toBe(3);
    const saved = await history(a.token);
    expect(saved.every((h) => !h.found && h.answer === NOT_FOUND_ANSWER && h.citations.length === 0)).toBe(true);
    expect(Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM message_citations WHERE user_id = $1", [a.id])).rows[0]?.n)).toBe(0);
  });
});

// ---------- numeric grounding ----------

describe("POST /chat: numeric grounding", () => {
  const q = "What was Q3 revenue in 2023?";
  const TABLE = "| Quarter | Revenue |\n| --- | --- |\n| Q1 | 1,020,000 |\n| Q3 | 1,250,000 |\n| Q2 | 1,115,500 |";
  const OTHER = "| Quarter | Revenue |\n| --- | --- |\n| Q4 | 980,500 |";

  async function setup(): Promise<{ token: string }> {
    const a = await login();
    await seedDoc(pool, a.id, "fin.pdf", [{ ...matching(q, TABLE, 1), kind: "table" }, { ...matching(q, OTHER, 2), kind: "table" }]);
    return a;
  }

  it("a number the model invents: not found", async () => {
    const a = await setup();
    generator.reply = async (p) => `Q3 revenue was 4,812 [${sourceNumberContaining(p, "1,250,000")}].`;
    expect(await askOk(a.token, q)).toEqual(NOT_FOUND);
  });

  it("a number quoted from a cited table row: found", async () => {
    const a = await setup();
    generator.reply = async (p) => `Q3 revenue was 1,250,000 [${sourceNumberContaining(p, "1,250,000")}].`;
    const res = await askOk(a.token, q);
    expect(res.found).toBe(true);
    expect(res.citations.map((c) => c.page)).toEqual([1]);
    // the snippet is the header + the cited row, from our chunk
    expect(res.citations[0]?.snippet).toBe("| Quarter | Revenue |\n| Q3 | 1,250,000 |");
  });

  it("a year echoed from the question is fine", async () => {
    const a = await setup();
    generator.reply = async (p) => `In 2023, Q3 revenue was 1250000 [${sourceNumberContaining(p, "1,250,000")}].`;
    expect((await askOk(a.token, q)).found).toBe(true);
  });

  it("a number that is only in a source the answer did NOT cite: not found", async () => {
    const a = await setup();
    generator.reply = async (p) => `Q4 revenue was 980,500 [${sourceNumberContaining(p, "1,250,000")}].`;
    expect(await askOk(a.token, q)).toEqual(NOT_FOUND);
  });
});

// ---------- model failures ----------

describe("POST /chat: the answer service fails", () => {
  async function setup(): Promise<{ token: string; q: string }> {
    const a = await login();
    const q = "anything at all";
    await seedDoc(pool, a.id, "a.pdf", [matching(q, "a fact")]);
    return { token: a.token, q };
  }

  it("busy (429 after retries) -> 503 'answer service is busy, try again', nothing saved, no made-up answer", async () => {
    const { token, q } = await setup();
    generator.reply = async () => {
      throw new AnswerServiceError("busy");
    };
    const res = await ask(token, q);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "answer service is busy, try again" });
    expect(await history(token)).toEqual([]);
  });

  it("429 three times through the real generateAnswer (fake fetch): 3 attempts, then 503", async () => {
    const { token, q } = await setup();
    let calls = 0;
    const fetch429: typeof fetch = async () => {
      calls++;
      return new Response("", { status: 429 });
    };
    generator.reply = (p) => generateAnswer(p, { apiKey: "k", model: "m", fetch: fetch429, sleep: async () => undefined });
    const res = await ask(token, q);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "answer service is busy, try again" });
    expect(calls).toBe(3);
  });

  it("a hung model call times out -> 503, nothing saved", async () => {
    const { token, q } = await setup();
    const hung: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    generator.reply = (p) => generateAnswer(p, { apiKey: "k", model: "m", fetch: hung, timeoutMs: 50 });
    const res = await ask(token, q);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "answer service is busy, try again" });
    expect(await history(token)).toEqual([]);
  });

  it("unavailable (bad key / retired model) -> 503 'answer service is unavailable'; any other error -> 500", async () => {
    const { token, q } = await setup();
    generator.reply = async () => {
      throw new AnswerServiceError("unavailable");
    };
    expect((await ask(token, q)).body).toEqual({ error: "answer service is unavailable" });
    generator.reply = async () => {
      throw new Error("boom");
    };
    const res = await ask(token, q);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "internal error" });
    expect(await history(token)).toEqual([]);
  });
});

// ---------- history + delete ----------

describe("GET /chat history", () => {
  it("returns only the caller's exchanges, newest last, with citations; 401 without a token", async () => {
    const a = await login();
    const b = await login();
    await seedDoc(pool, a.id, "a.pdf", [matching("A first", "a fact"), matching("A second", "another fact")]);
    await seedDoc(pool, b.id, "b.pdf", [matching("B secret question", "b fact")]);
    generator.reply = async () => "Fact [1].";
    await askOk(a.token, "A first");
    await askOk(b.token, "B secret question");
    await askOk(a.token, "A second");

    const mine = await history(a.token);
    expect(mine.map((h) => h.question)).toEqual(["A first", "A second"]);
    expect(mine.every((h) => h.found && h.citations.length === 1 && h.citations[0]?.filename === "a.pdf")).toBe(true);
    expect((await history(b.token)).map((h) => h.question)).toEqual(["B secret question"]);

    const anon = await request(`${app.url}/chat`);
    expect(anon.status).toBe(401);
    expect(anon.body).toEqual({ error: "unauthorized" });
    expect((await request(`${app.url}/chat`, { json: { question: "x" } })).status).toBe(401);
  });

  it("DELETE /documents/:id removes the Q&A that cited it, keeps the rest", async () => {
    const a = await login();
    const d1 = await seedDoc(pool, a.id, "one.pdf", [matching("about one", "one fact")]);
    await seedDoc(pool, a.id, "two.pdf", [matching("about two", "two fact")]);
    generator.reply = async () => "Fact [1].";
    expect((await askOk(a.token, "about one")).citations[0]?.documentId).toBe(d1.docId);
    expect((await askOk(a.token, "about two")).found).toBe(true);
    expect((await askOk(a.token, "no match here")).found).toBe(false);

    const del = await request(`${app.url}/documents/${d1.docId}`, { method: "DELETE", headers: { authorization: `Bearer ${a.token}` } });
    expect(del.status).toBe(204);
    expect((await history(a.token)).map((h) => h.question)).toEqual(["about two", "no match here"]);
  });

  it("re-uploading a cited file (the ready swap) removes the Q&A that cited the old version", async () => {
    const a = await login();
    await seedDoc(pool, a.id, "r.pdf", [matching("about r", "r fact")]);
    generator.reply = async () => "Fact [1].";
    expect((await askOk(a.token, "about r")).found).toBe(true);
    await seedDoc(pool, a.id, "r.pdf", [matching("about r", "r fact v2")]);
    expect(await history(a.token)).toEqual([]);
  });

  it("the cited document is deleted while the model is answering: not found, no citation saved", async () => {
    const a = await login();
    const d = await seedDoc(pool, a.id, "gone.pdf", [matching("about gone", "gone fact")]);
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const inModel = new Promise<void>((r) => (entered = r));
    generator.reply = async () => {
      entered();
      await new Promise<void>((r) => (release = r));
      return "Fact [1].";
    };
    const pending = ask(a.token, "about gone");
    await inModel;
    const del = await request(`${app.url}/documents/${d.docId}`, { method: "DELETE", headers: { authorization: `Bearer ${a.token}` } });
    expect(del.status).toBe(204);
    release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(chatResponse.parse(res.body)).toEqual(NOT_FOUND);
    expect((await history(a.token)).map((h) => [h.question, h.found])).toEqual([["about gone", false]]);
  });
});

// ---------- validation + logs ----------

describe("POST /chat: question validation", () => {
  it("missing, wrong type, blank, too many characters, too many tokens: 400 with a fixed message, never echoed, nothing called", async () => {
    const a = await login();
    const dense = "ো.".repeat(250); // 500 code points, > 512 tokens with the prefix
    const cases: Array<[body: unknown, error: string]> = [
      [{}, "question is required"],
      [{ question: 5 }, "question is required"],
      [{ question: "   " }, "question is required"],
      [[1, 2], "question is required"],
      [{ question: `${"x".repeat(MAX_QUERY_CHARS)}SECRETZ` }, `question must be at most ${MAX_QUERY_CHARS} characters`],
      [{ question: dense }, "question is too long"],
    ];
    for (const [body, error] of cases) {
      const res = await request(`${app.url}/chat`, { json: body, headers: { authorization: `Bearer ${a.token}` } });
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(res.body).toEqual({ error });
      expect(res.text).not.toContain("SECRETZ");
      expect(res.text).not.toContain("ো");
    }
    const noBody = await request(`${app.url}/chat`, { method: "POST", headers: { authorization: `Bearer ${a.token}` } });
    expect(noBody.status).toBe(400);
    expect(noBody.body).toEqual({ error: "question is required" });
    expect((await request(`${app.url}/chat`, { rawBody: "{not json", headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" } })).body).toEqual({ error: "invalid JSON body" });

    expect(embedder.queries).toEqual([]);
    expect(generator.prompts).toHaveLength(0);
    // 500 code points that fit the model are fine
    expect((await ask(a.token, "漢".repeat(MAX_QUERY_CHARS))).status).toBe(200);
  });

  it("the question is trimmed before use", async () => {
    const a = await login();
    await askOk(a.token, "   padded question   ");
    expect(embedder.queries).toEqual(["padded question"]);
  });
});

describe("POST /chat: logs", () => {
  it("contain no question, answer, chunk text or API key (found, not-found and 503 flows)", async () => {
    const a = await login();
    const KEY = "AIzaROUTE-secret-key-0123456789";
    const Q_FOUND = "QUESTION-SECRET-found";
    const CHUNK = "CHUNK-SECRET-text";
    const ANSWER = "ANSWER-SECRET-text";
    await seedDoc(pool, a.id, "s.pdf", [matching(Q_FOUND, CHUNK)]);

    generator.reply = async () => `${ANSWER} [1]`;
    expect((await askOk(a.token, Q_FOUND)).found).toBe(true);
    expect((await askOk(a.token, "QUESTION-SECRET-nomatch")).found).toBe(false);
    generator.reply = (p) =>
      generateAnswer(p, { apiKey: KEY, model: "m", fetch: async () => new Response(`{"error":"${KEY}"}`, { status: 500 }), sleep: async () => undefined });
    expect((await ask(a.token, Q_FOUND)).status).toBe(503);

    const logged = consoleSpies.flatMap((s) => s.mock.calls.flat()).map(String).join("\n");
    expect(logged).toContain("[chat] answered");
    expect(logged).toContain("[chat] not found reason=weak_evidence");
    for (const secret of [KEY, "QUESTION-SECRET", CHUNK, ANSWER, "s.pdf"]) expect(logged).not.toContain(secret);
  });
});
