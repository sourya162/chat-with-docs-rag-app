// generateAnswer (Gemini REST) with a fake fetch + sleep spy: no network, no wall-clock ratios.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANSWER_BACKOFF_MS, ANSWER_MAX_ATTEMPTS } from "../src/config.js";
import { type AnswerPrompt, AnswerServiceError, type GeminiDeps, generateAnswer } from "../src/services/generation.js";

const KEY = "AIzaTEST-secret-key-do-not-log-0123456789";
const PROMPT: AnswerPrompt = { system: "SYSTEM-RULES-xyz", user: "USER-SOURCES-and-QUESTION-xyz" };

interface Call {
  url: string;
  init: RequestInit;
}

function okBody(text: string): Response {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
}

/** Replies are consumed in order; each is a Response or a function of the request's signal. */
function fakeFetch(replies: Array<Response | ((signal: AbortSignal) => Promise<Response>)>): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    const reply = replies.shift();
    if (reply === undefined) throw new Error("fakeFetch: no reply scripted");
    if (typeof reply === "function") {
      const signal = init?.signal;
      if (!signal) throw new Error("fakeFetch: no signal passed");
      return reply(signal);
    }
    return reply;
  };
  return Object.assign(f, { calls });
}

/** Never resolves until aborted, like a hung server. */
const hang = (signal: AbortSignal): Promise<Response> =>
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });

function deps(f: typeof fetch, extra: Partial<GeminiDeps> = {}) {
  const sleep = vi.fn(async (_ms: number): Promise<void> => undefined);
  return { apiKey: KEY, model: "gemini-test/../x", fetch: f, ...extra, sleep };
}

async function failure(p: Promise<unknown>): Promise<AnswerServiceError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AnswerServiceError) return err;
    throw err;
  }
  throw new Error("expected AnswerServiceError");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("generateAnswer (Gemini REST)", () => {
  it("returns the text; key in the x-goog-api-key header, never in the URL; model path-encoded; system kept separate", async () => {
    const f = fakeFetch([okBody("Answer [1]")]);
    expect(await generateAnswer(PROMPT, deps(f))).toBe("Answer [1]");
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0];
    if (!call) throw new Error("no call");
    expect(call.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-test%2F..%2Fx:generateContent");
    expect(call.url).not.toContain(KEY);
    expect(new Headers(call.init.headers).get("x-goog-api-key")).toBe(KEY);
    const body: unknown = JSON.parse(String(call.init.body));
    expect(body).toEqual({
      systemInstruction: { parts: [{ text: PROMPT.system }] },
      contents: [{ role: "user", parts: [{ text: PROMPT.user }] }],
      generationConfig: { temperature: 0 },
    });
  });

  it("skips thought parts and returns '' when there is no candidate (e.g. blocked)", async () => {
    const thoughts = new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text: "A [1]" }] } }] }));
    expect(await generateAnswer(PROMPT, deps(fakeFetch([thoughts])))).toBe("A [1]");
    expect(await generateAnswer(PROMPT, deps(fakeFetch([new Response(JSON.stringify({ promptFeedback: {} }))])))).toBe("");
  });

  it(`429 on every try: ${ANSWER_MAX_ATTEMPTS} attempts, backoff ${ANSWER_BACKOFF_MS.join(" then ")} ms, then busy`, async () => {
    const f = fakeFetch([new Response("", { status: 429 }), new Response("", { status: 429 }), new Response("", { status: 429 })]);
    const d = deps(f);
    expect((await failure(generateAnswer(PROMPT, d))).reason).toBe("busy");
    expect(f.calls).toHaveLength(ANSWER_MAX_ATTEMPTS);
    expect(d.sleep.mock.calls.map((c) => c[0])).toEqual([...ANSWER_BACKOFF_MS]);
  });

  it("5xx then network error then success: three attempts, answer returned", async () => {
    const f = fakeFetch([
      new Response("", { status: 503 }),
      async () => {
        throw new TypeError("fetch failed");
      },
      okBody("ok [1]"),
    ]);
    expect(await generateAnswer(PROMPT, deps(f))).toBe("ok [1]");
    expect(f.calls).toHaveLength(3);
  });

  it("other 4xx (bad key, unknown model): one attempt, unavailable, no retry", async () => {
    for (const status of [400, 401, 403, 404]) {
      const f = fakeFetch([new Response("{\"error\":\"API key not valid\"}", { status })]);
      const d = deps(f);
      expect((await failure(generateAnswer(PROMPT, d))).reason).toBe("unavailable");
      expect(f.calls).toHaveLength(1);
      expect(d.sleep).not.toHaveBeenCalled();
    }
  });

  it("200 with a non-JSON or wrong-shape body: unavailable, not retried", async () => {
    for (const res of [new Response("<html>"), new Response(JSON.stringify({ candidates: "nope" }))]) {
      const f = fakeFetch([res]);
      expect((await failure(generateAnswer(PROMPT, deps(f)))).reason).toBe("unavailable");
      expect(f.calls).toHaveLength(1);
    }
  });

  it("a hung request is aborted at the budget: timeout, not retried", async () => {
    const f = fakeFetch([hang, okBody("never")]);
    const d = deps(f, { timeoutMs: 20 });
    expect((await failure(generateAnswer(PROMPT, d))).reason).toBe("timeout");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.init.signal?.aborted).toBe(true);
  });

  it("a backoff that would not fit in the remaining budget is not slept: busy right away", async () => {
    let t = 0;
    const f = fakeFetch([
      async () => {
        t = 29_900; // the first attempt used almost all of the 30 s budget
        return new Response("", { status: 429 });
      },
    ]);
    const d = deps(f, { now: () => t });
    expect((await failure(generateAnswer(PROMPT, d))).reason).toBe("busy");
    expect(f.calls).toHaveLength(1);
    expect(d.sleep).not.toHaveBeenCalled();
  });

  it("never puts the key, the prompt or the provider's body in logs or error messages", async () => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const errors: string[] = [];
    const providerBody = `{"error":{"message":"bad key ${KEY}"}}`;
    const scenarios: Array<Array<Response | ((s: AbortSignal) => Promise<Response>)>> = [
      [new Response(providerBody, { status: 429 }), new Response(providerBody, { status: 500 }), new Response(providerBody, { status: 503 })],
      [new Response(providerBody, { status: 403 })],
      [new Response("not json " + KEY)],
      [hang],
    ];
    for (const replies of scenarios) {
      const err = await failure(generateAnswer(PROMPT, deps(fakeFetch(replies), { timeoutMs: 20 })));
      errors.push(err.message, String(err.stack));
    }
    const logged = spies.flatMap((s) => s.mock.calls.flat().map(String)).join("\n");
    expect(logged).toContain("status=429"); // the logs do say what happened
    for (const secret of [KEY, PROMPT.system, PROMPT.user, "bad key"]) {
      expect(logged).not.toContain(secret);
      expect(errors.join("\n")).not.toContain(secret);
    }
  });
});
