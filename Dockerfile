FROM node:20-alpine

# 长图包含中文；安装可在 Linux 中使用的 CJK 字体。
RUN apk add --no-cache font-noto-cjk

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

ENV PORT=3000
ENV PASSWORD=12345678
EXPOSE 3000

CMD ["node", "server.js"]
