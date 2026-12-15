# Steward server: runs TypeScript directly with tsx (no build step).
FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production

# Install deps first for layer caching. --ignore-scripts: nothing at runtime needs install scripts
# (esbuild's platform binary arrives as an optional dependency).
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/brain/package.json packages/brain/
COPY apps/server/package.json apps/server/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY packages ./packages
COPY apps ./apps

USER node
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "apps/server/src/index.ts"]
