FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src

# root 以外で実行する
USER node
EXPOSE 8080

# npm を挟まず、停止の合図を node が直接受け取る
CMD ["node", "src/index.cjs"]
