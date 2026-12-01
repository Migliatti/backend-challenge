FROM oven/bun:1.2-alpine
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY src ./src
EXPOSE 3000
# Apply pending migrations, then start the API.
CMD ["sh", "-c", "bun run migration:up && bun run start"]
