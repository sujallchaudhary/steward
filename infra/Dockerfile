# ---- Stage 1: build the dashboard ----
FROM node:24-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/brain/package.json packages/brain/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/mac-agent/package.json apps/mac-agent/
RUN npm ci --ignore-scripts
COPY apps/web ./apps/web
RUN npm run build -w @steward/web

# ---- Stage 2: server (runs TypeScript directly with tsx) ----
FROM node:24-slim
# Pick up Debian security fixes newer than the base image (the release scan fails on fixed HIGH CVEs).
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/brain/package.json packages/brain/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/mac-agent/package.json apps/mac-agent/
# npm is only needed to install: remove it (and its bundled deps, e.g. tar) from the runtime image.
# Everything at runtime runs through `node` (server, healthcheck, login-link CLI).
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm
COPY packages ./packages
COPY apps/server ./apps/server
COPY --from=web /app/apps/web/dist ./apps/web/dist
# Apache-2.0 §4: ship the license and attribution notices with the image.
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md ./
# The release this image is (release.yml passes the tag's version); "dev" otherwise. Read by
# apps/server/src/updates.ts for Settings → Updates. Kept late so it doesn't bust the layer cache.
ARG STEWARD_VERSION=dev
ENV STEWARD_BUILD_VERSION=$STEWARD_VERSION
LABEL org.opencontainers.image.version=$STEWARD_VERSION

USER node
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "apps/server/src/index.ts"]
