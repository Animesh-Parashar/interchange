FROM node:22-slim
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
ENV PORT=8080
EXPOSE 8080
CMD ["pnpm", "--filter", "@ix/api", "start"]
