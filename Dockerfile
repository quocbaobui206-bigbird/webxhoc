FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
COPY data/seed.json ./data/seed.json
ENV NODE_ENV=production DB_FILE=/data/xhamhoc.db
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
