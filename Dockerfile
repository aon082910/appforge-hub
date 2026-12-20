### Build the web SPA
FROM node:22-alpine AS web-build
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

### Build the server
FROM node:22-alpine AS server-build
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/ ./
RUN npm run build

### Install the shared runtime deps used by every generated app
FROM node:22-alpine AS runtime-build
WORKDIR /src/runtime-template
COPY server/runtime-template/package.json server/runtime-template/package-lock.json ./
RUN npm ci --omit=dev

### Final image
FROM node:22-alpine
RUN apk add --no-cache su-exec tzdata
WORKDIR /app

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

COPY --from=server-build /src/server/dist ./dist
# AoN Sign-In module (vendored). dist/ imports it as ../lib/aon-signin, and new generated apps get a copy of it.
COPY server/lib ./lib
COPY server/runtime-template ./runtime-template
COPY --from=runtime-build /src/runtime-template/node_modules ./runtime-template/node_modules
COPY --from=web-build /src/web/dist ./web-dist
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENV APPFORGE_DATA_DIR=/config \
    APPFORGE_WEB_DIST=/app/web-dist \
    APPFORGE_RUNTIME_TEMPLATE=/app/runtime-template \
    PORT=8000 \
    PUID=99 \
    PGID=100

VOLUME ["/config"]
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8000/api/auth/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/index.js"]
