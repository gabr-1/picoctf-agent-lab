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
COPY server/terminal ./server/terminal
COPY server/execution-service ./server/execution-service

# Ensure tsx is available if not in prod dependencies, or install tsx globally/locally
RUN npm install --no-save tsx

RUN mkdir -p /data/exec-workspaces/workspaces \
    && chown -R node:node /app /data

USER node

EXPOSE 8080

CMD ["npx", "tsx", "server/execution-service/index.ts"]
