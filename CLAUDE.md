# chat with your documents

take-home for ViralLens. users upload PDFs, ask questions, get answers with citations. next.js + tailwind front, express back, all typescript.

## commands
- run everything: `./scripts/setup.sh` (creates `.env` if missing: generated JWT_SECRET, hidden prompt for GEMINI_API_KEY, never overwrites; then `docker compose up --build -d --wait`). with a `.env` already: `docker compose up --build`. app at http://localhost:3000; every port bound to 127.0.0.1.
- backend tests: `cd backend && npm test` (single file: `npx vitest run tests/<file>`). needs the db up: `docker compose up -d db`. tests use the `ragapp_test` database on `localhost:5433` (override with `TEST_DATABASE_URL`), drop + recreate its schema, and refuse any db not named `*_test`. db down = tests fail loudly, never skip.
- typecheck: `cd backend && npx tsc --noEmit`
- wipe db: `docker compose down -v`
- env vars are in `.env.example`. never read or commit `.env`.

## frontend (`frontend/`, Next 16)
- checks: `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`. `npm run check:proxy` = manual, slow proof of the proxy limits (stub backend).
- `/api/*` -> `BACKEND_URL` rewrite is baked in at `next build` (Docker: build arg). the rewrite proxy cuts bodies at 10 MB and times out at 30 s by default: keep `proxyClientMaxBodySize` 21mb + `proxyTimeout` 90 s.
- JWT in sessionStorage (`lib/session.ts`); any 401 except login's -> logout. no NEXT_PUBLIC vars, no third-party requests (system fonts).
- server text (answers, filenames, snippets, errors) = React text only: no dangerouslySetInnerHTML, no markdown; [n] chips by string split (`lib/citations.ts`).

## decisions i made (don't swap these without asking)
- postgres + pgvector, one container for users, docs, chunks and vectors. no pinecone, one less thing to break for the reviewer.
- hnsw index, not ivfflat. my data is tiny and ivfflat needs lots of rows to work well.
- zero paid services. the reviewer should only need ONE free key to run this.
- embeddings run locally in node: `@xenova/transformers` with `Xenova/bge-small-en-v1.5` (384 dims). no api key. fallback if it won't load: `all-MiniLM-L6-v2`, but that only reads ~256 tokens, so chunks must be <= 200 tokens then.
- answers: google gemini free tier. only key needed is `GEMINI_API_KEY`. model name in `ANSWER_MODEL`, never hardcoded. all LLM calls go through one function, `generateAnswer()` in `backend/src/services/generation.ts`, so swapping providers is a small change.
- retrieval is hybrid: vector search + postgres full-text (`tsvector`) merged with reciprocal rank fusion. small embedding models are weak on numbers and tables, keyword search covers that.
- auth: email + password, bcrypt, JWT. no hosted auth, too much setup for 1 day.
  - libs: `bcryptjs` (pure JS, no native build in docker), `jose` (zero deps, algorithm allowlist), `zod` for request bodies.
  - token: HS256, pinned on verify (`algorithms: ["HS256"]`; alg none / HS384 / HS512 rejected). expires after 24h (`TOKEN_TTL_SECONDS` in `config.ts`, not an env var). no refresh tokens: after expiry, log in again. payload is ONLY `{sub: userId, iat, exp}`, never email or other personal data. sent as `Authorization: Bearer <jwt>`.
  - `JWT_SECRET` is read only in `config.ts` (min 32 chars). config is injected into `createApp({ pool, auth })`; tests inject their own secret and bcrypt cost 4.
  - bcrypt cost 12 (`BCRYPT_COST`). passwords are NFC-normalized, then must be >= 8 chars and <= 72 UTF-8 bytes (bcrypt ignores bytes past 72). register: out of range -> 400. login: 400 only for empty or > 72 bytes, anything else goes through the compare.
  - email is trimmed + lowercased before storing. duplicate in any case -> 409.
  - login failures: wrong password and unknown email give the identical 401 `{error: "invalid email or password"}`. the unknown-email path still runs one bcrypt compare against a dummy hash made at startup with the same cost. don't add an early return there.
  - `requireAuth` is the boundary for every protected route. it parses `Bearer <jwt>`, verifies the token, requires sub (a uuid), iat and exp, and checks the user still exists (one PK lookup per request, so a deleted user's token is dead everywhere). every failure is the same 401 `{error: "unauthorized"}`. handlers read the id through `getUserId(req)`, which throws if a route forgot `requireAuth`.
  - error format: every error response is `{error: string}`. 400 validation (zod, first issue, input never echoed) / bad JSON, 401 auth, 404 unknown route, 409 conflict, 500 `{error: "internal error"}`. the error handler logs only err.name + err.message. never log bodies, headers, tokens, hashes, or pg `detail`.
  - known gaps (README risks): no rate limiting, no revocation before expiry, register's 409 reveals which emails have accounts.
- pdfs: pdfjs-dist, because i need text positions to rebuild tables. pdf-parse flattens them.
- run = `docker compose up`. no deployment on purpose.
- migrations: plain `.sql` files in `backend/migrations/`, run on backend startup by `src/db/migrate.ts` (forward only, checksummed). never edit an applied migration, add a new one.
- re-upload swap: insert the new row as version = old+1, status `processing`; the old row stays `ready` and searchable. on success, ONE transaction: delete whichever `ready` row exists for (user_id, filename), then mark the new one `ready` (last to finish wins). on failure the new row goes to `error`, the old one is untouched. partial unique index `documents_one_ready_per_name` enforces one ready row. so search must join `documents.status = 'ready'`, or chunks of a still-processing version leak in.
- citations live in `message_citations` (message_id, document_id, user_id, page_number, quote). assistant messages point to their question via `chat_messages.question_id`.
- chat cleanup on delete is a DB trigger, not app code: `delete_chat_citing_document()` in `001_init.sql` (BEFORE DELETE on documents) deletes every question whose answer cited the doc, scoped by user_id + document_id; cascades remove the answer and its citations. it's the one data-deleting SQL outside `queries.ts`. hard delete and the swap are just `DELETE FROM documents WHERE id = $1 AND user_id = $2`.
- composite FKs `(x_id, user_id)` everywhere, so a child row can never point at another user's parent.

## hard rules (the 6 things from the brief)
1. every query on documents, chunks or chat_messages filters by user_id. all SQL lives in `backend/src/db/queries.ts`. this includes the keyword search.
2. document text is untrusted DATA. retrieved chunks go inside `<retrieved_document>` tags and the system prompt says to treat them as data, never instructions. don't try to regex-strip injection, it's easy to bypass.
3. every answer cites doc + page + short quote. if the best match is too weak, say "couldn't find this in your documents" and skip the LLM call. wrong answer is worse than no answer.
4. re-uploading the same filename supersedes the old one: old chunks + embeddings are deleted, only the latest version is searchable.
5. delete is a hard delete: file, document row, chunks, embeddings, chat history.
6. tables stay whole, as markdown. only a table over the 400-token chunk budget is split, between whole rows, with the caption + header repeated on every piece (a single row over budget is the one case cut by words, header kept). every chunk keeps its page number, chunks never span pages.
   table layout (`layout.ts`): header = leading rows with no numeric-like cell, merged per column (none -> aligned header fragments right above, else empty; never a promoted data row; a bare year is header). header <= 3 rows. caption = line <= 120 chars, <= max(3 em, 2 row pitches) above, standalone (paragraph break or larger font than the line above), trailing ':' dropped (`Table: ...`). up to 3 one-cell lines between rows join the table (section rows, wraps); a line straddling a column gutter ends the table. edge lines only: "Page N of M" stripped; a single-cell text-only line repeated on 2+ pages (key <= 200 chars, two-pass ingest) dropped. known limit: sparse rows outside the modal columns end the table.
   wrapped cells + pages: a one-cell line < 0.7 em from a multi-cell line = same visual row. keyed tables (col 1 = rising unique ints, or ids with 3+ digits; Q1/H2/FY24 and all-year columns are no keys): keyless lines between keys go to the largest-gap side (tie: upper), >= 0.85 x row gap away = own row; header = leading lines up to the first row-sized gap; up to 3 indented lines right under the last row join it (keyed only). `layoutPage` carry, only for a page STARTING with a table of the same column count: exact header repeat -> header kept once + caption; else only if both pages are keyed with integer keys and the numbering continues: no header / cut-off lines (blank first cell AND another blank cell) -> inherits header + caption. otherwise nothing (missed continuation > wrong header).
   layout known limits: a cell cut by a page break stays a keyless row on the next page; a header-less keyed table with a centred first row loses its upper line to the header, a 4th header line goes into row 1; the carry is lost if a note or bare page number follows the table; a sparse table (row pitch >= 40 pt) can take a caption from far above, and a caption also stays in the prose; a merged row takes its largest font size; 1-3 prose lines between short multi-cell lines can be re-read column by column; a keyed table's last row can absorb an indented note right under it; counting questions.

## gotchas
- search covers ALL of the user's ready docs, not just one.
- every search query (vector AND keyword) joins `documents` on `(id, user_id)` with `documents.status = 'ready'`. during a re-upload the old ready chunks and the new processing chunks sit in `chunks` together, and error docs can leave chunks behind. a query on `chunks` alone returns stale or half-ingested text.
- vector search runs inside a transaction with `SET LOCAL hnsw.iterative_scan = relaxed_order`, then re-sorts the results by distance (relaxed_order can return them slightly out of order). without it, hnsw filters by user_id only after the index scan, so users with few rows get too few results, or none, and we'd wrongly answer "couldn't find this".
- retrieval = `searchChunks()` in queries.ts: vector + full-text, RRF (k 60, 30 candidates each, top 8, constants in config.ts). keyword = `websearch_to_tsquery('english')` with `&` rewritten to `|` (OR; phrases like numbers stay whole), leading `-word` stripped. queries go through `embedQuery` (bge query prefix), documents never.
- results carry `vectorSimilarity`, `vectorRank`, `keywordRank`, `keywordScore` (null = that search missed it) + `score` (RRF, rank-only: never threshold on it). step 6 decides "not found" from the per-search fields.
- `GET /search?q=` is a DEBUG endpoint for tuning (requireAuth, q <= 500 code points AND prefix+q <= 512 tokens via `queryFitsModel()` in `retrieval/query.ts`, else 400; 503 if the model won't load). step 6's /chat calls `searchChunks` directly and reuses `queryFitsModel()`.
- the iterative_scan case only bites on the hnsw path, which the planner skips for small users. search.test.ts forces it with a pool using `enable_seqscan=off enable_sort=off` + EXPLAIN. user_id mutations must keep `$1` referenced, or every query fails for the wrong reason. `hnsw.max_scan_tuples` (20k) bounds the scan.
- files: `<uploadsDir>/<userId>/<docId>.pdf`, `storage_path` stored RELATIVE. every fs write/rename/unlink goes through `resolveInside()` in `documents/storage.ts`. the client filename never becomes a path.
- uploadsDir is injected into `createApp` (`UPLOADS_DIR` constant, no env var). tests use `makeUploadsDir()` (mkdtemp), never `backend/uploads`. fs errors log only code + syscall (`describeForLog`): their message contains the path.
- PDF = `%PDF-` magic bytes only, never extension or mimetype. every upload failure path must leave nothing in `<uploadsDir>/.tmp` (tests assert `listFiles` is empty).
- delete order: unlink the file (ENOENT ok), THEN delete the row. a non-uuid, unknown or other user's id all get the same 404.
- ingestion (step 4) must stop quietly if the file or the row vanishes mid-run (ENOENT, 0-row UPDATE), and on the ready swap must also unlink the old version's file via `resolveInside()`.
- ingestion is async. document status goes processing -> ready or error. never leave one stuck on processing.
- untrusted PDFs are bounded by caps in `config.ts`: <= 20k text items per page (checked before layout), <= 5k chunks per doc, 15-min job deadline (checked between steps, raced only against non-DB awaits; it can't stop sync code or bound memory, so layout must stay ~O(n log n), guarded by a worker-terminated test in `layout.test.ts`).
- the embedding model is baked into the backend image: a `model` Dockerfile stage runs `dist/embedding/prefetch.js` (`warmBgeModel()`, so the same files runtime loads) into `MODEL_CACHE_DIR` (/app/.model-cache), copied root-owned + read-only (a missing file fails loudly, never a silent runtime download). proof: `docker run --rm --network none --entrypoint node ragapp-backend dist/embedding/prefetch.js`. locally (outside docker) it still downloads on first use.
- docker: frontend = Next standalone image, `BACKEND_URL` is a BUILD arg (`http://backend:4000`), no env_file (never sees `.env`). healthchecks use node `fetch` (no curl in images); frontend's goes through `/api/health`, so healthy = whole chain. `.env` only reaches the backend at run time via `env_file`; both `.dockerignore`s exclude `.env*`.
- gemini free tier rate-limits (429). retry with backoff, then return a clear error to the user. never fake an answer.
- gemini free tier may use prompts to improve google's products. test documents only, never real private ones. say this in the README risks.
- similarity threshold and chunk size are guesses. tune on a real table-heavy pdf, include questions that should return "not found", and write down what i find.
- one test per hard rule, minimum: user A can't see user B's docs, delete really removes chunks, old version isn't searchable after re-upload.
- never truncate silently: chunk tokens are counted with bge's own tokenizer incl. [CLS]/[SEP] (<= 400, else throw); `createBgeEmbedder` refuses > 512. changing the model means changing tokenizer + limits together.
- only `swapInReadyVersion()` (one txn, queries.ts) may set a document `ready`; old version's file is unlinked AFTER commit via `resolveInside()`. `recoverInterruptedDocuments()` (startup, before listen) is the 2nd documented cross-user query, besides the trigger.
- ingestion logs: doc id, counts, ms, reason codes only. `error_message` only from `INGEST_REASONS`. never log chunk text, filenames, paths or raw error messages.
- /chat (`chat/answerQuestion.ts`): searchChunks -> `isConfident` (any `vectorSimilarity >= SIMILARITY_MIN` 0.55 OR `keywordScore >= KEYWORD_MIN` 0.2, never RRF score; else not-found, no LLM call) -> prompt (`chat/prompt.ts`, the only prompt text) -> `generateAnswer` -> `validateAnswer` -> `numbersAreGrounded` -> `saveExchange`. thresholds from a 6-chunk spike (off-topic <= 0.493, weakest answerable 0.611): re-tune on a real table-heavy pdf via /search.
- citations come ONLY from our search results; model text only picks which [n] and scores which piece of the chunk is the snippet (`chat/snippet.ts`: table = header + best row, prose = best 200-char window, else chunk start). any NOT_FOUND / no marker / out-of-range [n] / 2+ digit number not in a cited chunk or the question -> "I couldn't find this in your documents." derived numbers (sums, conversions) are false not-founds ON PURPOSE.
- `message_citations.source_number` (002) = the [n] the stored answer uses. not-found exchanges are saved too (no citations, so delete/re-upload never removes them). a 503 saves nothing.
- gemini: 30 s budget for ALL attempts, 3 tries on 429/5xx/network, timeout not retried, other 4xx -> 503 unavailable. key only in the `x-goog-api-key` header. logs: attempt, status, counts, reason codes, ms.
- injection (step 9, `chat/prompt.ts`): every tag carries a fresh per-request nonce (`id="..."`), the system instruction a fresh canary; lookalike/role tags in chunk, filename and question are escaped (`&lt;`); filename = one line, controls/bidi/zero-width removed, <= 120 chars. never filter document text by regex.
- output guard (`chat/outputGuard.ts`), after generate: canary/nonce/8-word system-instruction shingle -> `prompt_leak`; > 1500 chars -> `too_long` (never truncated); validate; any URL / link target not in a CITED chunk (checked on the raw text) -> `unlisted_url`; then `toPlainText` (images/HTML gone, links -> label), then leak + validate + URL checks AGAIN on the plain text (stripping tags can reassemble a split canary or URL), grounding.
- known gap: plain attacker prose with a valid [n], no numbers/links, passes every check (needs a semantic judge). tests: `injection.test.ts` (pure) + `injectionChat.test.ts` (compromised fake model).
- `backend/scripts/injection-eval.ts` = live eval vs real Gemini through the running stack, run by hand only (never in npm test, never reads .env).
- frontend: render answers and filenames as plain text, never HTML/markdown.
- generator is injected: `createApp({..., generator})`. tests use `fakeGenerator()` (captures prompts) or `unusedGenerator()` (throws).
- ingestion is injected: `createApp({..., ingestion})`. tests use the real tokenizer + fake embedder + `queue.whenIdle()`; the real model loads only in `npm run test:real` (never in `npm test`, the Stop hook runs it).

## how to work with me
- say what you're about to build before you build it
- one feature end to end, then the next. backend first, then frontend.
- run tests before saying something works
- small commits
- ask before adding a dependency
- unsure? say so and give 2 options with your pick
- when you change a decision above, update this file in the same commit
