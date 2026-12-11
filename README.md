# Chat with your documents

Upload PDFs, ask questions, get answers with citations (document, page, quote).
Next.js + Tailwind frontend, Express backend, Postgres + pgvector, all TypeScript.

## Run

You need Docker with Compose v2 (Docker Desktop is fine), `openssl`, `curl`, and one free
[Gemini API key](https://aistudio.google.com/apikey). Nothing else: embeddings run locally, and the model
is baked into the backend image, so the first start doesn't download it.

```sh
git clone <this repo> && cd <repo>
./scripts/setup.sh
```

The script:

1. Creates `.env` from `.env.example` if it doesn't exist (permissions 600). It generates `JWT_SECRET`
   with `openssl rand -hex 32` and asks for `GEMINI_API_KEY` without echoing it. The key is never printed
   or logged. It never overwrites an existing `.env`: delete the file to start over.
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

`.env` stays after either command. `BACKEND_URL` is baked into the frontend at build time, so after
changing `BACKEND_PORT` run `docker compose up --build` to rebuild.
