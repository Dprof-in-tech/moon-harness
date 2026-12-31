# Standalone harness service (Hono on Node).
FROM node:22-alpine AS deps
WORKDIR /app
ARG PNPM_VERSION=10.15.1
RUN corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate
COPY package.json pnpm-lock.yaml .npmrc* ./
RUN HUSKY=0 CI=1 pnpm install --frozen-lockfile

FROM deps AS builder
COPY . .
RUN pnpm run build && HUSKY=0 CI=1 pnpm prune --prod --ignore-scripts

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 harness
COPY --from=builder --chown=harness:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=harness:nodejs /app/dist ./dist
COPY --from=builder --chown=harness:nodejs /app/package.json ./package.json
# Read from the working directory at runtime.
COPY --from=builder --chown=harness:nodejs /app/skills ./skills
COPY --from=builder --chown=harness:nodejs /app/knowledge ./knowledge
COPY --from=builder --chown=harness:nodejs /app/store ./store
USER harness
EXPOSE 3000
CMD ["node", "dist/serve.js"]
