# bookworm-slim (glibc), not alpine: onnxruntime for local embeddings needs glibc.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Bakes the embedding model into the image, so the first start needs no download.
# Copies ONLY the three files the prefetch needs: this layer stays cached unless they (or the deps) change.
# The cache path is MODEL_CACHE_DIR from config.ts (/app/.model-cache here), not a duplicated string.
FROM node:22-bookworm-slim AS model
WORKDIR /app
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist/config.js ./dist/config.js
COPY --from=build /app/dist/embedding/bge.js /app/dist/embedding/prefetch.js ./dist/embedding/
RUN node dist/embedding/prefetch.js

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
# Root-owned and read-only for the node user: if a model file were ever missing, loading fails loudly
# (EACCES) instead of silently downloading at runtime.
COPY --from=model /app/.model-cache ./.model-cache
# Uploads live on a named volume mounted here. A new, empty named volume copies this
# directory's ownership, so the non-root node user can write to it.
RUN mkdir -p /app/uploads && chown node:node /app/uploads && chmod 700 /app/uploads
USER node
CMD ["node", "dist/index.js"]
