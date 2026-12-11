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
