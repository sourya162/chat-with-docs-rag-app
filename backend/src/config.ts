// Every env var the backend reads. Keep in sync with .env.example.
export interface Config {
  databaseUrl: string;
  jwtSecret: string;
  geminiApiKey: string;
  answerModel: string;
  frontendUrl: string;
  port: number;
}

const MIN_JWT_SECRET_LENGTH = 32;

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

  return { databaseUrl, jwtSecret, geminiApiKey, answerModel, frontendUrl, port };
}
