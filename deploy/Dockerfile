FROM node:26.15.1-alpine AS base
RUN npm install --global pnpm@12.31.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/

FROM base AS web
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm run build

FROM base
ENV NODE_ENV=production
RUN pnpm install --frozen-lockfile --prod --filter "@pos/api..."
COPY packages packages
COPY apps/api apps/api
COPY --from=web /app/apps/web/dist web
ENV HOST=0.0.0.0 PORT=3000 WEB_ROOT=/app/web
USER node
EXPOSE 3000
CMD ["node", "apps/api/src/main.ts"]
