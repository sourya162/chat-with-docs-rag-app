-- 001_init: users, documents, chunks (pgvector + full-text), chat_messages, message_citations.
-- Embedding dimension is 384 (Xenova/bge-small-en-v1.5). Never 1536.

CREATE EXTENSION IF NOT EXISTS vector;   -- gen_random_uuid() is built in on PG13+

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_key ON users (lower(email));

-- Re-upload: a new row (version = old+1, 'processing') coexists with the old 'ready' row.
-- On success, ONE transaction deletes whichever 'ready' row exists for (user_id, filename)
-- and marks the new row 'ready'. On failure the new row goes to 'error'; the old one is untouched.
CREATE TABLE documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename      text NOT NULL,                       -- original name, exact match for supersede
  version       integer NOT NULL CHECK (version >= 1),
  status        text NOT NULL DEFAULT 'processing'
                  CHECK (status IN ('processing', 'ready', 'error')),
  error_message text,
  storage_path  text NOT NULL,                       -- file on disk, removed by app on hard delete
  size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
  page_count    integer CHECK (page_count >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id),                              -- target for composite FKs below
  UNIQUE (user_id, filename, version)                -- concurrent same-name uploads can't share a version
);
CREATE UNIQUE INDEX documents_one_ready_per_name
  ON documents (user_id, filename) WHERE status = 'ready';
CREATE INDEX documents_user_created_idx ON documents (user_id, created_at DESC);

CREATE TABLE chunks (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id  uuid NOT NULL,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chunk_index  integer NOT NULL CHECK (chunk_index >= 0),
  page_number  integer NOT NULL CHECK (page_number >= 1),
  kind         text NOT NULL CHECK (kind IN ('text', 'table')),
  content      text NOT NULL,
  token_count  integer NOT NULL CHECK (token_count >= 1),
  embedding    vector(384) NOT NULL,
  content_tsv  tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index),
  -- composite FK: a chunk's user_id must equal its document's user_id
  FOREIGN KEY (document_id, user_id) REFERENCES documents (id, user_id) ON DELETE CASCADE
);
CREATE INDEX chunks_embedding_hnsw  ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX chunks_content_tsv_gin ON chunks USING gin (content_tsv);
CREATE INDEX chunks_user_id_idx     ON chunks (user_id);

CREATE TABLE chat_messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('user', 'assistant')),
  content     text NOT NULL,
  question_id uuid,                                   -- assistant row -> the user row it answers
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id),
  FOREIGN KEY (question_id, user_id) REFERENCES chat_messages (id, user_id) ON DELETE CASCADE,
  CHECK ((role = 'assistant') = (question_id IS NOT NULL))
);
CREATE INDEX chat_messages_user_created_idx ON chat_messages (user_id, created_at);
CREATE INDEX chat_messages_question_idx     ON chat_messages (question_id);

CREATE TABLE message_citations (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id  uuid NOT NULL,
  document_id uuid NOT NULL,
  user_id     uuid NOT NULL,
  page_number integer NOT NULL CHECK (page_number >= 1),
  quote       text NOT NULL,
  FOREIGN KEY (message_id, user_id)  REFERENCES chat_messages (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (document_id, user_id) REFERENCES documents (id, user_id)     ON DELETE CASCADE
);
CREATE INDEX message_citations_document_idx ON message_citations (document_id);
CREATE INDEX message_citations_message_idx  ON message_citations (message_id);

-- Hard rule 5 in the DB: deleting a document removes every Q&A pair whose answer cited it.
-- Deleting the question cascades to its answer and all of that answer's citations.
-- BEFORE, so the citations still exist when we look them up. Scoped by user_id AND document_id.
-- This is the one piece of data-deleting SQL outside src/db/queries.ts.
CREATE FUNCTION delete_chat_citing_document() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM chat_messages q
  WHERE q.user_id = OLD.user_id
    AND q.id IN (
      SELECT a.question_id
      FROM chat_messages a
      JOIN message_citations c
        ON c.message_id = a.id AND c.user_id = a.user_id
      WHERE c.document_id = OLD.id
        AND c.user_id     = OLD.user_id
        AND a.user_id     = OLD.user_id
    );
  RETURN OLD;      -- let the document delete proceed
END;
$$;

CREATE TRIGGER documents_delete_citing_chat
  BEFORE DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION delete_chat_citing_document();
