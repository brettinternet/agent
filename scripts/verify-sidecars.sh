#!/usr/bin/env bash
# Build the compute, egress-proxy, and browser sidecars from docker-compose.example.yaml,
# start them on their real internal Docker networks, and run the real doctor, inner-sandbox,
# and egress-proxy (direct + redirect) probes from inside those networks with no injected fakes.
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
git_common_dir="$(git rev-parse --path-format=absolute --git-common-dir)"
primary_root="$(dirname "$git_common_dir")"
unharness_dir="${UNHARNESS_DIR:-$(dirname "$primary_root")/unharness}"

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is required to verify sidecars." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "ERROR: Docker daemon is not reachable." >&2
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

project_name="agent-sidecars-$$"
compose_file="$repo_root/docker-compose.example.yaml"
redirect_net="${project_name}_redirect_pub"
redirect_cid="${project_name}-redirector"
probe_cid="${project_name}-probe"
probe_work_vol="${project_name}_probe_work"
proxy_cid=""

export CLOUDFLARE_TUNNEL_TOKEN="unused-sidecar-ci"
export MEMBER_A_DEADMAN_PING_URL="https://hc-ping.example.com/unused"
export MEMBER_B_DEADMAN_PING_URL="https://hc-ping.example.com/unused"

cleanup() {
  local exit_code=$?
  set +e
  docker rm -f "$probe_cid" >/dev/null 2>&1 || true
  docker rm -f "$redirect_cid" >/dev/null 2>&1 || true
  if [ -n "$proxy_cid" ]; then
    docker network disconnect "$redirect_net" "$proxy_cid" >/dev/null 2>&1 || true
  fi
  docker network rm "$redirect_net" >/dev/null 2>&1 || true
  docker compose -p "$project_name" -f "$compose_file" down --remove-orphans -v >/dev/null 2>&1 || true
  docker volume rm "$probe_work_vol" >/dev/null 2>&1 || true
  exit "$exit_code"
}
trap cleanup EXIT

echo "Building compute-sandbox and browser-egress-proxy images..." >&2
docker compose -p "$project_name" -f "$compose_file" build compute-sandbox browser-egress-proxy

echo "Pulling pinned playwright-browser image..." >&2
docker compose -p "$project_name" -f "$compose_file" pull playwright-browser

echo "Starting compose sidecars..." >&2
docker compose -p "$project_name" -f "$compose_file" up -d \
  compute-sandbox browser-egress-proxy playwright-browser

proxy_cid="$(docker compose -p "$project_name" -f "$compose_file" ps -q browser-egress-proxy)"
if [ -z "$proxy_cid" ]; then
  echo "ERROR: browser-egress-proxy container failed to start." >&2
  exit 1
fi

# Create an isolated internal bridge using a non-blocked public-style /29 subnet solely to
# host a real HTTP 3xx redirector reachable by browser-egress-proxy without external internet.
docker network create --internal --subnet 198.51.200.0/29 "$redirect_net" >/dev/null
docker network connect --ip 198.51.200.3 "$redirect_net" "$proxy_cid"
docker run -d \
  --name "$redirect_cid" \
  --network "$redirect_net" \
  --ip 198.51.200.2 \
  -v "${repo_root}/scripts/verify-sidecars-redirector.ts:/app/redirector.ts:ro" \
  "oven/bun:${bun_version}-slim" \
  bun run /app/redirector.ts >/dev/null

# Ensure the cached Linux probe image exists (shared with scripts/ci-linux.sh).
probe_image="agent-ci-linux:bun-${bun_version}"
if ! docker image inspect "$probe_image" >/dev/null 2>&1; then
  echo "Building cached Linux probe image ${probe_image}..." >&2
  docker build -t "$probe_image" - <<EOF
FROM oven/bun:${bun_version}-slim
RUN DEBIAN_FRONTEND=noninteractive apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
      procps \
      python3 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /work/agent/node_modules /work/unharness/node_modules /home/bun/.bun/install/cache \
    && chown -R bun:bun /work /home/bun/.bun
USER bun
WORKDIR /work/agent
EOF
fi

# Prepare /work/agent and /work/unharness with Linux node_modules on the default network
# (which has registry access) before launching the probe container strictly on the --internal
# compose networks with zero internet access.
echo "Installing Linux probe dependencies..." >&2
docker volume create "$probe_work_vol" >/dev/null
docker run --rm --user root \
  -v "${repo_root}:/src/agent:ro" \
  -v "${unharness_dir}:/src/unharness:ro" \
  -v "${probe_work_vol}:/work" \
  -v "agent-ci-linux-bun-cache:/home/bun/.bun/install/cache" \
  "$probe_image" \
  bash -euo pipefail -c '
    mkdir -p /work/agent /work/unharness /home/bun/.bun/install/cache
    chown -R bun:bun /work /home/bun/.bun
    su -s /bin/bash bun -c '\''
      set -euo pipefail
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

      cp /src/unharness/package.json /src/unharness/bun.lock /work/unharness/
      for dir in /src/unharness/packages/*; do
        [ -d "$dir" ] || continue
        pkg_name="$(basename "$dir")"
        mkdir -p "/work/unharness/packages/$pkg_name"
        for item in "$dir"/*; do
          item_name="$(basename "$item")"
          [ "$item_name" = "node_modules" ] && continue
          cp -R "$item" "/work/unharness/packages/$pkg_name/"
        done
      done
      for pkg in /src/unharness/apps/*/package.json; do
        [ -f "$pkg" ] || continue
        rel="${pkg#/src/unharness/}"
        mkdir -p "/work/unharness/$(dirname "$rel")"
        cp "$pkg" "/work/unharness/$rel"
      done

      (cd /work/unharness && bun install --frozen-lockfile)
      (cd /work/agent && bun install --frozen-lockfile)
    '\''
  '

echo "Running real doctor, inner-sandbox, and egress-proxy probes from inside compose networks..." >&2
docker create \
  --name "$probe_cid" \
  --user bun \
  --network "${project_name}_sandbox" \
  -v "${probe_work_vol}:/work:ro" \
  -w /work/agent \
  "$probe_image" \
  bun run scripts/verify-sidecars-probe.ts >/dev/null

docker network connect "${project_name}_browser_internal" "$probe_cid"
docker start -a "$probe_cid"
