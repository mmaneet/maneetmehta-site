# Built with health/ as the root directory. The client tools (pg_dump) match the Postgres 17 server.
FROM node:22-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client-17 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["node", "server.js"]
