import { fileURLToPath } from "node:url";

// Every env var the backend reads. Keep in sync with .env.example.
// This is the ONLY place JWT_SECRET is read.
export interface AuthConfig {
  jwtSecret: string;
  tokenTtlSeconds: number;
  bcryptCost: number;
}

export interface Config {
  databaseUrl: string;
  auth: AuthConfig;
  geminiApiKey: string;
  answerModel: string;
  frontendUrl: string;
  port: number;
}

const MIN_JWT_SECRET_LENGTH = 32;
/** Tokens live 24h. No refresh tokens: after expiry the user logs in again. */
export const TOKEN_TTL_SECONDS = 24 * 60 * 60;
/** bcrypt work factor (bcryptjs, pure JS: roughly 250-400 ms per hash/compare). */
export const BCRYPT_COST = 12;
/**
 * Where uploaded PDFs live: <backend>/uploads locally (gitignored), /app/uploads in the container
 * (a named volume). Resolves the same from src/ and dist/. Not an env var on purpose.
 */
export const UPLOADS_DIR = fileURLToPath(new URL("../uploads/", import.meta.url));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing: string[] = [];
  const read = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) {
      missing.push(name);
      return "";
    }
    return value;
  };

  const databaseUrl = read("DATABASE_URL");
  const jwtSecret = read("JWT_SECRET");
  const geminiApiKey = read("GEMINI_API_KEY");
  const answerModel = read("ANSWER_MODEL");
  const frontendUrl = read("FRONTEND_URL");
  const portRaw = read("BACKEND_PORT");

  if (missing.length > 0) {
    throw new Error(
      `Missing required env vars: ${missing.join(", ")}. Copy .env.example to .env and fill them in.`,
    );
  }

  if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters (try: openssl rand -hex 32).`,
    );
  }

  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`BACKEND_PORT must be an integer between 1 and 65535, got "${portRaw}".`);
  }

  return {
    databaseUrl,
    auth: { jwtSecret, tokenTtlSeconds: TOKEN_TTL_SECONDS, bcryptCost: BCRYPT_COST },
    geminiApiKey,
    answerModel,
    frontendUrl,
    port,
  };
}
