import type { AddressInfo } from "node:net";
import { type AppDeps, createApp } from "../src/app.js";
import type { AuthConfig } from "../src/config.js";

/** Test-only auth config: injected into createApp, never read from env. Cost 4 keeps the suite fast. */
export const TEST_AUTH: AuthConfig = {
  jwtSecret: "test-only-jwt-secret-0123456789abcdef0123456789",
  tokenTtlSeconds: 24 * 60 * 60,
  bcryptCost: 4,
};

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
