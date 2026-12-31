# Build context: gateway/.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS runtime
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*

FROM runtime AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM runtime
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY schema ./schema
# SSH hardware verification: the checker uploaded to miners, and the OpenSSH client that runs it.
COPY hwcheck/kitani_hwcheck.py ./hwcheck/kitani_hwcheck.py
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
# Fingerprints hold the hidden probe prompts: mounted at runtime, never baked into the image.
RUN mkdir -p /app/fingerprints /app/tokenizers /var/lib/kitani-capacity && chown bun /var/lib/kitani-capacity /app/fingerprints /app/tokenizers && chmod 700 /var/lib/kitani-capacity
RUN install -d -m 0700 -o bun /run/kitani-audit && install -d -m 0700 -o bun /var/lib/kitani-hardware
USER bun
ENV NODE_ENV=production PORT=8090
EXPOSE 8090
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD bun -e 'const r=await fetch("http://127.0.0.1:8090/health");process.exit(r.ok?0:1)'
STOPSIGNAL SIGTERM
CMD ["bun","src/server.ts"]
