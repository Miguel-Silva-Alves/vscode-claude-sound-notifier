# Build from the repository root:  docker build -f relay/Dockerfile -t claude-remote-relay .
FROM node:22-alpine
WORKDIR /srv
COPY relay/package.json relay/package.json
RUN cd relay && npm install --omit=dev --no-audit --no-fund
COPY relay/src relay/src
COPY protocol protocol
COPY app app
ENV PORT=8787 NODE_ENV=production DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8787
USER node
CMD ["node", "relay/src/server.js"]
