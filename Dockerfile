FROM node:22-alpine
WORKDIR /app
ENV NODE_OPTIONS="--disable-warning=ExperimentalWarning"
COPY package.json ./
COPY server ./server
COPY client ./client
VOLUME ["/app/data"]
EXPOSE 8787
CMD ["node", "server/index.mjs"]
