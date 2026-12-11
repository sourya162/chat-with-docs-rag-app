# bookworm-slim (glibc), not alpine: onnxruntime for local embeddings needs glibc later.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
# Uploads live on a named volume mounted here. A new, empty named volume copies this
# directory's ownership, so the non-root node user can write to it.
RUN mkdir -p /app/uploads && chown node:node /app/uploads && chmod 700 /app/uploads
# The embedding model downloads here on first use (step 10 bakes it into the image instead).
RUN mkdir -p /app/.model-cache && chown node:node /app/.model-cache
USER node
CMD ["node", "dist/index.js"]
