# syntax=docker/dockerfile:1

# ---- Builder: bundle the local server into one self-contained ESM file ----
FROM node:24-slim AS builder

WORKDIR /app

# package.json references @serialstead/native via file:native/serialstead-native,
# so npm ci needs the native package manifest in place before installing.
COPY package.json package-lock.json ./
COPY native/ ./native/
RUN npm ci

COPY tsconfig*.json ./
COPY src/ ./src/
RUN npm run build:local

# ---- Runtime: dist/local-server.mjs bundles all dependencies, no node_modules ----
FROM node:24-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=8787 \
    AUTH_MODE=none \
    ALLOW_UNAUTHENTICATED_BIND=true

RUN mkdir -p /data && chown node:node /data

COPY --from=builder --chown=node:node /app/dist/local-server.mjs ./dist/local-server.mjs
COPY --chown=node:node public/ ./public/
COPY --chown=node:node migrations/ ./migrations/

USER node

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then(r => process.exit(r.ok || (process.env.AUTH_MODE === 'access' && (r.status === 401 || r.status === 403)) ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/local-server.mjs"]
