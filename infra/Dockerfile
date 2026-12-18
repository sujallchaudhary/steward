# ---- Stage 1: build the dashboard ----
FROM node:26-slim AS web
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
FROM node:26-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/brain/package.json packages/brain/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/mac-agent/package.json apps/mac-agent/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY packages ./packages
COPY apps/server ./apps/server
COPY --from=web /app/apps/web/dist ./apps/web/dist
# Apache-2.0 §4: ship the license and attribution notices with the image.
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md ./

USER node
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "apps/server/src/index.ts"]
