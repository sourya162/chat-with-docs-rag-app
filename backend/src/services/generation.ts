// The ONLY place that talks to the answer LLM (Google Gemini, REST, no SDK). Swapping providers = this file.
// The API key travels in a header, never in the URL, so it can't appear in fetch errors.
// Logs: attempt number + HTTP status only. Never the prompt, the answer, the response body, the URL or the key.
import { z } from "zod";
import { ANSWER_BACKOFF_MS, ANSWER_MAX_ATTEMPTS, ANSWER_TIMEOUT_MS } from "../config.js";

export interface AnswerPrompt {
  /** Fixed instructions. Never contains document text. */
  system: string;
  /** The numbered, delimited sources + the question. */
  user: string;
}

/** What createApp gets injected: tests use a fake. */
export interface AnswerGenerator {
  generateAnswer(prompt: AnswerPrompt): Promise<string>;
}

/** busy: 429/5xx/network until attempts ran out. timeout: the 30 s budget ran out. unavailable: any other refusal. */
export type AnswerFailure = "busy" | "timeout" | "unavailable";

/** Fixed messages only: nothing from the request or the provider's response. */
export class AnswerServiceError extends Error {
  constructor(readonly reason: AnswerFailure) {
    super(`answer service ${reason}`);
    this.name = "AnswerServiceError";
  }
}

export interface GeminiDeps {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  maxAttempts?: number;
  backoffMs?: readonly number[];
}

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const geminiResponse = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })).optional() })
          .optional(),
      }),
    )
    .optional(),
});

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Text of the first candidate ("" if the model returned none, e.g. a blocked response; the caller's
 * citation check then turns that into "not found"). Throws AnswerServiceError, never invents text.
 */
export async function generateAnswer(prompt: AnswerPrompt, deps: GeminiDeps): Promise<string> {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? ANSWER_TIMEOUT_MS;
  const maxAttempts = deps.maxAttempts ?? ANSWER_MAX_ATTEMPTS;
  const backoffMs = deps.backoffMs ?? ANSWER_BACKOFF_MS;

  const url = `${GEMINI_BASE}/${encodeURIComponent(deps.model)}:generateContent`;
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: prompt.system }] },
    contents: [{ role: "user", parts: [{ text: prompt.user }] }],
    generationConfig: { temperature: 0 },
  });

  const deadline = now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let attempt = 1; ; attempt++) {
      let status: number | "network";
      try {
        const res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": deps.apiKey },
          body,
          signal: controller.signal,
        });
        if (res.ok) {
          let json: unknown;
          try {
            json = await res.json();
          } catch (err) {
            if (controller.signal.aborted) throw err; // timed out mid-body: handled below
            console.error("[chat] gemini returned a body that is not JSON");
            throw new AnswerServiceError("unavailable");
          }
          const parsed = geminiResponse.safeParse(json);
          if (!parsed.success) {
            console.error("[chat] gemini returned an unexpected response shape");
            throw new AnswerServiceError("unavailable");
          }
          const parts = parsed.data.candidates?.[0]?.content?.parts ?? [];
          return parts.filter((p) => p.thought !== true).map((p) => p.text ?? "").join("");
        }
        await res.body?.cancel().catch(() => undefined);
        status = res.status;
        if (!isRetryableStatus(status)) {
          console.error(`[chat] gemini attempt=${attempt} status=${status} (not retried)`);
          throw new AnswerServiceError("unavailable");
        }
      } catch (err) {
        if (err instanceof AnswerServiceError) throw err;
        if (controller.signal.aborted) {
          console.error(`[chat] gemini attempt=${attempt} timed out (budget ${timeoutMs} ms)`);
          throw new AnswerServiceError("timeout");
        }
        status = "network"; // fetch failed before a response (DNS, reset, ...): retryable
      }

      console.warn(`[chat] gemini attempt=${attempt} status=${status}`);
      const wait = backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1] ?? 0;
      if (attempt >= maxAttempts || now() + wait >= deadline) throw new AnswerServiceError("busy");
      await sleep(wait);
    }
  } finally {
    clearTimeout(timer);
  }
}
