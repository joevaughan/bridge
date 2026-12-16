# Build context is hub/. The UI lives in hub/ui (its own npm package).
#
# No "# syntax=" line on purpose: it would make every build fetch the
# Dockerfile frontend from Docker Hub, and nothing here needs it.
#
# The base image is a build argument so CI can take the same official Node
# image from a mirror: Docker Hub refuses anonymous pulls from shared CI
# addresses when it is busy (HTTP 429), which failed a publish on 2026-12-16.
ARG NODE_IMAGE=node:26-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json .npmrc ./
RUN npm ci
COPY src ./src
RUN npm run build
# The UI: dependencies first (cached until its lockfile changes), then sources, then build to /app/ui/dist.
WORKDIR /app/ui
COPY ui/package.json ui/package-lock.json ui/.npmrc ./
RUN npm ci
COPY ui/ ./
RUN npm run build

FROM ${NODE_IMAGE}
ENV NODE_ENV=production PORT=8700 DATA_DIR=/data
WORKDIR /app
# The hub's one runtime dependency (yaml). .npmrc carries engine-strict.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY public ./public
COPY --from=build /app/ui/dist ./ui/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8700
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8700)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
