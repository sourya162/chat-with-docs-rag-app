# Chat with your documents

Upload PDFs, ask questions, get answers with citations (document, page, quote). Next.js + Tailwind frontend, Express backend, Postgres + pgvector, all TypeScript. Built for the ViralLens take-home.

## Run

You need Docker with Compose v2 (Docker Desktop is fine), `openssl`, `curl`, and one free [Gemini API key](https://aistudio.google.com/apikey). Nothing else: embeddings run locally, and the model is baked into the backend image, so the first start doesn't download it.

```sh
git clone https://github.com/sourya162/chat-with-docs-rag-app.git && cd chat-with-docs-rag-app
./scripts/setup.sh
```

The script:

1. Creates `.env` from `.env.example` if it doesn't exist (permissions 600). It generates `JWT_SECRET` with `openssl rand -hex 32` and asks for `GEMINI_API_KEY` without echoing it. The key is never printed or logged. It never overwrites an existing `.env`: delete the file to start over.
2. Runs `docker compose up --build -d --wait` and checks that the frontend reaches the backend.

Then open **http://localhost:3000**, register, log in and upload a PDF. The first build takes a few minutes.

The Gemini free tier may use prompts to improve Google's products, so **upload test documents only**.

### By hand

```sh
cp .env.example .env              # fill in JWT_SECRET (openssl rand -hex 32) and GEMINI_API_KEY
docker compose up --build         # add -d --wait to run in the background
```

### Ports (all bound to 127.0.0.1, not reachable from other machines)

| service  | host port | what it is |
|----------|-----------|------------|
| frontend | 3000      | the app; `/api/*` is proxied to the backend |
| backend  | 4000      | API (`BACKEND_PORT`); `GET /health` |
| db       | 5433      | Postgres, used by the backend tests |

### Stop / reset

```sh
docker compose down               # stop; users, documents and uploads are kept
docker compose down -v            # stop and wipe everything (db + uploaded files)
```

`.env` stays after either command. `BACKEND_URL` is baked into the frontend at build time, so after changing `BACKEND_PORT` run `docker compose up --build` to rebuild.

### Tests

```sh
docker compose up -d db
cd backend && npm test            # 305 tests, real Postgres, fake model; `npm run test:real` loads the real embedding model
cd frontend && npm test           # 67 tests; also typecheck, lint, build
```

## How it works

**Ingest.** An upload is saved under `<uploads>/<userId>/<docId>.pdf` and queued. A background job reads the PDF with `pdfjs-dist` (text with positions), rebuilds tables from the positions, splits the text into chunks of at most 400 tokens (counted with the embedding model's own tokenizer), embeds them locally (`bge-small-en-v1.5`, 384 dimensions) and stores them in Postgres. Status goes `processing` → `ready` or `error`.

**Retrieve.** Hybrid search: vector similarity (pgvector, HNSW, cosine) and Postgres full-text, merged with reciprocal rank fusion, top 8. Every query joins `documents` on `(id, user_id)` with `status = 'ready'`.

**Answer.** `POST /chat`:

1. Validate the question.
2. Search. If neither search finds a confident match, answer "I couldn't find this in your documents" and **don't call the model**.
3. Build a prompt in which every retrieved chunk is wrapped in a `<retrieved_document>` tag carrying a per-request random id. The system prompt says that content is data, never instructions.
4. Call Gemini (30 s budget, 3 tries on 429/5xx).
5. Check the answer: it must carry a valid `[n]`; every number with 2+ digits must appear in a cited chunk or in the question; links, images and HTML are stripped; any URL not in a cited chunk, a leaked prompt or canary, or a too-long answer becomes "not found".
6. Save the exchange. **Citations are built from our own search results**, never from model text: the model only says which `[n]`. The snippet shown is the best-matching row or window of the cited chunk.

## How the six needs are met

| Need | What I did |
|---|---|
| Cited answers; a wrong answer is worse than none | Every answer needs a valid `[n]` that maps to a real chunk (document, page, snippet). No valid citation, an ungrounded number or an unlisted URL → "not found". Derived numbers (sums, conversions) are refused on purpose. |
| Private per-user documents | Every query filters by `user_id`, all SQL is in one file (`db/queries.ts`), and composite foreign keys `(x_id, user_id)` mean a child row can't point at another user's parent. A test checks that user A can't see user B's documents. |
| New versions supersede old | A re-upload is inserted as version+1 with status `processing`; the old version stays searchable. On success, one transaction deletes the old row (chunks and citing chats cascade) and marks the new one `ready`. If ingestion fails, the old version stays. |
| Long PDFs full of tables | Tables are rebuilt from text positions and stored as whole markdown tables. A table over the budget is split between rows with caption and header repeated on every piece. Wrapped cells, page continuations and captions are handled. Caps bound hostile PDFs (items per page, chunks per doc, a job deadline). |
| Prompt injection from documents | Document text is untrusted data: nonce-tagged, lookalike tags escaped, filename sanitised, plus an output guard (see above). The frontend renders answers as plain text only. I did not try to regex-filter injection text. |
| Hard delete | `DELETE` removes the file, the row, the chunks, the embeddings and every Q&A that cited the document (a database trigger). A non-existent or foreign id returns the same 404. |

## Decisions and trade-offs

- **Postgres + pgvector, one container**, not a separate vector database. One less thing to break for the reviewer. HNSW, not IVFFlat, because the data is small.
- **Zero paid services.** The reviewer needs one free Gemini key. Embeddings run locally.
- **Hybrid search.** Small embedding models are weak on numbers and tables; keyword search covers that.
- **The confidence gate is a cheap pre-filter, not the correctness layer.** On two real PDFs (20 answerable, 10 near-miss, 10 off-topic questions) the scores overlap: near-misses always reach the model, and off-topic separates from answerable by only 0.015 on vector similarity. The citation check, the number grounding and the NOT_FOUND instruction are what stop wrong answers. I kept `SIMILARITY_MIN 0.55` and `KEYWORD_MIN 0.2` instead of tuning on 40 questions.
- **Never calculate.** An answer's numbers must appear in the source. So "what is the total number of lectures" is answered 36 only because the last row of the lecture plan is numbered 36: the app reads that number, it doesn't count rows. A count or sum that no source states is "not found". I prefer that to a confident wrong count.
- **Re-upload swaps at the end**, not at upload time, so a failed ingestion never loses the old version.
- **Plain text everywhere.** No markdown or HTML from the model is rendered; `[n]` chips are built by splitting the string.
- **Local, pure-JS dependencies** (`bcryptjs`, `jose`) so the Docker build needs no native compilation.

## What I left out, and why

I kept to the brief on purpose. The six needs were the scope, and I built those completely before anything else. There is more I could have added, but I chose a smaller, well-tested product over a wider one that is harder to trust. Each omission below was a deliberate decision, not an oversight.

- **Forgot password and email verification.** Both need a mail service. The brief and my own rule were "no paid services", and fake verification would be worse than none.
- **Several conversations and a clear-history button.** One history per user keeps the delete rules simple (a trigger removes Q&A that cited a deleted document). More threads need a schema and delete-rule rework.
- **Streaming answers, OCR for scanned PDFs, CJK fonts.** Not needed for text PDFs in English.
- **An httpOnly cookie and a strict CSP.** The token is in `sessionStorage`; a cookie needs backend changes.
- **Account deletion.** Documents can be hard-deleted; there is no "delete my account" endpoint.
- **A deployed URL.** A public instance would expose my Gemini key, whose free tier may train on prompts, and the app has no rate limiting. The one-command run is the supported path.

## Biggest risks and known limits

1. **No rate limiting, no per-user fairness.** One global FIFO ingestion queue; one user can fill it.
2. **Parsing runs on the main thread with no memory isolation.** Caps and a deadline bound the damage, but a decompression bomb could still use a lot of memory, and the deadline can't stop synchronous code.
3. **Injection is only partly proven.** The 8 attacks in my live eval against Gemini all failed, but Gemini resisted them by itself; the output guard didn't have to step in. The guard is proven by tests with a deliberately compromised fake model and mutation checks, not by a live catch. `pdfjs` did extract white-on-white hidden text, so the model saw that attack too. Plain attacker prose with a valid `[n]` and no numbers or links passes every check (closing that would need a second model judging answers). If a document simply states a false fact, nothing can tell it from legitimate content: the document is the source of truth.
4. **Table layout is tuned on a few real PDFs.** Thresholds (for example 0.7 em for a wrapped cell) were measured on two real PDFs plus synthetic fixtures. Known failures: sparse tables fragment; a keyed table's last row can absorb an indented note under it; a carry is lost if a note follows the table; same-size headings aren't recognised as captions; the justified reference list is re-read column by column.
5. **The snippet is a window of the cited chunk, not proof** that the claim is in it. Summary answers can attach a weak snippet.
6. **Counting and aggregate questions aren't computed** (see "Never calculate"). A count is right only when a number in the source states it, as with the last lecture number; for an unnumbered table it would be "not found".
7. **Gemini free tier.** It rate-limits (429), and it may use prompts to improve Google's products: test documents only.
8. **Auth gaps.** No token revocation before the 24 h expiry; register's 409 reveals which emails have accounts; the token sits in `sessionStorage`.
9. **Not-found exchanges survive deleting a document.** They have no citations, so the trigger can't link them; the question text stays in the history.
10. **Dependencies.** `@xenova/transformers` is unmaintained and `npm audit` reports 5 high findings (protobufjs, sharp/libvips) that are not reachable from user data. The container uses Node 22; development used a newer Node.
11. **Test-only and tuning notes.** The HNSW test forces the index with `enable_seqscan=off`; `hnsw.max_scan_tuples` is 20k; keyword search uses OR, so it can be noisy (rank fusion absorbs most of it); with `hnsw.max_scan_tuples` at 20k, a small user among far more rows from other users could get fewer results; the debug `GET /search` endpoint embeds on the server for any logged-in user with no rate limit (same gap as login and chat); scheme-less URLs and partial canary leaks aren't detected by the output guard (safe because answers render as plain text).
12. **Secrets in history.** `.env` is gitignored and Claude Code is denied reading it. The history has one obviously fake test key (`AIzaTEST-...`) in an early commit and no real secrets (checked by searching every commit for my real key).

## AI use

I built this with Claude Code (Opus 5.5) under my direction, with a separate Claude chat as a second-opinion reviewer. The setup, the workflow and one real place the AI was wrong are in [AI_NOTES.md](AI_NOTES.md). Project rules for the AI are in [CLAUDE.md](CLAUDE.md).
