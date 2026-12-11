import type { ErrorRequestHandler, RequestHandler } from "express";

/** An error whose message is safe to send to the client as {error: message}. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: "not found" });
};

function hasStatus(err: unknown): err is { status: number; type?: unknown } {
  return typeof err === "object" && err !== null && "status" in err && typeof err.status === "number";
}

// Every error leaves as {error: string}. Never log request bodies, headers, tokens,
// or pg `detail` (which can echo values): only the error's name and message.
export const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  // body-parser: malformed JSON, payload too large, wrong charset, etc.
  if (hasStatus(err) && err.status >= 400 && err.status < 500) {
    const message = err.type === "entity.parse.failed" ? "invalid JSON body" : "invalid request body";
    res.status(err.status).json({ error: message });
    return;
  }
  const name = err instanceof Error ? err.name : "UnknownError";
  const message = err instanceof Error ? err.message : "";
  console.error(`[error] ${name}: ${message}`);
  res.status(500).json({ error: "internal error" });
};
