#!/usr/bin/env bash
# Reproduce the Linux CI runner's test and typecheck environment locally in Docker.
# Runs as unprivileged user `bun` on Debian slim (/bin/sh -> dash), matching the
# Ubuntu GitHub Actions runner's POSIX shell, rlimit, and Linux-native dependency
# behavior without modifying the host checkout or macOS node_modules.
#
# Usage:
#   scripts/ci-linux.sh                       # bun install + typecheck + full bun test
#   scripts/ci-linux.sh src/sandbox/sandbox.test.ts  # bun install + targeted bun test args
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
git_common_dir="$(git rev-parse --path-format=absolute --git-common-dir)"
primary_root="$(dirname "$git_common_dir")"
unharness_dir="${UNHARNESS_DIR:-$(dirname "$primary_root")/unharness}"

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required to run Linux CI locally." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "ERROR: Docker daemon is not reachable. Start Docker (e.g. colima/Docker Desktop) and retry." >&2
  exit 1
fi

if [ ! -d "$unharness_dir/packages/protocol" ]; then
  echo "ERROR: sibling unharness checkout not found at $unharness_dir (override with UNHARNESS_DIR)." >&2
  exit 1
fi

bun_version="$(awk -F'"' '/^bun[[:space:]]*=/ { print $2; exit }' "$repo_root/mise.toml")"
if [ -z "$bun_version" ]; then
  echo "ERROR: could not determine pinned bun version from $repo_root/mise.toml" >&2
  exit 1
fi

image_tag="agent-ci-linux:bun-${bun_version}"

if ! docker image inspect "$image_tag" >/dev/null 2>&1; then
  echo "Building cached Linux CI image ${image_tag}..." >&2
  docker build -t "$image_tag" - <<EOF
FROM oven/bun:${bun_version}-slim
RUN DEBIAN_FRONTEND=noninteractive apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
      procps \
      python3 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /work/agent/node_modules /work/unharness /home/bun/.bun/install/cache \
    && chown -R bun:bun /work /home/bun/.bun
USER bun
WORKDIR /work/agent
EOF
fi

# Run inside the Linux container:
# 1. Copy the repo (excluding host node_modules, .git, .state, .worktrees) into /work/agent
#    so Linux-native packages and temporary files never touch the host checkout.
# 2. Install Linux dependencies via bun install --frozen-lockfile (cached in named volumes).
# 3. Run typecheck + full bun test (or targeted bun test args when provided).
docker run --rm \
  --user bun \
  -v "${repo_root}:/src/agent:ro" \
  -v "${unharness_dir}:/work/unharness:ro" \
  -v "agent-ci-linux-node-modules:/work/agent/node_modules" \
  -v "agent-ci-linux-bun-cache:/home/bun/.bun/install/cache" \
  -w /work/agent \
  "$image_tag" \
  bash -euo pipefail -c '
    shopt -s dotglob nullglob
    for entry in /src/agent/*; do
      name="$(basename "$entry")"
      case "$name" in
        .|..|node_modules|.git|.state|.worktrees|.env.local|agent.local.yaml|SOUL.local.md)
          continue
          ;;
      esac
      cp -R "$entry" /work/agent/
    done
    bun install --frozen-lockfile
    if [ "$#" -gt 0 ]; then
      bun test "$@"
    else
      bun run typecheck
      bun test
    fi
  ' -- "$@"
