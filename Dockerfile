FROM node:20-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y python3 make g++ curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev

RUN for i in 1 2 3 4 5; do \
      curl -fSL --connect-timeout 15 -C - -o /tmp/litestream.tar.gz https://github.com/benbjohnson/litestream/releases/download/v0.3.13/litestream-v0.3.13-linux-amd64.tar.gz && break || sleep 2; \
    done \
  && tar -C /usr/local/bin -xzf /tmp/litestream.tar.gz \
  && rm -f /tmp/litestream.tar.gz

FROM node:20-slim
WORKDIR /app
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=build /app/node_modules ./node_modules
COPY package*.json ./
COPY litestream.yml /etc/litestream.yml
COPY data/radar_catchment_grid_map.json ./data/radar_catchment_grid_map.json
COPY data/tidal_constants.json ./data/tidal_constants.json
COPY scripts/ ./scripts/
COPY server.js ./
COPY src/ ./src/

RUN chmod +x ./scripts/docker-entrypoint.sh
RUN mkdir -p /data && chown -R node:node /app /data
USER node

ENV NODE_ENV=production
ENV PORT=8080
ENV DB_PATH=/data/telemetry.db
EXPOSE 8080

ENTRYPOINT ["./scripts/docker-entrypoint.sh"]
CMD ["node", "server.js"]
