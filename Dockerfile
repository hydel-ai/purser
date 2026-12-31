# Zero-config Purser (SQLite + dashboard + proxies).
#   docker build -t purser .
#   docker run --rm -p 8790:8790 purser
FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
# Production deps only (`pg` for optional DATABASE_URL). Next/React stay out of the image.
RUN npm ci --omit=dev && npm cache clean --force

COPY bin ./bin
COPY hosted ./hosted
COPY reference ./reference
COPY examples ./examples

ENV NODE_ENV=production
ENV PURSER_HOST=0.0.0.0
ENV PURSER_PORT=8790
ENV PURSER_NO_OPEN=1
EXPOSE 8790

CMD ["node", "bin/purser.mjs", "--host", "0.0.0.0", "--port", "8790", "--no-open"]
