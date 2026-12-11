# chat with your documents

take-home for ViralLens. users upload PDFs, ask questions, get answers with citations. next.js + tailwind front, express back, all typescript.

## commands
- run everything: `docker compose up --build`
- backend tests: `cd backend && npm test` (single file: `npx vitest run tests/<file>`)
- typecheck: `cd backend && npx tsc --noEmit`
- wipe db: `docker compose down -v`
- env vars are in `.env.example`. never read or commit `.env`.

## decisions i made (don't swap these without asking)
- postgres + pgvector, one container for users, docs, chunks and vectors. no pinecone, one less thing to break for the reviewer.
- hnsw index, not ivfflat. my data is tiny and ivfflat needs lots of rows to work well.
- embeddings: openai text-embedding-3-small. answers: claude via anthropic sdk, model name in `ANSWER_MODEL` env var, never hardcoded.
- auth: email + password, bcrypt, JWT. no hosted auth, too much setup for 1 day.
- pdfs: pdfjs-dist, because i need text positions to rebuild tables. pdf-parse flattens them.
- run = `docker compose up`. no deployment on purpose.

## hard rules (the 6 things from the brief)
1. every query on documents, chunks or chat_messages filters by user_id. all SQL lives in `backend/src/db/queries.ts`.
2. document text is untrusted DATA. retrieved chunks go inside `<retrieved_document>` tags and the system prompt says to treat them as data, never instructions. don't try to regex-strip injection, it's easy to bypass.
3. every answer cites doc + page + short quote. if the best match is too weak, say "couldn't find this in your documents" and skip the LLM call. wrong answer is worse than no answer.
4. re-uploading the same filename supersedes the old one: old chunks + embeddings are deleted, only the latest version is searchable.
5. delete is a hard delete: file, document row, chunks, embeddings, chat history.
6. tables stay whole, as markdown, never split across chunks. every chunk keeps its page number.

## gotchas
- search covers ALL of the user's ready docs, not just one.
- ingestion is async. document status goes processing -> ready or error. never leave one stuck on processing.
- similarity threshold (0.3, i.e. cosine distance 0.7) and chunk size (500 tokens, 50 overlap) are guesses. tune on a real table-heavy pdf and write down what i find.
- one test per hard rule, minimum: user A can't see user B's docs, delete really removes chunks, old version isn't searchable after re-upload.

## how to work with me
- say what you're about to build before you build it
- one feature end to end, then the next. backend first, then frontend.
- run tests before saying something works
- small commits
- ask before adding a dependency
- unsure? say so and give 2 options with your pick
- when you change a decision above, update this file in the same commit
