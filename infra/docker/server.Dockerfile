# UNOview central server (API + RTSP proxy) with the built web UI.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/device-sdk/package.json packages/device-sdk/
COPY apps/server/package.json apps/server/
COPY apps/edge-agent/package.json apps/edge-agent/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY tsconfig.base.json ./
COPY packages/device-sdk packages/device-sdk
COPY apps/server apps/server
COPY apps/web apps/web
RUN npm run build -w @unoview/device-sdk \
 && npm run build -w @unoview/server \
 && npm run build -w @unoview/web \
 && npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/device-sdk/package.json packages/device-sdk/
COPY --from=build /app/packages/device-sdk/dist packages/device-sdk/dist
COPY --from=build /app/apps/server/package.json apps/server/
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/web/dist apps/web/dist
ENV WEB_DIST_DIR=/app/apps/web/dist
WORKDIR /app/apps/server
USER node
EXPOSE 8080 8555
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:${PORT:-8080}/api/health || exit 1
CMD ["node", "dist/main.js"]
