# frontend

Next.js 16 (App Router) + Tailwind 4 + TypeScript. One page: login/register, then documents (left) and chat (right).

## Run locally

The whole stack (db + backend + this frontend) runs with one command: see **Run** in the root
[README](../README.md). To work on the frontend outside Docker:

```sh
docker compose up -d --build db backend     # from the repo root; needs .env (see the root README)
cd frontend
npm install
npm run build && npm start                  # http://localhost:3000
# or: npm run dev
```

## BACKEND_URL is a build-time setting

The browser only calls same-origin `/api/*`. `next.config.ts` rewrites that to `BACKEND_URL`
(default `http://127.0.0.1:4000`). Rewrites are resolved when **`next build`** runs and written into
`.next/routes-manifest.json`, so setting `BACKEND_URL` on an already built app changes nothing. Rebuild:

```sh
BACKEND_URL=http://backend:4000 npm run build
```

The `Dockerfile` takes it as a build arg (`ARG BACKEND_URL` then `ENV BACKEND_URL=$BACKEND_URL` before
`RUN npm run build`); `docker-compose.yml` passes `http://backend:4000`. `next dev` reads it when it starts. There are no `NEXT_PUBLIC_*` variables and no
secrets in the frontend.

## Proxy limits (verified, not assumed)

Next's rewrite proxy forwards a *cloned* request body that it silently cuts at 10 MB, and it times out
after 30 s. The backend accepts 20 MB uploads and `/chat` can take ~30 s or more, so `next.config.ts` sets
`experimental.proxyClientMaxBodySize: "21mb"` and `experimental.proxyTimeout: 90_000`.
`npm run check:proxy` (manual, ~1-2 min) builds into `.next-proxycheck`, runs the standalone server
against a stub backend and checks: a 15 MB upload arrives byte-complete, a 45 s `/chat` gets its
answer, and the security headers are set. With the defaults, both proxy checks fail (500 at 10 MB / 30.0 s).
The cloned body is held in memory, so each in-flight upload costs up to ~21 MB of RAM.

## Security choices

- **Token in `sessionStorage`** (`lib/session.ts`): survives a reload, gone when the tab closes, not
  shared across tabs. Any XSS on this origin could read it. The mitigation: everything the server sends
  (answers, filenames, snippets, errors) is rendered as React text: no `dangerouslySetInnerHTML`
  (lint rule `react/no-danger`), no markdown renderer. Citation chips are built by splitting the string.
- Any 401 (except a failed login) clears the token and returns to the login screen.
- Headers: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
  `Content-Security-Policy: frame-ancestors 'none'`. No strict CSP: App Router's inline bootstrap
  scripts would need per-request nonces (a `proxy.ts` + dynamic rendering). Follow-up.
- No third-party requests: system fonts, no analytics, no CDN.
- **Next.js telemetry is off.** By default `next dev/build/start` send anonymous usage data to Vercel
  (`telemetry.nextjs.org`). The npm scripts set `NEXT_TELEMETRY_DISABLED=1`, so use `npm run build`,
  not a bare `npx next build`. The prefix is sh syntax (macOS, Linux, Docker); on Windows cmd set the
  variable yourself. The `Dockerfile` sets `ENV NEXT_TELEMETRY_DISABLED=1` too (build and runtime), because
  `node server.js` doesn't go through npm.

## Checks

```sh
npm test            # vitest + testing library
npm run typecheck
npm run lint
npm run build
npm run check:proxy # manual, slow
```
