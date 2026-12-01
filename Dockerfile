# Stage 1: build with bun
FROM oven/bun:1 AS builder
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
ARG NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
ARG NEXT_PUBLIC_POSTHOG_HOST
# GIT_SHA versions the precached app shell; SW_KILL_SWITCH=1 ships the self-removing worker.
ARG GIT_SHA=unknown
ARG SW_KILL_SWITCH=
RUN GIT_SHA=$GIT_SHA SW_KILL_SWITCH=$SW_KILL_SWITCH bun run build

# Stage 2: minimal runtime
FROM node:22-alpine AS runner
WORKDIR /app
ARG GIT_SHA=unknown
ARG BUILD_TIME=unknown
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 GIT_SHA=$GIT_SHA BUILD_TIME=$BUILD_TIME
# Heap cap below the container's mem_limit (512m, /opt/skarnik/docker-compose.yml): V8 collects harder
# instead of growing until the kernel OOM-kills. Warmup (search index + offline shards) peaks ~430 MB RSS.
ENV NODE_OPTIONS=--max-old-space-size=384
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
# Offline shards and the search index between restarts (#40); mount a volume here so deploys keep them.
ENV OFFLINE_DATA_DIR=/app/data
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["node", "server.js"]
