#!/usr/bin/env bash
# One-command run: creates .env (if missing), then builds and starts db + backend + frontend.
#   ./scripts/setup.sh
# Asks for GEMINI_API_KEY without echo. The key is never printed, logged, or passed as a command argument
# (only bash builtins touch it), so it doesn't show up in `ps` either. An existing .env is never overwritten.
# Works on macOS's bash 3.2.
set -euo pipefail
set +x # never trace: a trace would print the key

cd "$(dirname "$0")/.."

die() { printf 'setup: %s\n' "$1" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "docker not found. Install Docker Desktop (or Docker Engine + Compose v2)."
docker compose version >/dev/null 2>&1 || die "'docker compose' (v2) not found."
[ -f .env.example ] || die ".env.example missing: run this from a clone of the repo."

if [ -e .env ]; then
  printf 'setup: .env exists, leaving it untouched (delete it to start over).\n' >&2
else
  command -v openssl >/dev/null 2>&1 || die "openssl not found (needed to generate JWT_SECRET)."
  umask 077 # .env and its temp file: owner read/write only

  printf 'Gemini API key (free: https://aistudio.google.com/apikey), input hidden: ' >&2
  IFS= read -rs gemini_key || true
  printf '\n' >&2
  [ -n "$gemini_key" ] || die "no key entered, nothing written."
  [[ "$gemini_key" =~ ^[A-Za-z0-9_-]+$ ]] || die "key has unexpected characters (expected letters, digits, '-' or '_'), nothing written."

  jwt_secret="$(openssl rand -hex 32)"
  [ "${#jwt_secret}" -eq 64 ] || die "openssl rand failed."

  tmp=".env.tmp.$$"
  trap 'rm -f "$tmp"' EXIT
  # Copy .env.example line by line, filling only the two empty secret lines. Builtins only.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "JWT_SECRET=") printf 'JWT_SECRET=%s\n' "$jwt_secret" ;;
      "GEMINI_API_KEY=") printf 'GEMINI_API_KEY=%s\n' "$gemini_key" ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < .env.example > "$tmp"
  unset gemini_key jwt_secret

  grep -q '^JWT_SECRET=.' "$tmp" && grep -q '^GEMINI_API_KEY=.' "$tmp" \
    || die ".env.example no longer has empty JWT_SECRET= / GEMINI_API_KEY= lines, nothing written."
  # ln = atomic create that fails if .env appeared meanwhile: never clobbers.
  ln "$tmp" .env || die ".env appeared while running, left it untouched."
  rm -f "$tmp"
  printf 'setup: wrote .env (JWT_SECRET generated, permissions 600).\n' >&2
fi

printf 'setup: building and starting (first build takes a few minutes)...\n' >&2
docker compose up --build -d --wait --wait-timeout 600 \
  || die "services did not become healthy. See: docker compose ps && docker compose logs backend frontend"

curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:3000/api/health \
  || die "frontend is up but http://127.0.0.1:3000/api/health failed. See: docker compose logs frontend backend"

printf 'setup: ready at http://localhost:3000\n' >&2
