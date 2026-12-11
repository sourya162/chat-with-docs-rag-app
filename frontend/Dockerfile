# Next standalone build. Same base as the backend (glibc, Node 22).
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim AS build
WORKDIR /app
# The /api/* -> BACKEND_URL rewrite is resolved HERE, by `next build`, and baked into the output.
# Changing BACKEND_URL on the running container does nothing: rebuild (compose passes it as a build arg).
ARG BACKEND_URL
ENV BACKEND_URL=$BACKEND_URL NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime
# HOSTNAME=0.0.0.0: listen on the container interface; compose publishes it on 127.0.0.1 only.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
WORKDIR /app
# Root-owned, read-only for the node user.
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
USER node
EXPOSE 3000
CMD ["node", "server.js"]
