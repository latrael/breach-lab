FROM node:22-alpine

WORKDIR /app

COPY src ./src
COPY server ./server
COPY exploits ./exploits
COPY patches ./patches

ENV NODE_ENV=production
ENV PORT=8080
ENV DATA_DIR=/data

VOLUME /data
EXPOSE 8080

CMD ["node", "server/chain-daemon.mjs"]
