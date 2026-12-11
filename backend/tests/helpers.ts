import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { type AppDeps, createApp } from "../src/app.js";
import type { AuthConfig } from "../src/config.js";
import type { IngestJob, IngestionScheduler } from "../src/ingest/queue.js";
import type { SearchDeps } from "../src/search/routes.js";
import type { AnswerGenerator, AnswerPrompt } from "../src/services/generation.js";
import { loadBgeTokenizer } from "../src/embedding/bge.js";
import { createFakeEmbedder } from "./fakeEmbedder.js";

/** Test-only auth config: injected into createApp, never read from env. Cost 4 keeps the suite fast. */
export const TEST_AUTH: AuthConfig = {
  jwtSecret: "test-only-jwt-secret-0123456789abcdef0123456789",
  tokenTtlSeconds: 24 * 60 * 60,
  bcryptCost: 4,
};

/** For tests that don't exercise ingestion: records jobs, runs nothing. */
export function recordingIngestion(): IngestionScheduler & { jobs: IngestJob[] } {
  const jobs: IngestJob[] = [];
  return { jobs, enqueue: (job) => void jobs.push(job) };
}

/** Search deps for tests: the REAL tokenizer (small, cached) + the fake embedder, never the real model. */
export function fakeSearch(): SearchDeps["search"] {
  const embedder = createFakeEmbedder();
  return { loadModels: async () => ({ tokenizer: await loadBgeTokenizer(), embedder }) };
}

/** For tests that never reach /chat generation: fails loudly if called. */
export function unusedGenerator(): AnswerGenerator {
  return {
    generateAnswer: async () => {
      throw new Error("unusedGenerator: this test must not call the answer model");
    },
  };
}

export interface FakeGenerator extends AnswerGenerator {
  /** Every prompt received, in order. */
  prompts: AnswerPrompt[];
  /** What the next call returns (or does). Default: "". */
  reply: (prompt: AnswerPrompt) => Promise<string>;
}

/** Captures prompts; the test sets `reply` per scenario. */
export function fakeGenerator(): FakeGenerator {
  const fake: FakeGenerator = {
    prompts: [],
    reply: async () => "",
    generateAnswer: async (prompt) => {
      fake.prompts.push(prompt);
      return fake.reply(prompt);
    },
  };
  return fake;
}

export interface TestApp {
  url: string;
  close: () => Promise<void>;
}

export async function startTestApp(deps: AppDeps): Promise<TestApp> {
  const server = createApp(deps).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export interface JsonResponse {
  status: number;
  contentType: string | null;
  text: string;
  body: unknown;
}

export async function request(
  url: string,
  init: { method?: string; json?: unknown; rawBody?: string; headers?: Record<string, string> } = {},
): Promise<JsonResponse> {
  const headers: Record<string, string> = { ...init.headers };
  let body: string | undefined;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.rawBody !== undefined) {
    body = init.rawBody;
  }
  const res = await fetch(url, { method: init.method ?? (body === undefined ? "GET" : "POST"), headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: res.status, contentType: res.headers.get("content-type"), text, body: parsed };
}

// ---------- uploads ----------

/** A fresh uploads dir per test file; never the real backend/uploads. */
export function makeUploadsDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "ragapp-uploads-"));
}

export function removeDir(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true });
}

/** Every regular file under dir (recursive), as paths relative to dir. Directories are not listed. */
export async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort();
}

export interface MultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer | string;
}

/** Build a multipart body by hand, so filenames, headers and boundaries are exactly what the test says. */
export function multipart(parts: MultipartPart[]): { body: Buffer; contentType: string } {
  const boundary = `----ragapptest${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    let disposition = `form-data; name="${part.name}"`;
    if (part.filename !== undefined) disposition += `; filename="${part.filename}"`;
    let head = `--${boundary}\r\nContent-Disposition: ${disposition}\r\n`;
    if (part.contentType !== undefined) head += `Content-Type: ${part.contentType}\r\n`;
    chunks.push(Buffer.from(`${head}\r\n`, "utf8"), Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data, "utf8"), Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}
