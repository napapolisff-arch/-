FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY schema.sql README.md REVERSE_ENGINEERING_SOURCE.md contract-manifest.json ./
ENV NODE_ENV=production
ENV DATABASE_FILE=/app/data/stumble.db
EXPOSE 8080
VOLUME ["/app/data"]
CMD ["node", "src/server.js"]
