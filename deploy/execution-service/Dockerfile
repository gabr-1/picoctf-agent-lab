# ==========================================
# Standalone Linux Execution Service Image
# ==========================================
FROM node:22-bookworm-slim AS runner

WORKDIR /app

# Install CTF inspection & analysis utilities (no unrestricted privileged services)
RUN apt-get update && apt-get install -y --no-install-recommends \
    binutils \
    file \
    xxd \
    python3 \
    git \
    curl \
    unzip \
    zip \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV PORT=8080
ENV EXECUTION_SERVICE_PORT=8080
ENV DATA_DIR=/data/exec-workspaces

COPY package*.json ./
RUN npm ci --omit=dev

# Copy only execution-service backend modules & shared contracts
COPY tsconfig.json ./
COPY shared ./shared
COPY server/interfaces ./server/interfaces
COPY server/config ./server/config
COPY server/execution ./server/execution
COPY server/security ./server/security
COPY server/terminal ./server/terminal
COPY server/execution-service ./server/execution-service

RUN mkdir -p /data/exec-workspaces/workspaces \
    && chown -R node:node /app /data

USER node

EXPOSE 8080

CMD ["./node_modules/.bin/tsx", "server/execution-service/index.ts"]
