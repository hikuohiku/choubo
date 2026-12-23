FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run check && npm run build

FROM node:24-slim
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 TZ=Asia/Tokyo
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY --from=build /app/dist ./dist
RUN mkdir /data && chown node:node /data
USER 1000:1000
VOLUME /data
EXPOSE 8080
CMD ["node", "server/main.ts"]
