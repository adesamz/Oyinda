# Credit360 by AltBank: one image that serves the API and the built web app from the same origin, and runs the
# background worker. The database (PostgreSQL) and document storage are external: Supabase, or the Bank's own.
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter @gazelle/web build

FROM node:22-bookworm-slim
WORKDIR /app
RUN corepack enable && groupadd --system app && useradd --system --gid app --home /app app
COPY --from=build --chown=app:app /app /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000 \
    WEB_DIST_DIR=/app/apps/web/dist \
    TRUST_PROXY=true \
    COOKIE_SECURE=true
USER app
WORKDIR /app/apps/api
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "scripts/start.sh"]
