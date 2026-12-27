# Built with health/ as the root directory. The client tools (pg_dump) match the Postgres 17 server.
FROM node:22-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client-17 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
# Railway bills memory by the minute: collect short-lived objects often and keep two malloc arenas, not one per core
ENV NODE_OPTIONS="--max-old-space-size=256 --max-semi-space-size=1" MALLOC_ARENA_MAX=2
CMD ["node", "server.js"]
