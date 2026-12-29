# SPDX-License-Identifier: Apache-2.0
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json README.md CHANGELOG.md ./
COPY scripts ./scripts
COPY docs ./docs
COPY src ./src
RUN npm run typecheck && npm run build

FROM node:24-slim
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
WORKDIR /app
# dist/server.mjs is one bundled file, so node_modules isn't needed here.
COPY --from=build /app/dist ./
COPY scripts/backup.mjs ./
# The data directory on the host must be owned by this user (uid 1000).
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "--enable-source-maps", "server.mjs"]
