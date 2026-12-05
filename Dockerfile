FROM node:22-slim
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
# Board, pay and integrator pages; the API serves apps/web/dist at /.
RUN pnpm --filter @ix/web build
ENV PORT=8080
EXPOSE 8080
CMD ["pnpm", "--filter", "@ix/api", "start"]
