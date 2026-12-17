FROM node:22.22-alpine
LABEL org.opencontainers.image.source="https://github.com/zhming0/kitereviewer"
RUN apk add --no-cache bash git ca-certificates
WORKDIR /app
COPY package.json ./
COPY shared ./shared
COPY runtime ./runtime
