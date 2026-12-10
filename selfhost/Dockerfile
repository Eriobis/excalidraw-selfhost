# Self-hosted Excalidraw, built with bun, served by nginx.
# Build context = repository root (see selfhost/compose.yaml).
FROM oven/bun:1.4.5 AS bun

FROM node:24 AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /opt/node_app
COPY . .
COPY selfhost/env.production.local excalidraw-app/.env.production.local
RUN --mount=type=cache,id=bun-cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile
ARG NODE_ENV=production
RUN cd excalidraw-app && bun --bun run build:app:docker \
 && cp -r ../packages/excalidraw/fonts/Assistant build/fonts/Assistant

FROM nginx:stable-alpine
COPY --from=build /opt/node_app/excalidraw-app/build /usr/share/nginx/html
