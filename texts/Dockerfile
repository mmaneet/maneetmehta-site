# Built with texts/ as the root directory. store.py needs Python and one library, for encryption.
FROM node:22-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-cryptography tzdata && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV TZ=America/New_York PYTHONDONTWRITEBYTECODE=1
# Railway bills memory by the minute: collect short-lived objects often and keep two malloc arenas, not one per core
ENV NODE_OPTIONS="--max-old-space-size=512 --max-semi-space-size=1" MALLOC_ARENA_MAX=2
CMD ["node", "server.js"]
