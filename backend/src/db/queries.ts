// All application SQL lives here (CLAUDE.md hard rule 1).
// Every query on documents, chunks, chat_messages or message_citations MUST filter by user_id.
//
// Exception, by design: the chat-cleanup trigger `delete_chat_citing_document()` in
// migrations/001_init.sql deletes chat messages that cited a document being deleted.
// It is scoped by OLD.user_id AND OLD.id.
import type pg from "pg";

/** Cheap liveness check for /health. Touches no user data. */
export async function pingDb(db: pg.Pool): Promise<boolean> {
  const result = await db.query<{ ok: number }>("SELECT 1 AS ok");
  return result.rows[0]?.ok === 1;
}

// ---------- users (the users table has no user_id: its id IS the user) ----------

export interface PublicUser {
  id: string;
  email: string;
}

export interface UserWithHash extends PublicUser {
  passwordHash: string;
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  return (
    typeof err === "object" && err !== null &&
    "code" in err && err.code === "23505" &&
    "constraint" in err && err.constraint === constraint
  );
}

/** Insert a user. Returns null if the email (case-insensitive) is already registered. */
export async function createUser(db: pg.Pool, email: string, passwordHash: string): Promise<PublicUser | null> {
  try {
    const { rows } = await db.query<PublicUser>(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
      [email, passwordHash],
    );
    return rows[0] ?? null;
  } catch (err) {
    if (isUniqueViolation(err, "users_email_lower_key")) return null;
    throw err;
  }
}

export async function getUserById(db: pg.Pool, id: string): Promise<PublicUser | null> {
  const { rows } = await db.query<PublicUser>("SELECT id, email FROM users WHERE id = $1", [id]);
  return rows[0] ?? null;
}

/** Case-insensitive lookup (uses the users_email_lower_key index). Includes the hash: never return it to a client. */
export async function getUserByEmail(db: pg.Pool, email: string): Promise<UserWithHash | null> {
  const { rows } = await db.query<UserWithHash>(
    `SELECT id, email, password_hash AS "passwordHash" FROM users WHERE lower(email) = lower($1)`,
    [email],
  );
  return rows[0] ?? null;
}
