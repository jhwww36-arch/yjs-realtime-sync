FROM node:22-alpine

# git + openssh-client enable optional off-site Git backup push via SSH Deploy Key
RUN apk add --no-cache git openssh-client

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY scripts ./scripts

RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=3200
ENV DATA_DIR=/app/data
ENV NODE_OPTIONS="--max-old-space-size=256"

EXPOSE 3200

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3200/health || exit 1

CMD ["node", "src/index.mjs"]
