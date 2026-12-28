FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig*.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim AS base
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && mkdir -p /data && chown node:node /data
COPY migrations ./migrations
COPY assets ./assets
USER node
CMD ["node","dist/server/server/main.js"]

FROM base AS release
COPY dist ./dist

FROM base AS app
COPY --from=build /app/dist ./dist
