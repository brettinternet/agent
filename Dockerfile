# syntax=docker/dockerfile:1.7
# Hardened multi-stage Linux container for `agent` (Bun + Pi Durable + Unharness usp/1).
#
# Build with the sibling `@unharness/protocol` and `@unharness/live-voice`
# packages (and optional built PWA bundle `apps/web/dist`) via BuildKit named contexts:
#   docker buildx build \
#     --build-context unharness-protocol=../unharness/packages/protocol \
#     --build-context unharness-live-voice=../unharness/packages/live-voice \
#     --build-context unharness-web=../unharness/apps/web/dist \
#     -t personal-agent:local .

FROM scratch AS unharness-protocol
FROM scratch AS unharness-live-voice
FROM scratch AS unharness-web

FROM oven/bun:1.4.5-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5-slim AS runtime
WORKDIR /app

# Install minimal OpenSSH client (no server) for outbound post-quantum SSH
# (Mac Host MCP Bridge and Watch pulls) and pre-create owner-only ~/.ssh for
# read-only volume mounts under read_only rootfs + cap_drop ALL. DejaVu Sans is
# the only font in the image; without it rasterized `send_visual` PNGs lose all
# their text.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /home/bun/.ssh \
    && chown bun:bun /home/bun/.ssh \
    && chmod 0700 /home/bun/.ssh

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json agent.yaml SOUL.md ./
COPY src ./src
COPY scripts ./scripts
COPY skills ./skills

# Mount `@unharness/protocol` and `@unharness/live-voice` under `/unharness/packages/`
# so `tsconfig.json` path aliases (`../unharness/packages/...`) resolve cleanly
# without modifying `package.json` or `bun.lock`.
COPY --from=unharness-protocol . /unharness/packages/protocol
COPY --from=unharness-live-voice . /unharness/packages/live-voice
RUN if [ ! -f /unharness/packages/protocol/src/index.ts ]; then \
      echo "ERROR: missing @unharness/protocol build context." >&2; \
      echo "Pass: --build-context unharness-protocol=../unharness/packages/protocol" >&2; \
      exit 1; \
    fi \
    && if [ ! -f /unharness/packages/live-voice/src/index.ts ]; then \
      echo "ERROR: missing @unharness/live-voice build context." >&2; \
      echo "Pass: --build-context unharness-live-voice=../unharness/packages/live-voice" >&2; \
      exit 1; \
    fi \
    && mkdir -p /app/node_modules/@unharness \
    && ln -s /unharness/packages/protocol /app/node_modules/@unharness/protocol \
    && ln -s /unharness/packages/live-voice /app/node_modules/@unharness/live-voice \
    && rm -rf /unharness/packages/protocol/node_modules /unharness/packages/live-voice/node_modules \
    && ln -s /app/node_modules /unharness/packages/protocol/node_modules \
    && ln -s /app/node_modules /unharness/packages/live-voice/node_modules \
    && bun -e 'await import("./src/channels/unharness.ts"); await import("@unharness/live-voice"); await import("@unharness/protocol/server");' \
    && mkdir -p /app/.state \
    && chown bun:bun /app/.state \
    && chmod 0700 /app/.state

# Optional self-contained Unharness PWA bundle (baked in by CI or passed via
# `--build-context unharness-web=../unharness/apps/web/dist`). Empty when omitted.
COPY --from=unharness-web . /srv/unharness-web

# Bake build revision for `agent version` and install unified `agent` CLI on PATH.
ARG AGENT_GIT_SHA=dev
RUN printf 'agent %s\n' "${AGENT_GIT_SHA}" > /app/.version
COPY --chmod=0755 scripts/agent /usr/local/bin/agent

ENV NODE_ENV=production \
    AGENT_STATE_DIR=/app/.state \
    UNHARNESS_WEB_DIST_DIR=/srv/unharness-web

USER bun
EXPOSE 4174
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["agent", "healthcheck"]

CMD ["agent", "serve"]
