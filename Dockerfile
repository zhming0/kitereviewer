FROM node:22.22-alpine
WORKDIR /app
COPY package.json ./
COPY shared ./shared
COPY runtime ./runtime
USER node
ENTRYPOINT ["node", "runtime/index.ts"]
