# IGORA AI Full-Stack Container (Dual GGUF + Sandboxed Terminal + App Builder)
# Pre-bakes BOTH Qwen3-1.7B-Q4_K_M.gguf and SmolVLM2-500M-Video-Instruct-Q8_0.gguf (+ mmproj)
# along with Node.js, Python 3, Git, and FFmpeg so every terminal and AI feature works immediately.

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      ffmpeg \
      git \
      libgomp1 \
      python3 \
      python3-pip \
      tar \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Node dependencies first for optimal Docker layer caching
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

# Copy application source and scripts
COPY . .

# Build frontend production bundle (with verified src/assets/images copied to dist/)
RUN npm run build

# Download and verify BOTH GGUF models + mmproj + llama-server binary
RUN chmod +x scripts/download-gguf.sh && bash scripts/download-gguf.sh .igora-gguf

# Prepare sandbox directory and drop privileges to non-root user
RUN mkdir -p /app/.igora-sandbox && chown -R node:node /app
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["npx", "tsx", "server.ts"]
