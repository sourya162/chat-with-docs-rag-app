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
  console.error(`[error] ${describeForLog(err)}`);
  res.status(500).json({ error: "internal error" });
};

/**
 * Node fs/system errors put the full file path in .message ("ENOENT: ... open '/app/uploads/...'"),
 * so for those log only code + syscall. Everything else: name + message.
 */
export function describeForLog(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && "syscall" in err) {
    return `SystemError ${String(err.code)} (${String(err.syscall)})`;
  }
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return "UnknownError";
}
