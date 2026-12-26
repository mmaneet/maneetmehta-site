# Built with texts/ as the root directory. store.py needs Python and one library, for encryption.
FROM node:22-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-cryptography tzdata && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV TZ=America/New_York PYTHONDONTWRITEBYTECODE=1
CMD ["node", "server.js"]
