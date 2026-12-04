# Build context: provider/.
FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM dependencies AS ui-build
RUN bun install --frozen-lockfile
COPY ui ./ui
# Tailwind collects class names from the pages.
COPY public ./public
RUN bun run build:ui

FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY schema ./schema
COPY agreement ./agreement
COPY public ./public
COPY --from=ui-build /app/public/portal-ui.js /app/public/portal.css ./public/
USER bun
ENV NODE_ENV=production PORT=8093
EXPOSE 8093
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD bun -e 'const r=await fetch("http://127.0.0.1:8093/health");process.exit(r.ok?0:1)'
CMD ["bun","src/server.ts"]
