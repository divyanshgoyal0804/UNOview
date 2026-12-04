# UNOview edge agent: runs inside the customer network, dials out to the central server.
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
COPY apps/edge-agent apps/edge-agent
RUN npm run build -w @unoview/device-sdk && npm run build -w @unoview/edge-agent && npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/device-sdk/package.json packages/device-sdk/
COPY --from=build /app/packages/device-sdk/dist packages/device-sdk/dist
COPY --from=build /app/apps/edge-agent/package.json apps/edge-agent/
COPY --from=build /app/apps/edge-agent/dist apps/edge-agent/dist
WORKDIR /app/apps/edge-agent
# Unsent attendance events are kept here; mount a volume to keep them across container replacement.
RUN mkdir -p .edge && chown node .edge
USER node
EXPOSE 8555
CMD ["node", "dist/main.js"]
