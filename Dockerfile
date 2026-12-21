FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,id=twiggy-genie-npm,target=/root/.npm \
    npm ci --no-audit --no-fund --prefer-offline --maxsockets=6 --fetch-timeout=45000 --fetch-retries=2
COPY . .
RUN npm run typecheck && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production TWIGGY_BIND_ALL=1 PORT=4317
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY src ./src
USER node
EXPOSE 4317
CMD ["node", "src/server.ts"]
