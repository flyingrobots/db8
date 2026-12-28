FROM node:22-bookworm-slim

WORKDIR /app

# Copy dependency manifests first for layer caching
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts

# Copy runtime sources (server, CLI, SQL schema/RPC/RLS, scripts, static assets)
COPY server ./server
COPY bin ./bin
COPY db ./db
COPY scripts/prepare-db.js ./scripts/prepare-db.js
COPY public ./public

# Writable data directory for persistent Ed25519 signing keys
RUN mkdir -p /var/lib/db8/keys && chown -R node:node /var/lib/db8 /app

USER node

ENV NODE_ENV=production
ENV PORT=3000
ENV SIGNING_PRIVATE_KEY_PATH=/var/lib/db8/keys/db8_signing_key
ENV SIGNING_PUBLIC_KEY_PATH=/var/lib/db8/keys/db8_signing_key.pub

EXPOSE 3000

CMD ["node", "server/rpc.js"]
