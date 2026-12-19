# ==========================================
# Stage 1: Build Frontend and Server Assets
# ==========================================
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install dependencies needed for node-gyp or native modules if any
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci

COPY . .

# Compile TypeScript and build production client assets
RUN npm run build

# Prune development dependencies
RUN npm prune --omit=dev

# ==========================================
# Stage 2: Production Runtime
# ==========================================
FROM node:22-bookworm-slim AS runner

WORKDIR /app

# Install standard CTF inspection utilities (strings, file, binutils)
RUN apt-get update && apt-get install -y --no-install-recommends \
    binutils \
    file \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV PORT=8080
ENV DATA_DIR=/data
ENV OPENCODE_ENABLED=false
ENV OPENCODE_SERVER_URL=
ENV OPENCODE_CLI_PATH=
ENV OPENCODE_MODEL=

# Create data directory and permissions
RUN mkdir -p /data/workspaces /data/terminal-history /data/agent-runs /data/agent-usage /data/stage5 /data/opencode \
    && chown -R node:node /app /data

# Copy production node_modules and built assets
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/server ./server
COPY --from=builder --chown=node:node /app/shared ./shared
COPY --from=builder --chown=node:node /app/server.ts ./server.ts
COPY --from=builder --chown=node:node /app/package.json ./package.json

USER node

EXPOSE 8080

CMD ["./node_modules/.bin/tsx", "server.ts"]
