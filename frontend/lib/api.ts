// Every call goes to the same origin (/api/* is rewritten to the backend by next.config.ts).
// The token travels only in the Authorization header, never in a URL. Nothing here logs.
import { clearToken, getToken, setToken } from "./session";
import type { ChatAnswer, ChatExchange, DocumentItem } from "./types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const SESSION_ENDED = "Your session ended. Please log in again.";
const NETWORK_ERROR = "Could not reach the server. Check that the backend is running.";

let unauthorizedHandler: (() => void) | null = null;

/** Called (once per 401) after the token is cleared. AuthProvider uses it to show the login screen. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  method?: "GET" | "POST" | "DELETE";
  json?: unknown;
  form?: FormData;
  /** false for login/register: a 401 there means wrong credentials, not an expired session. */
  session?: boolean;
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
      return body.error;
    }
  } catch {
    // not JSON (e.g. a proxy error page)
  }
  return `Request failed (${res.status}).`;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const session = opts.session ?? true;
  const headers = new Headers();
  const token = session ? getToken() : null;
  if (token) headers.set("Authorization", `Bearer ${token}`);
  let body: BodyInit | undefined;
  if (opts.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    body = opts.form; // the browser sets the multipart boundary
  }

  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method: opts.method ?? "GET", headers, body, cache: "no-store" });
  } catch {
    throw new ApiError(0, NETWORK_ERROR);
  }

  if (res.status === 401 && session) {
    clearToken();
    unauthorizedHandler?.();
    throw new ApiError(401, SESSION_ENDED);
  }
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res));
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// ---- auth ----

export async function login(email: string, password: string): Promise<void> {
  const { token } = await request<{ token: string }>("/auth/login", {
    method: "POST",
    json: { email, password },
    session: false,
  });
  setToken(token);
}

export async function register(email: string, password: string): Promise<void> {
  await request<{ id: string; email: string }>("/auth/register", {
    method: "POST",
    json: { email, password },
    session: false,
  });
}

export function me(): Promise<{ id: string; email: string }> {
  return request("/auth/me");
}

// ---- documents ----

export async function listDocuments(): Promise<DocumentItem[]> {
  return (await request<{ documents: DocumentItem[] }>("/documents")).documents;
}

export async function uploadDocument(file: File): Promise<DocumentItem> {
  const form = new FormData();
  form.append("file", file, file.name);
  try {
    return await request<DocumentItem>("/documents/upload", { method: "POST", form });
  } catch (err) {
    // The backend answers an oversized upload early and closes the socket; browsers may then
    // report a network error instead of the 413 body.
    if (err instanceof ApiError && err.status === 0) {
      throw new ApiError(0, "Upload failed: the connection was closed (the file may be over 20 MB).");
    }
    throw err;
  }
}

export function deleteDocument(id: string): Promise<void> {
  return request(`/documents/${encodeURIComponent(id)}`, { method: "DELETE" });
}

// ---- chat ----

export async function chatHistory(): Promise<ChatExchange[]> {
  return (await request<{ messages: ChatExchange[] }>("/chat")).messages;
}

export function ask(question: string): Promise<ChatAnswer> {
  return request("/chat", { method: "POST", json: { question } });
}
