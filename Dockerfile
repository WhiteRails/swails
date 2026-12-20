FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.mjs hive.mjs hive-github.mjs hive.sql schema.sql OBJECTIVE.md ./
COPY plugin ./plugin
COPY codex-plugin ./codex-plugin
COPY .agents/plugins/marketplace.json ./.agents/plugins/marketplace.json
USER node
CMD ["npm","start"]
