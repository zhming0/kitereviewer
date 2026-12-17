FROM node:22.22-alpine
LABEL org.opencontainers.image.source="https://github.com/zhming0/kitereviewer"
RUN apk add --no-cache bash git ca-certificates ripgrep fd
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY shared ./shared
COPY runtime ./runtime
