FROM node:22.22-alpine
LABEL org.opencontainers.image.source="https://github.com/zhming0/kitereviewer"
WORKDIR /app
COPY package.json ./
COPY shared ./shared
COPY runtime ./runtime
USER node
ENTRYPOINT ["node", "runtime/index.ts"]
