# Build context: provider/.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS runtime
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*

FROM runtime AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM dependencies AS ui-build
RUN bun install --frozen-lockfile
COPY ui ./ui
# Tailwind collects class names from the pages.
COPY public ./public
RUN bun run build:ui

FROM runtime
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
