# syntax=docker/dockerfile:1
# One image for the API and the worker; compose.prod.yaml picks the process.
# No build step: packages export TypeScript source and Node runs it through tsx.

FROM node:24-alpine AS build
RUN corepack enable
WORKDIR /app
# .nvmrc is the one source of the Node version: stop when the two FROM lines drift from it.
COPY .nvmrc ./
RUN test "$(node -p 'process.versions.node.split(".")[0]')" = "$(cat .nvmrc)"
# Downloads depend on the lockfile only, so a source change reuses this layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --prod
COPY . .
RUN pnpm install --prod --frozen-lockfile --offline

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app ./
USER node
EXPOSE 3000
CMD ["node", "--import", "tsx", "apps/api/src/main.ts"]
