FROM docker:29.10.2-cli AS sandbox-docker-cli

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.dashboard.json vite.config.ts ./
COPY dashboard ./dashboard
COPY src ./src
COPY scripts/ci-artifacts.mjs ./scripts/ci-artifacts.mjs
RUN npm run build && npm run build:dashboard && npm prune --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client \
  && rm -rf /var/lib/apt/lists/*
# Strict sandbox mounts need a client that supports non-recursive binds.
# Copy only the official static CLI; no daemon or host installation.
COPY --from=sandbox-docker-cli /usr/local/bin/docker /usr/local/bin/docker
RUN docker --version | grep -F 29.10.2
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY db ./db
RUN mkdir -p /backups && chown node:node /backups
USER node
