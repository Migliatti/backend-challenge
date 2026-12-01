FROM oven/bun:1.2-alpine
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY src ./src
EXPOSE 3000
# Migrations run in the one-shot `migrate` service (docker-compose.yml), not on boot.
CMD ["bun", "run", "start"]
