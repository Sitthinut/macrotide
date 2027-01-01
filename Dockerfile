# Macrotide — containerized self-host image.
#
# Single Next.js process over a local SQLite file (better-sqlite3, a native
# module). Two stages: a builder that compiles the native module + runs
# `next build`, and a slim runner.
#
# We deliberately ship the full source tree + node_modules (not a `standalone`
# trace) into the runner because:
#   - migrate() reads the SQL files in lib/db/migrations/ from disk at startup
#     (resolved relative to WORKDIR), and
#   - the maintenance jobs run the TypeScript in scripts/ + lib/ via `tsx`
#     through `docker compose run --rm --no-deps`.
# A standalone trace would drop both. node_modules is pruned to production
# dependencies after the build, so test and lint tools never reach the runner;
# anything the runner executes (tsx included) belongs in `dependencies`.

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS builder
WORKDIR /app

# Toolchain for better-sqlite3's node-gyp build.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
# lib/auth reads AUTH_SECRET at module-eval, and Next sets NODE_ENV=production
# during `next build` — so a value must be present at BUILD time or page-data
# collection throws. This placeholder is build-only and never signs real
# sessions; the runtime secret comes from compose `env_file` (.env.local).
# Mirrors the CI build step.
RUN AUTH_SECRET=docker-build-placeholder-not-used-at-runtime-32chars npm run build
# Drop devDependencies now the build is done, and Next's build cache (webpack
# and SWC caches only the build reads; the runner makes an empty .next/cache
# for the images it resizes at runtime). Pruning keeps the better-sqlite3
# binary compiled above, which a fresh `npm ci --omit=dev` would rebuild.
# `--omit=dev` keeps packages the lockfile marks devOptional: dev tools that a
# production package lists only as an optional peer (better-auth names vitest
# and drizzle-kit), so those are removed by hand. Platform binaries (os/cpu set)
# stay, in case a runtime optional one is shared with a dev tool. `npm ls` then
# fails the build if anything a production dependency needs went with them.
RUN npm prune --omit=dev \
  && node -e 'const fs = require("node:fs"); for (const [p, e] of Object.entries(require("./package-lock.json").packages)) if (e.devOptional && !e.os && !e.cpu) fs.rmSync(p, { recursive: true, force: true });' \
  && find node_modules/.bin -xtype l -delete \
  && npm ls --omit=dev --all > /dev/null \
  && rm -rf .next/cache

# ── Runner ───────────────────────────────────────────────────────────────────
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/app/data/app.db \
    MARKET_DB_PATH=/app/data/market.db

# Everything from the builder: production node_modules (better-sqlite3 .node
# built for this arch), the .next build, source (migrations + job scripts), configs.
COPY --from=builder /app ./

# The SQLite file + daily backups live here; mounted as a volume at runtime.
# node_modules already owns uid 1000 (the `node` user); align /app/data too.
# .next/cache is where Next keeps resized images at runtime.
RUN mkdir -p /app/data /app/.next/cache && chown -R node:node /app/data /app/.next/cache

USER node
EXPOSE 3000

# Node 24 has global fetch — no extra packages needed for the healthcheck.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "run", "start"]
