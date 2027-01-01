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
  && apt-get install -y --no-install-recommends git docker.io openssh-client \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY db ./db
RUN mkdir -p /backups && chown node:node /backups
USER node
