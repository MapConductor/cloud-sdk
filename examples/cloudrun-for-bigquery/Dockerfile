# Build from the repository root:
#   docker build -f examples/cloudrun-for-bigquery/Dockerfile .
FROM node:26.14.0-trixie-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages packages
COPY examples/cloudrun-for-bigquery examples/cloudrun-for-bigquery
RUN npm ci && npm run build && npm prune --omit=dev

FROM gcr.io/distroless/nodejs26-debian13:nonroot
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules node_modules
COPY --from=build /src/packages packages
COPY --from=build /src/examples/cloudrun-for-bigquery examples/cloudrun-for-bigquery
ENV NODE_ENV=production
CMD ["examples/cloudrun-for-bigquery/server.ts"]
