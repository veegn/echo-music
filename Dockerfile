FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
COPY packages/qq-music-api/package.json ./packages/qq-music-api/package.json

RUN npm ci

COPY . .

RUN npm run build

FROM node:20-alpine AS runtime

RUN apk add --no-cache ffmpeg

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
COPY packages/qq-music-api/package.json ./packages/qq-music-api/package.json
COPY --from=builder /app/packages/qq-music-api/dist ./packages/qq-music-api/dist

RUN npm ci --omit=dev

COPY --from=builder /app/dist-server ./dist-server
COPY --from=builder /app/dist ./dist

EXPOSE 3000

VOLUME ["/app/server/storage"]

CMD ["node", "dist-server/index.js"]
