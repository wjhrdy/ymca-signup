FROM node:22-alpine

RUN apk add --no-cache \
    ca-certificates \
    python3 \
    make \
    g++

ENV PUPPETEER_SKIP_DOWNLOAD=true

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY client/package*.json ./client/
WORKDIR /app/client
RUN npm ci
WORKDIR /app

COPY . .

WORKDIR /app/client
RUN npm run build

WORKDIR /app

RUN mkdir -p /app/data

EXPOSE 3001

CMD ["node", "server/index.js"]
