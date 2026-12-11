-- 002: the source number [n] an answer used for each citation, so stored answers (which keep
-- their [n] markers) map back to their citations. NOT NULL is safe: nothing wrote citations before step 6.
ALTER TABLE message_citations
  ADD COLUMN source_number integer NOT NULL CHECK (source_number >= 1);
ALTER TABLE message_citations
  ADD CONSTRAINT message_citations_message_source_key UNIQUE (message_id, source_number);
