# REST API image. Build context is ./api (see compose.yaml).
FROM node:22.14.0-alpine

WORKDIR /app
COPY package*.json ./
# Installs whatever database drivers the adapters have added to package.json.
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "src/main.mjs"]
