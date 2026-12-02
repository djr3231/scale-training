# syntax=docker/dockerfile:1.7
# One Dockerfile for all services:  docker build --build-arg SERVICE=orders -t scale/orders .
# Multi-stage: the final image has only compiled JS + production dependencies (no TS, no tests).
ARG NODE_IMAGE=node:22.20-alpine

# ---- 1. install ALL dependencies (cached while package*.json files don't change) ----
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/common/package.json packages/common/
COPY services/gateway/package.json services/gateway/
COPY services/catalog/package.json services/catalog/
COPY services/orders/package.json services/orders/
COPY services/payments/package.json services/payments/
COPY services/notifications/package.json services/notifications/
# Optional extra CA (corporate TLS-inspecting proxy): pass it as a build secret named "ca".
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --no-audit --no-fund

# ---- 2. compile TypeScript (shared by every service image -> built once) ----
FROM deps AS build
COPY tsconfig.base.json tsconfig.build.json ./
COPY packages packages
COPY services services
RUN npx tsc -b tsconfig.build.json

# ---- 3. production dependencies only ----
FROM deps AS prod-deps
RUN npm prune --omit=dev --no-audit --no-fund

# ---- 4. runtime image ----
FROM ${NODE_IMAGE} AS runtime
ARG SERVICE
ENV NODE_ENV=production \
    SERVICE=${SERVICE} \
    PORT=3000
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/common/package.json packages/common/
COPY --from=build /app/packages/common/dist packages/common/dist
COPY --from=build /app/packages/common/migrations packages/common/migrations
COPY --from=build /app/services/${SERVICE}/package.json services/${SERVICE}/
COPY --from=build /app/services/${SERVICE}/dist services/${SERVICE}/dist
COPY --from=build /app/services/${SERVICE}/migrations* services/${SERVICE}/migrations/
WORKDIR /app/services/${SERVICE}
USER node
EXPOSE 3000
# -r loads OpenTelemetry before the app so http/pg/redis/kafka get instrumented.
CMD ["node", "--enable-source-maps", "-r", "@scale/common/dist/tracing.js", "dist/main.js"]
