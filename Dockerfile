# syntax=docker/dockerfile:1

FROM node:22-alpine AS base
WORKDIR /app

# Copy minimal runtime manifest first for better layer caching
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts

# Prepare writable data directory owned by the non-root node user
RUN mkdir -p /app/data/uploads /app/data/packages /app/web \
    && chown -R node:node /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8090 \
    DATA_DIR=/app/data \
    WEB_DIR=/app/web

USER node

EXPOSE 8090
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8090) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
