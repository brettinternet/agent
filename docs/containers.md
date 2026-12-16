# Linux Container & Household Deployment

`agent` runs as a minimal non-root Linux container (`oven/bun:1.4.5-slim`,
~40–60 MB RSS) with `macos.*` integrations automatically disabled on non-Darwin
hosts, strict `0700` `.state/` volume ownership, an unauthenticated `/healthz`
liveness probe, and graceful `SIGTERM` turn draining.

## Building the image

`@unharness/protocol` is resolved from the sibling `../unharness` checkout via
`tsconfig.json` path aliases rather than a published registry package. Pass it
as a BuildKit named build context so `bun install --frozen-lockfile` and local
development stay untouched:

```sh
docker buildx build \
  --build-context unharness-protocol=../unharness/packages/protocol \
  --build-context unharness-web=../unharness/apps/web/dist \
  -t personal-agent:local .
```

The optional `unharness-web` context bakes the built Unharness PWA bundle into
`/srv/unharness-web` so the image is self-contained (default
`UNHARNESS_WEB_DIST_DIR=/srv/unharness-web`). Omit
`--build-context unharness-web=...` or mount a volume over `/srv/unharness-web`
if you prefer to supply static assets externally.

Automated multi-arch (`linux/amd64`, `linux/arm64`) images are built and pushed
to GitHub Container Registry (`ghcr.io/<owner>/agent`) by
`.github/workflows/container.yaml` on pushes to `main` and `v*` tags.

Or build directly through Docker Compose (requires Docker Compose v2 with the
`buildx` plugin):

```sh
UNHARNESS_PROTOCOL_DIR=../unharness/packages/protocol \
  docker compose -f docker-compose.example.yaml build
```

Hardening baked into `Dockerfile`:

- **Pinned base image:** `oven/bun:1.4.5-slim` (matches `package.json`).
- **Non-root user:** runs as `bun` (UID 1000) with root-owned read-only app
  files under `/app` and an owner-only `0700` `/app/.state` directory.
- **Unified `agent` CLI:** `/usr/local/bin/agent` is installed on `PATH`
  (`agent serve`, `agent pair`, `agent doctor`, `agent healthcheck`,
  `agent help`), using `exec bun` so the daemon stays PID 1 with zero wrapper
  overhead.
- **Healthcheck:** `agent healthcheck` probes `GET /healthz` when an HTTP
  channel is enabled (Unharness, Watch ingest, or Inbox), or checks the
  `.state/owner.sqlite` daemon lock in headless/Telegram-only mode.
- **Clean `SIGTERM` shutdown:** `STOPSIGNAL SIGTERM` with exec-form `CMD` drains
  in-flight Pi Durable turns up to `AGENT_SHUTDOWN_DRAIN_MS` (default `25000`
  ms), stops ingress, checkpoints SQLite, and releases `owner.sqlite`. Set
  `stop_grace_period: 30s` in Compose so Docker waits for the full drain window.

## Household isolation (1 container per member)

Give each household member their own container, `.state/` volume, persona,
provider key, HTTPS origin, and scoped MCP server list so transcripts, memory,
credentials, and external tool access never cross members:

```text
deploy/
  member-a/
    agent.local.yaml   # Member A model, policy, and scoped MCP servers
    SOUL.local.md      # Member A persona
  member-b/
    agent.local.yaml   # Member B model, policy, and scoped MCP servers
    SOUL.local.md      # Member B persona
```

Example scoped `deploy/member-a/agent.local.yaml`:

```yaml
model:
  provider: anthropic
  thinking: medium

channels:
  tell:
    enabled: false
  unharness:
    enabled: true
    backend_id: member-a-agent
    display_name: Member A Assistant

mcp:
  servers:
    home_calendar:
      enabled: true
      url: https://calendar-mcp.acme.example.com/mcp
      auth:
        type: oauth
      allow_tools:
        - list_events
        - create_event
      approve_tools:
        - create_event
```

Notes:

- On Linux, `macos.calendar`, `macos.reminders`, `macos.contacts`,
  `macos.notes`, `macos.mail`, `macos.imessage_read`, and `macos.imessage_send`
  are automatically forced to `false` at config load and tool registration time
  (`osascript`, Swift, and EventKit are never invoked).
- Docker named volumes (`agent_member_a_state:/app/.state`) inherit `bun:bun`
  and `0700` from the image. If you bind-mount a host directory instead, ensure
  it is owned by UID `1000` and `chmod 0700` — `openStore` fails closed
  otherwise.

## Option 1: Traefik + Cloudflare Tunnel

[docker-compose.example.yaml](../docker-compose.example.yaml) demonstrates two
isolated household members (`agent-member-a` and `agent-member-b`) behind
Traefik v3 and `cloudflared`:

1. Build the Unharness web PWA bundle (`apps/web/dist`) and point
   `UNHARNESS_WEB_DIST_DIR` at it so each container serves the PWA same-origin
   at `/` alongside `/usp/v1/*`.
2. Route `agent-a.example.com` and `agent-b.example.com` in your Cloudflare
   Tunnel to `http://traefik:80`.
3. Keep the two critical Traefik labels on every member service:
   - `responseforwarding.flushinterval: "100ms"` so SSE text/thinking deltas
     stream without proxy buffering.
   - A dedicated higher-priority router (`priority: "100"`) for
     `Path(\`/usp/v1/pair\`)` with rate limiting (`average: 5`, `burst:
     10`, `period: 1m`), protecting the only unauthenticated API endpoint.
4. Start the stack:

```sh
PUBLIC_DOMAIN=example.com \
CLOUDFLARE_TUNNEL_TOKEN=... \
MEMBER_A_ANTHROPIC_API_KEY=... \
MEMBER_B_ANTHROPIC_API_KEY=... \
UNHARNESS_WEB_DIST_DIR=../unharness/apps/web/dist \
  docker compose -f docker-compose.example.yaml up -d
```

## Option 2: Tailscale Serve HTTPS

For tailnet-only access without Cloudflare or Traefik, bind each container's
Unharness port to host loopback (`127.0.0.1`) and terminate HTTPS with
`tailscale serve`:

```yaml
# docker-compose.tailscale.yaml (excerpt for one member)
services:
  agent-member-a:
    image: personal-agent:local
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp:size=64m,noexec,nosuid
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    stop_grace_period: 30s
    ports:
      - "127.0.0.1:4174:4174"
    environment:
      AGENT_STATE_DIR: /app/.state
      ANTHROPIC_API_KEY: "${MEMBER_A_ANTHROPIC_API_KEY}"
      UNHARNESS_ENABLED: "true"
      UNHARNESS_BIND: "0.0.0.0"
      UNHARNESS_PORT: "4174"
      UNHARNESS_PUBLIC_URL: "https://agent-a.example.ts.net"
      UNHARNESS_WEB_DIST_DIR: "/srv/unharness-web"
    volumes:
      - agent_member_a_state:/app/.state
      - ./deploy/member-a/agent.local.yaml:/app/agent.local.yaml:ro
      - ./deploy/member-a/SOUL.local.md:/app/SOUL.local.md:ro
      - ../unharness/apps/web/dist:/srv/unharness-web:ro
```

Expose the loopback port over Tailscale Serve HTTPS:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:4174
```

For multiple household members on Tailscale, give each member either a dedicated
Tailscale sidecar/node hostname (`agent-a.example.ts.net`,
`agent-b.example.ts.net`) or distinct HTTPS ports with matching
`UNHARNESS_PUBLIC_URL` values so session cookies and Origins stay strictly
isolated.

## Mac Host MCP Bridge (Aqua LaunchAgent + PQ SSH forced command)

When running `agent` inside a Linux container while keeping macOS-native
integrations (Apple Calendar/Reminders/Notes/Mail/Messages, Herdr supervision,
local Watch inspection, Tell notifications, or read-only `git_inspect` over
local repositories) on a Mac, run `scripts/host-mcp-bridge.ts` inside the Mac's
signed Aqua LaunchAgent (`~/Applications/<macos.app_name>.app`, bundle ID
`com.local.agent`) listening on an owner-only (`0600`) Unix domain socket:

```sh
# Install (or switch) the signed .app LaunchAgent into Unix-socket bridge mode.
# Preserves existing macOS TCC grants (Calendar, Reminders, Contacts, Notes,
# Mail, Full Disk Access for chat.db) without granting sshd any TCC permissions.
task service:bridge:install -- --groups macos,herdr,watch,tell,repos

# Gracefully restart the bridge LaunchAgent (SIGTERM unlinks the socket cleanly)
task service:restart
```

By default, bridge mode listens on `<repo>/.state/host-mcp-bridge.sock` (`0600`
inside canonical `0700` `.state/`) and stores Watch/Herdr state in
`<repo>/.state/host-mcp-bridge.sqlite`.

To forward local and remote `HerdrWatcher` agent state transitions directly to
the containerized agent's authenticated Agent Inbox (`POST /v1/events`), set
these variables in gitignored `.env.local` before running
`task service:bridge:install` (Varlock resolves `HOST_MCP_BRIDGE_INBOX_TOKEN`
fail-closed without exposing it in the plist or process arguments):

```dotenv
HOST_MCP_BRIDGE_INBOX_URL=https://agent.example.ts.net
HOST_MCP_BRIDGE_INBOX_TOKEN=<client-token-at-least-16-chars>
```

On the Mac, restrict the container's SSH key in `~/.ssh/authorized_keys` to a
forced command that only proxies newline-delimited JSON-RPC 2.0 stdio to the
owner-only socket (`sshd` never touches AppleScript, EventKit, or `chat.db`):

```text
restrict,command="/Users/example/.local/share/mise/shims/bun /Users/example/dev/agent/scripts/host-mcp-bridge.ts --connect-socket /Users/example/dev/agent/.state/host-mcp-bridge.sock" ssh-ed25519 AAAA... container-agent@example
```

The bridge is fail-closed across every mode (stdio, `--listen-socket`, and
`--connect-socket`):

- **Explicit allowlist:** exposes zero tools unless `--groups` (or
  `HOST_MCP_BRIDGE_GROUPS`) lists one or more of `macos`, `herdr`, `watch`,
  `tell`, `repos`, with optional `--allow-tools` narrowing and `policy.deny`
  filtering. Generic shell execution and arbitrary filesystem tools are never
  exposed.
- **Local containment preserved:** `herdr.allowed_roots`,
  `herdr.restricted_read_roots`, `herdr.ignore_focused`,
  `trust_profile: restricted`, `repos.allowed_roots` + sensitive-path blocking,
  `O_NOFOLLOW` notes vault confinement, and argv-only subprocess execution all
  remain enforced inside the bridge process on the Mac.
- **Socket hardening:** `--listen-socket` and `--connect-socket` both verify a
  canonical, non-symlinked, owner-only (`0700`) parent directory and owner-only
  (`0600`) socket owned by the current UID, and `--listen-socket` unlinks its
  socket cleanly on `SIGTERM`/`SIGINT`.

Configure the containerized Linux agent to connect outward over SSH using
post-quantum `mlkem768x25519-sha256` key exchange (the forced command in
`authorized_keys` handles `--connect-socket` automatically):

```yaml
mcp:
  servers:
    mac_host:
      enabled: true
      host: mac-host
      trust_profile: standard
      lazy: true
      command:
        - ssh
        - -o
        - BatchMode=yes
        - -o
        - KexAlgorithms=mlkem768x25519-sha256
        - -i
        - /app/.state/ssh/id_ed25519
        - mac-host.example.ts.net
      allow_tools:
        - host_time
        - calendar_events
        - herdr_snapshot
        - watch_inbox
        - tell_notify
        - git_inspect
      approve_tools:
        - tell_notify
```

For one-shot local testing without the LaunchAgent daemon, direct stdio mode
remains available:

```sh
bun scripts/host-mcp-bridge.ts --groups macos,herdr,watch,tell,repos --root /Users/example/dev/agent
```

## Day-2 operations

```sh
# Mint a single-use 90s Unharness pairing link for Member A
docker compose -f docker-compose.example.yaml exec agent-member-a \
  bun scripts/pair.ts

# Run offline configuration and permission checks inside the container
docker compose -f docker-compose.example.yaml exec agent-member-a \
  bun src/doctor.ts --offline

# Gracefully drain in-flight turns and restart
docker compose -f docker-compose.example.yaml restart agent-member-a
```
