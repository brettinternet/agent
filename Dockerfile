# syntax=docker/dockerfile:1.7
# Hardened multi-stage Linux container for `agent` (Bun + Pi Durable + Unharness USP v0).
#
# Build with the sibling `@unharness/protocol` package via BuildKit named context:
#   docker build \
#     --build-context unharness-protocol=../unharness/packages/protocol \
#     -t personal-agent:local .

FROM scratch AS unharness-protocol

FROM oven/bun:1.4.5-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5-slim AS runtime
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json agent.yaml SOUL.md ./
COPY src ./src
COPY scripts ./scripts

# Mount `@unharness/protocol` at `/unharness/packages/protocol` so `tsconfig.json`
# path aliases (`../unharness/packages/protocol/src/...`) resolve cleanly without
# modifying `package.json` or `bun.lock`.
COPY --from=unharness-protocol . /unharness/packages/protocol
RUN if [ ! -f /unharness/packages/protocol/src/index.ts ]; then \
      echo "ERROR: missing @unharness/protocol build context." >&2; \
      echo "Pass: --build-context unharness-protocol=../unharness/packages/protocol" >&2; \
      exit 1; \
    fi \
    && rm -rf /unharness/packages/protocol/node_modules \
    && ln -s /app/node_modules /unharness/packages/protocol/node_modules \
    && mkdir -p /app/.state \
    && chown bun:bun /app/.state \
    && chmod 0700 /app/.state

ENV NODE_ENV=production \
    AGENT_STATE_DIR=/app/.state

USER bun
EXPOSE 4174
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "scripts/healthcheck.ts"]

CMD ["bun", "src/main.ts"]
