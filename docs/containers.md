# Linux Container & Household Deployment

`agent` runs as a minimal non-root Linux container (`oven/bun:1.4.5-slim`,
~40–60 MB RSS) with `macos.*` integrations automatically disabled on non-Darwin
hosts, strict `0700` `.state/` volume ownership, an unauthenticated `/healthz`
liveness probe, and graceful `SIGTERM` turn draining.

## Building the image

`@unharness/protocol` and `@unharness/live-voice` are resolved from the sibling
`../unharness` checkout via `tsconfig.json` path aliases rather than published
registry packages. Pass both as BuildKit named build contexts so
`bun install --frozen-lockfile` and local development stay untouched:

```sh
docker buildx build \
  --build-context unharness-protocol=../unharness/packages/protocol \
  --build-context unharness-live-voice=../unharness/packages/live-voice \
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
  files under `/app`, an owner-only `0700` `/app/.state` directory, and a
  pre-created `0700` `/home/bun/.ssh` mountpoint.
- **Minimal OpenSSH client (no server):** installs `openssh-client` with
  `--no-install-recommends` for outward post-quantum SSH
  (`mlkem768x25519-sha256`) while remaining compatible with `read_only: true`,
  `cap_drop: ALL`, and `no-new-privileges: true` using read-only mounted SSH
  keys, `config`, and `known_hosts`.
- **Unified `agent` CLI:** `/usr/local/bin/agent` is installed on `PATH`
  (`agent serve`, `agent login`, `agent pair`, `agent devices`, `agent doctor`,
  `agent traces`, `agent healthcheck`, `agent watch-pull`,
  `agent migrate-state`, `agent backup`, `agent reset-history`, `agent version`,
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

Give each household member their own container, `.state/` volume, Docker
networks, persona, provider key, HTTPS origin, and scoped MCP server list so
transcripts, memory, credentials, sidecars, and external tool access never cross
members:

```text
deploy/
  member-template/     # Tracked public-safe non-developer starter template
    agent.example.yaml
    SOUL.example.md
  member-a/            # Gitignored (*.local.yaml, *.local.md)
    agent.local.yaml   # Member A model, policy, and scoped MCP servers
    SOUL.local.md      # Member A persona
  member-b/            # Gitignored (*.local.yaml, *.local.md)
    agent.local.yaml   # Member B model, policy, and scoped MCP servers
    SOUL.local.md      # Member B persona
```

Network & sidecar isolation in
[docker-compose.example.yaml](../docker-compose.example.yaml):

- `agent-member-a` and `agent-member-b` share **zero** Docker networks: Traefik
  joins `edge`, `edge_member_a`, and `edge_member_b`, while each member attaches
  only to its own `edge_member_*` and `notify_member_*` (`internal: true`)
  bridges. Neither container can reach the other's port `4174` or `8766`.
- `compute-sandbox` (`sandbox`) and `playwright-browser` (`browser_internal`)
  attach only to `agent-member-a`. If Member B later needs compute or browser
  sidecars, add dedicated Member B sidecars on member-B-only internal networks
  rather than sharing sidecar processes.
- `--profile deadman` runs independent `deadman-member-a` and `deadman-member-b`
  healthcheck monitors on each member's own `edge_member_*` network.

### Onboarding a second household member (checklist)

1. **Scaffold private config from the non-developer template** (automatically
   gitignored by `*.local.yaml` / `*.local.md`):

```sh
mkdir -p deploy/member-b
cp deploy/member-template/agent.example.yaml deploy/member-b/agent.local.yaml
cp deploy/member-template/SOUL.example.md deploy/member-b/SOUL.local.md
```

Customize `channels.unharness.backend_id` / `display_name`, model provider,
budgets, and any shared household integrations (Home Assistant with scoped
entities/services, Mealie with Member B's own API token, or a shared Calendar
MCP server). Keep workstation/dev extensions (`herdr`, `repos`, `github`,
`homelab`, `macos`, `system`) disabled.

2. **Provision isolated secrets and HTTPS origin:**
   - Set distinct `MEMBER_B_ANTHROPIC_API_KEY` (or
     `MEMBER_B_OPENROUTER_API_KEY`), optional `MEMBER_B_INBOX_TOKENS`, and
     optional `MEMBER_B_DEADMAN_PING_URL`.
   - Route `agent-b.example.com` in Cloudflare Tunnel to `http://traefik:80` (or
     a dedicated Tailscale Serve origin).

3. **Start Member B and verify config & permissions:**

```sh
docker compose -f docker-compose.example.yaml up -d agent-member-b
docker compose -f docker-compose.example.yaml exec agent-member-b \
  agent doctor --offline
```

4. **Verify cross-member network isolation:**

```sh
# Confirm zero shared Docker networks between agent-member-a and agent-member-b
docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' \
  $(docker compose -f docker-compose.example.yaml ps -q agent-member-a)
docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' \
  $(docker compose -f docker-compose.example.yaml ps -q agent-member-b)
```

5. **Pair Member B's phone/browser and install the Home Screen PWA:**

```sh
docker compose -f docker-compose.example.yaml exec agent-member-b \
  agent pair --name "Member B iPhone"
```

Open the single-use `https://agent-b.example.com/#pair=...` link, add to Home
Screen, and enable Web Push notifications in Settings.

6. **Schedule independent backups, restore drill, and dead-man monitoring:**

```sh
# Per-member backup snapshot (never mix Member A and Member B backup directories)
docker compose -f docker-compose.example.yaml exec -T agent-member-b \
  agent backup --output-dir /backups/member-b

# Verify restore integrity without mutating live state
docker compose -f docker-compose.example.yaml exec -T agent-member-b \
  agent backup --restore --dry-run --output-dir /backups/member-b

# Optional independent dead-man monitor for both members
docker compose -f docker-compose.example.yaml --profile deadman up -d
```

Example scoped `deploy/member-a/agent.local.yaml`:

```yaml
schema_version: 2

models:
  primary:
    provider: anthropic
    thinking: medium

channels:
  tell:
    enabled: false
  unharness:
    enabled: true
    backend_id: member-a-agent
    display_name: Member A Assistant

extensions:
  home_calendar:
    type: mcp_remote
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
- `extensions.notes.vault_dir` remains active on Linux so a read-only Markdown
  notes vault can be bind-mounted directly into the container.
- Docker named volumes (`agent_member_a_state:/app/.state`) inherit `bun:bun`
  and `0700` from the image. If you bind-mount a host directory instead, ensure
  it is owned by UID `1000` and `chmod 0700` — `openStore` fails closed
  otherwise.

### Optional shared Household Assistant (secondary backend + `attention_webhook` relay)

If you want a shared assistant for joint household tasks (family calendar,
grocery/family reminders, Mealie meal plans, Home Assistant routines, Plex/Seerr
requests) with **zero** personal email, DMs, or workstation bridges, scaffold
from `deploy/household-template/` (`agent.example.yaml` + `SOUL.example.md`),
run it as its own isolated container (`household-agent`), and pair it as a
**secondary backend** in each member's Unharness client.

**OpenAI ChatGPT subscription login (`provider: openai`):** stop the container
so it releases `.state/owner.sqlite`, run an interactive login, and start it
again (tokens and stable installation UUID are stored privately in
`/app/.state/auth.json` mode `0600`):

```sh
docker compose stop agent-family
docker compose run --rm -it agent-family agent login
docker compose up -d agent-family
```

When running over SSH or in Docker, open the printed `https://auth.openai.com`
URL in your local browser, complete sign-in, and paste the final
`http://127.0.0.1:1455/auth/callback?...` URL into the prompt. Setting
`extensions.web.search_provider: openai` lets `web_search` reuse the same OpenAI
subscription auth without an OpenRouter key.

**Scoped Mac Host MCP Bridge profiles (`extensions.macos.bridge_profiles`):** to
share only family Apple Calendars, Reminder lists, and Notes folders from a Mac
bridge while hiding personal calendars, personal lists, Mail, iMessage, and
Contacts at the EventKit/bridge layer, define a profile in the Mac's
`agent.local.yaml`:

```yaml
extensions:
  macos:
    bridge_profiles:
      family:
        calendars: [Family, Birthdays, US Holidays]
        write_calendars: [Family]
        reminder_lists: [Family Todo, Grocery, Costco, Trader Joe's]
        notes_read_folders: [Family]
        notes_write_folders: [Family]
        notes_default_folder: Family
```

The Mac's Aqua LaunchAgent opens a separate `0600` socket at
`<repo>/.state/host-mcp-bridge-family.sock` inside the same signed `.app`
process. Pin a dedicated SSH key in `~/.ssh/authorized_keys` to
`--connect-socket <repo>/.state/host-mcp-bridge-family.sock` so the household
container can never reach the primary personal socket.

Because a phone PWA receives Web Push only from its **home backend**, wire
content-free `attention_webhook` doorbell relay so the shared container wakes
closed phones through each member's home container without leaking message text
or sharing credentials:

1. **On each member's home backend (`deploy/member-a/agent.local.yaml`):**
   enable inbound `attention_relay` with a dedicated per-member shared secret
   (>= 16 chars, managed via Varlock/env, never reused across members):

```yaml
channels:
  unharness:
    attention_relay:
      enabled: true
      auth_type: hmac
      secret_env: UNHARNESS_ATTENTION_RELAY_SECRET
      backend_names:
        household-assistant: Household Assistant
```

2. **On the shared container (`deploy/household/agent.local.yaml`):** point
   `attention_webhooks` at each paired member's home
   `POST /usp/v1/attention-relay` endpoint (HTTPS or loopback HTTP):

```yaml
channels:
  unharness:
    backend_id: household-assistant
    display_name: Household Assistant
    attention_webhooks:
      - url: https://agent-a.example.com/usp/v1/attention-relay
        auth_type: hmac
        secret_env: HOUSEHOLD_RELAY_SECRET_MEMBER_A
      - url: https://agent-b.example.com/usp/v1/attention-relay
        auth_type: hmac
        secret_env: HOUSEHOLD_RELAY_SECRET_MEMBER_B
```

3. **Verify fail-closed configuration:** run `agent doctor --offline` on both
   containers (`unharness:attention_relay` and `unharness:attention_webhooks`
   fail closed if any secret env var is unset or shorter than 16 characters).
   When an approval, question, or proactive alert fires on `household-assistant`
   and no device is focused on that session, the shared container POSTs an
   HMAC-signed, strictly content-free payload (`kind`, `backend_id`,
   `session_id`, `target_id`, `urgency`, `expires_at`, `badge`) and each home
   backend relays a generic Web Push doorbell deep-linked to
   `/b/household-assistant/s/<session_id>/<target_id>`.

## Read-only Markdown notes vault

Mount a read-only Markdown knowledge base directly into `/app/notes` so
`notes_search` and `notes_read_vault` work natively inside Linux containers even
when a macOS workstation or Mac Host MCP Bridge is offline:

1. Bind-mount the vault read-only in `docker-compose.example.yaml`:

```yaml
volumes:
  - "${MEMBER_A_NOTES_DIR:-./deploy/member-a/notes}:/app/notes:ro"
```

2. Point `extensions.notes.vault_dir` at the mount in
   `deploy/member-a/agent.local.yaml`:

```yaml
extensions:
  notes:
    vault_dir: /app/notes
```

Both `notes_search` and `notes_read_vault` enforce `O_NOFOLLOW` confinement,
reject symlinks and `..` / absolute path traversal, and block sensitive paths
(`.env*`, `.ssh`, `.state`, `agent.local.yaml`, `SOUL.local.md`, keys/certs).
Ensure the mounted directory is readable by UID `1000` (`bun`).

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
     ``Path(`/usp/v1/pair`)`` with rate limiting (`average: 5`, `burst: 10`,
     `period: 1m`), protecting the only unauthenticated API endpoint.
4. **Live Voice WebSocket upgrades (`transport: "websocket"`):**
   - Full-duplex Live Voice audio uses same-origin WebSocket upgrades at
     `WS /usp/v1/sessions/:id/live/calls/:call_id/audio` (authenticated via a
     single-use `audio_ticket` in the first JSON frame; credentials never appear
     in URLs).
   - **Traefik v3 + Cloudflare Tunnel:** Traefik proxies HTTP/1.1
     `Upgrade: websocket` and `Connection: upgrade` headers automatically;
     ensure Cloudflare WebSockets are enabled on the zone and do not strip or
     rewrite the browser `Origin` header (the backend fails closed with `403` if
     `Origin` does not match `public_origin` / `allowed_origins`).
   - **Tailscale Serve:** `tailscale serve --bg http://127.0.0.1:4174` forwards
     WebSocket upgrades transparently with the `https://<node>.<tailnet>.ts.net`
     origin intact.
   - **nginx / Caddy:** Explicitly forward `Upgrade` and `Connection "upgrade"`,
     preserve `Origin` and `Host`, and raise proxy read timeouts above your
     `channels.unharness.live_voice.idle_timeout_seconds` (default `180s`).
   - **WebRTC opt-in risk:** `websocket` is the default transport so all audio
     stays on your same-origin HTTPS/WSS edge and backend relay. Enabling
     `webrtc` requires setting both `transports: [..., webrtc]` and
     `allow_webrtc: true`, because WebRTC sends call audio directly from the
     phone/browser to the third-party provider over classical DTLS-SRTP.
5. Start the stack:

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
  `tell`, `repos`, `system`, with optional `--allow-tools` narrowing and
  `policy.deny` filtering. Generic shell execution and arbitrary filesystem
  tools are never exposed.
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
extensions:
  mac_host:
    type: mcp_remote
    enabled: true
    host: mac-host
    trust_profile: standard
    macos_bridge: true
    lazy: true
    command:
      - ssh
      - -o
      - BatchMode=yes
      - -o
      - StrictHostKeyChecking=yes
      - -o
      - KexAlgorithms=mlkem768x25519-sha256
      - -i
      - /home/bun/.ssh/id_ed25519
      - mac-host.example.ts.net
    allow_tools:
        # Read-only host tools (classified as read -> Tier-1 auto-allow)
        - host_time
        - calendar_events
        - herdr_snapshot
        - herdr_read
        - watch_sources
        - watch_inbox
        - watch_followups
        - git_inspect
        # Personal macOS writes (Tier-1 for policy allowlists, Tier-2 otherwise)
        - calendar_create
        - calendar_update
        - calendar_delete
        - reminders_add
        - reminders_complete
        - notes_write
        # Low-risk stateful host tool (non-read by default; opted into Tier-1 below)
        - herdr_watch
        # Mutating host tools (fail closed to Tier-2 approval)
        - herdr_open
        - herdr_agent_start
        - herdr_agent_prompt
        - herdr_pane_close
        - tell_notify
        - tell_cancel_alert
      approve_tools:
        - calendar_delete
        - herdr_open
        - herdr_agent_start
        - herdr_agent_prompt
        - herdr_pane_close
        - tell_notify
        - tell_cancel_alert
      auto_allow_tools:
        - herdr_watch
```

### Bridged system tools (keep a desk host awake)

The opt-in `system` group serves the host's system tools, gated by two settings
in that host's private `agent.local.yaml`:

| Setting                           | Bridge serves                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `extensions.system.enabled`       | `system_info` (read-only)                                                                                          |
| `extensions.system.allow_actions` | `system_action` (`keep_awake`, `cancel_keep_awake`, `sleep_display`, `service_restart`, `audio_set`), with enabled |

```yaml
# Desk host agent.local.yaml
extensions:
  system:
    enabled: true
    allow_actions: true
```

Install the bridge with `system` in `--groups` (for example
`task service:bridge:install -- --groups macos,herdr,watch,tell,system`). Use
`--allow-tools` to keep `system_info` while removing `system_action`. On the
daemon, add `system_info` and `system_action` to the bridge server's
`allow_tools`; `system_info` classifies as read (Tier-1), while `system_action`
fails closed to Tier-2 approval with the host badge (list it in `approve_tools`
to make that explicit). `keep_awake` runs `caffeinate -ims -t <seconds>`, so
displays still sleep normally and the power assertion ends at its requested
duration even if the bridge exits; `cancel_keep_awake` or a bridge restart ends
it sooner. Keep-awake state lives in the `--listen-socket` daemon, so a later
`cancel_keep_awake` reaches the same assertion through `--connect-socket`.

Recommended policy settings for a `macos_bridge: true` server:

- **`allow_tools`:** list only the host bridge tools the container actually
  needs. Read-only tools (`host_time`, `calendar_events`, `herdr_snapshot`,
  `herdr_read`, `watch_sources`, `watch_inbox`, `watch_followups`,
  `git_inspect`) classify as `read` and run at Tier-1 without approval prompts.
- **`approve_tools`:** mutating and unclassified tools (`herdr_open`,
  `herdr_agent_start`, `herdr_agent_prompt`, `herdr_pane_close`, `tell_notify`,
  `tell_cancel_alert`, `calendar_delete`, `imessage_send`) already fail closed
  to Tier-2 approval by default; listing them in `approve_tools` makes the
  Tier-2 boundary explicit and prevents accidental `auto_allow_tools` overlap.
- **`auto_allow_tools`:** opt in only low-risk non-read tools such as
  `herdr_watch` when you want them at Tier-1 on a `standard` host. Every entry
  must also appear in `allow_tools`, cannot overlap `approve_tools`, is rejected
  on `restricted` hosts or `observe` delegation, and still escalates to Tier-2
  with a cross-host warning if triggered by another host's turn.

Setting `macos_bridge: true` on an enabled, non-restricted MCP server enables
two Linux-container ergonomics that match native macOS mode without weakening
fail-closed policy gates:

- **Unified calendar agenda & free slots:** when native macOS Calendar is
  disabled (on Linux), `calendar_agenda` and `calendar_free_slots` merge Apple
  Calendar events queried via the bridge's read-allowed `calendar_events` tool
  alongside remote Watch Outlook calendars under source `"apple"`.
- **Personal write allowlists:** `PolicyGate` evaluates
  `extensions.calendar.allow_calendars` (`calendar_create`, `calendar_update`),
  `extensions.reminders.allow_lists` (`reminders_add`, `reminders_complete`),
  and `extensions.notes.write_folders` (`notes_write` create/append; replace
  always requires approval) for that bridge's write tools. `calendar_delete`,
  non-bridge MCP servers, non-allowlisted targets, cross-host mutation warnings,
  `restricted` hosts, delegation rungs (`observe`/`prepare`), and `policy.deny`
  remain strictly enforced.

For one-shot local testing without the LaunchAgent daemon, direct stdio mode
remains available:

```sh
bun scripts/host-mcp-bridge.ts --groups macos,herdr,watch,tell,repos --root /Users/example/dev/agent
```

### Mobile workstation bridges & Tailscale hostnames

If a bridged macOS workstation is a laptop that sleeps or roams off-LAN, do not
target a LAN IP (`192.168.x.x`) or mDNS `.local` address in the container's SSH
config — both break as soon as the laptop changes networks:

- **Use the stable Tailscale MagicDNS hostname** (`mac-host.example.ts.net`) in
  `deploy/member-a/ssh/config` and pre-populate
  `deploy/member-a/ssh/known_hosts` against that exact hostname
  (`ssh-keyscan -t ed25519 mac-host.example.ts.net >> deploy/member-a/ssh/known_hosts`).
- **Keep `lazy: true`** on the mobile `mac_host` MCP server so the container
  starts cleanly while the laptop is asleep or offline, spawns SSH on demand,
  and transparently reconnects once the laptop wakes on any network with
  Tailscale connected.
- **Point mobile `HerdrWatcher` forwarding at Tailscale Serve:** if you keep
  `HerdrWatcher` enabled on a roaming Mac, set
  `HOST_MCP_BRIDGE_INBOX_URL=https://homelab.example.ts.net:8766` (the private
  Tailscale Serve Inbox endpoint) rather than a LAN IP so alerts still deliver
  off-LAN.
- **Move always-on multi-host Herdr supervision to the Linux container host**
  (below) and scope the Mac bridge to macOS-native groups
  (`--groups macos,watch,tell`) so remote Herdr machines remain supervised even
  when the Mac is asleep or off-LAN.

### Lazy MCP descriptor cache & schema size guard

Every `lazy: true` MCP server runs `tools/list` on connect and persists the
discovered descriptors (strictly filtered to `allow_tools`) in `app.sqlite`
(`mcp_descriptor_cache`). On subsequent restarts, the daemon registers tools
from the cache without connecting at startup:

- **No schema, no tool:** tools are never registered with an empty fallback
  schema. Once discovery succeeds, only `allow_tools ∩ discovered` tools are
  registered; allowlisted names not exposed by the server are omitted and
  reported as warnings in `task doctor` and `system_info` (`service_config`). On
  a cold cache, `macos_bridge: true` servers preload local host-bridge
  descriptors; external lazy servers run a bounded parallel discovery (5s
  default) and leave tools unregistered with a warning if unreachable, warming
  the cache in the background for the next start.
- **Frozen per process:** registered tool descriptors stay byte-stable for the
  lifetime of the daemon process. If a later `tools/list` detects descriptor
  drift, the cache is updated and drift is logged, and the new descriptors take
  effect on the next restart.
- **Fail-closed untrusted descriptor caps:** cached descriptions and JSON
  schemas are validated before registration; malformed, oversized, or
  non-allowlisted cached entries are ignored fail-closed.

| Guard                                | Default        | Scope / config key               |
| ------------------------------------ | -------------- | -------------------------------- |
| Per-tool description cap             | `1024` chars   | `MCP_DESCRIPTOR_LIMITS`          |
| Per-property description cap         | `256` chars    | `MCP_DESCRIPTOR_LIMITS`          |
| Per-tool `inputSchema` cap           | `8192` chars   | `MCP_DESCRIPTOR_LIMITS`          |
| Per-server total descriptor cap      | `65536` chars  | `MCP_DESCRIPTOR_LIMITS`          |
| Max JSON Schema nesting depth        | `16`           | `MCP_DESCRIPTOR_LIMITS`          |
| Cold-cache startup discovery timeout | `5000` ms      | `MCP_DESCRIPTOR_LIMITS`          |
| Total tool schema warning threshold  | `120000` chars | `context.tool_schema_warn_chars` |

`task doctor` (`tools:schemas`) and `system_info` (`service_config`) report tool
counts and schema characters per tool group and warn when the total exceeds
`context.tool_schema_warn_chars` (set to `0` to disable the warning).

## Linux Host Herdr Bridge (systemd user unit + Unix socket or PQ SSH)

To remove the macOS workstation bridge as a single point of failure for
multi-host Herdr supervision, run a narrow
`scripts/host-mcp-bridge.ts --groups herdr,repos` daemon directly on the
always-on Linux container host (or another always-on Linux host with `herdr` and
SSH access to your allowlisted remote machines). Because `macos.*` integrations
are automatically disabled on Linux, this bridge exposes only the explicitly
allowlisted `herdr` and `repos` tools while enforcing `herdr.allowed_machines`,
`herdr.allowed_roots`, `herdr.restricted_read_roots`, `herdr.ignore_focused`,
`repos.allowed_roots`, and `HerdrWatcher` Agent Inbox forwarding locally on the
Linux host.

### 1. Configure the Linux host bridge

On the Linux host checkout (for example `/home/example/dev/agent`), configure
gitignored `agent.local.yaml` with the remote Herdr machines and strictness
policies you want supervised:

```yaml
schema_version: 2

policy:
  hosts:
    work-phi:
      trust_profile: restricted

extensions:
  herdr:
    enabled: true
    session: default
    allowed_roots:
      - /home/example/dev
    allowed_machines:
      - work-a
      - work-phi
    restricted_read_roots:
      work-phi:
        - /srv/public
    ignore_focused: true
  repos:
    enabled: true
    allowed_roots:
      - /home/example/dev
```

In gitignored `.env.local` on the Linux host, point `HerdrWatcher` at the
container's loopback-published Agent Inbox (or private Tailscale Serve URL if
running on a separate Linux host) so remote agent `blocked` / `done` / `absent`
transitions wake the containerized assistant automatically:

```dotenv
HOST_MCP_BRIDGE_INBOX_URL=http://127.0.0.1:8766
HOST_MCP_BRIDGE_INBOX_TOKEN=<linux-herdr-inbox-token-at-least-16-chars>
```

Add the matching client token to `AGENT_INBOX_TOKENS` in the container's
environment (for example `linux-herdr:<linux-herdr-inbox-token>`).

### 2. Install and enable the systemd user unit

On Linux, `task service:bridge:install` renders and enables
`~/.config/systemd/user/agent-host-mcp-bridge.service` with `UMask=0077`,
`KillSignal=SIGTERM`, `NoNewPrivileges=true`, `PrivateTmp=true`, and Varlock
secret injection (so `HOST_MCP_BRIDGE_INBOX_TOKEN` never appears in the unit
file or process arguments):

```sh
# Install and start ~/.config/systemd/user/agent-host-mcp-bridge.service
task service:bridge:install -- --groups herdr,repos

# Allow the user unit to start at boot and stay running without an active login session
loginctl enable-linger "$USER"

# Inspect status, logs, or restart cleanly (SIGTERM unlinks the socket)
task service:status
task service:logs
task service:restart
```

By default, the unit listens on `<repo>/.state/host-mcp-bridge.sock` (`0600`
inside `0700` `.state/`) and persists `HerdrWatcher` watches in
`<repo>/.state/host-mcp-bridge.sqlite`. The rendered unit looks like:

```ini
[Unit]
Description=Agent Host MCP Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/example/dev/agent
Environment="PATH=/home/example/.local/bin:/home/example/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin"
Environment="HOME=/home/example"
UMask=0077
ExecStart=/home/example/.local/bin/mise exec varlock -- varlock run -p /home/example/dev/agent/.env.schema -p /home/example/dev/agent/.env.local -- /home/example/.local/bin/mise exec -- bun scripts/host-mcp-bridge.ts --listen-socket /home/example/dev/agent/.state/host-mcp-bridge.sock --groups herdr,repos --root /home/example/dev/agent --state-db /home/example/dev/agent/.state/host-mcp-bridge.sqlite --inbox-url http://127.0.0.1:8766
Restart=on-failure
RestartSec=5
TimeoutStopSec=35
KillSignal=SIGTERM
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
```

### 3. Connect the container to the Linux host bridge

Choose either forced-command PQ SSH (recommended when the host user UID differs
from container UID `1000` or when the bridge runs on a separate Linux host) or a
bind-mounted owner-only Unix socket (zero SSH hop on the same host when the host
service user matches UID `1000`):

**Option A — Forced-command PQ SSH:**

Pin a dedicated container SSH key in `~/.ssh/authorized_keys` on the Linux host:

```text
restrict,command="/home/example/.local/share/mise/shims/bun /home/example/dev/agent/scripts/host-mcp-bridge.ts --connect-socket /home/example/dev/agent/.state/host-mcp-bridge.sock" ssh-ed25519 AAAA... agent-linux-herdr@example
```

Register `linux_herdr` in the container's `deploy/member-a/agent.local.yaml`:

```yaml
extensions:
  linux_herdr:
    type: mcp_remote
    enabled: true
    host: linux-host
    trust_profile: standard
    lazy: true
    command:
      - ssh
      - -o
      - BatchMode=yes
      - -o
      - StrictHostKeyChecking=yes
      - -o
      - KexAlgorithms=mlkem768x25519-sha256
      - -i
      - /home/bun/.ssh/id_ed25519_herdr
      - homelab.example.ts.net
    allow_tools:
        - herdr_snapshot
        - herdr_read
        - herdr_watch
        - herdr_open
        - herdr_agent_start
        - herdr_agent_prompt
        - herdr_pane_close
        - git_inspect
      approve_tools:
        - herdr_open
        - herdr_agent_start
        - herdr_agent_prompt
        - herdr_pane_close
```

**Option B — Bind-mounted owner-only Unix socket (same host, UID 1000):**

When the Linux host bridge runs under UID `1000` (matching the container's `bun`
user) and listens inside a dedicated `0700` socket directory (for example
`/srv/agent-bridge/host-mcp-bridge.sock`, passed via `--socket`), bind-mount
only that socket directory into the container:

```yaml
# docker-compose.yaml (excerpt on agent-member-a)
volumes:
  - /srv/agent-bridge:/run/agent-bridge:rw
```

Then connect directly without SSH using the image's bundled bridge client:

```yaml
extensions:
  linux_herdr:
    type: mcp_remote
    enabled: true
    host: linux-host
    trust_profile: standard
    lazy: true
    command:
      - bun
      - /app/scripts/host-mcp-bridge.ts
      - --connect-socket
      - /run/agent-bridge/host-mcp-bridge.sock
    allow_tools:
      - herdr_snapshot
      - herdr_read
      - herdr_watch
      - herdr_open
      - herdr_agent_start
      - herdr_agent_prompt
      - herdr_pane_close
      - git_inspect
    approve_tools:
      - herdr_open
      - herdr_agent_start
      - herdr_agent_prompt
      - herdr_pane_close
```

Because `herdr_snapshot`, `herdr_read`, and `git_inspect` are read-only
(Tier-1), the containerized agent can inspect allowlisted remote Herdr machines
directly while mutating operations (`herdr_open`, `herdr_agent_start`,
`herdr_agent_prompt`, `herdr_pane_close`) remain gated behind Tier-2 approval
and `restricted_read_roots` / `ignore_focused` remain enforced inside the Linux
host bridge process.

## Outbound Post-Quantum SSH & Built-in Periodic Watch Pull

Containers can initiate outward SSH connections for both the Mac Host MCP Bridge
and periodic Watch snapshot pulls without running an SSH server or external host
scheduler (`noon` / `cron`).

### Read-only container SSH mounts

Keep per-member SSH material in a dedicated host directory with private keys
mode `0600` owned by UID `1000` (`bun`), and mount each file read-only into
`/home/bun/.ssh/` (see the commented volume entries in
[docker-compose.example.yaml](../docker-compose.example.yaml)):

```text
deploy/member-a/ssh/
  config        # 0644, host aliases + PQ SSH defaults
  known_hosts   # 0644, pre-populated offline via ssh-keyscan
  id_ed25519    # 0600, owned by UID 1000 (dedicated container key)
```

Pre-populate `known_hosts` offline so `StrictHostKeyChecking=yes` never attempts
to write to the read-only root filesystem:

```sh
ssh-keyscan -t ed25519 mac-host.example.ts.net work-a.example.ts.net work-phi.example.ts.net \
  > deploy/member-a/ssh/known_hosts
chmod 0600 deploy/member-a/ssh/id_ed25519
```

Example `deploy/member-a/ssh/config`:

```sshconfig
Host *
  BatchMode yes
  StrictHostKeyChecking yes
  IdentitiesOnly yes
  ConnectTimeout 8
  KexAlgorithms mlkem768x25519-sha256
  IdentityFile /home/bun/.ssh/id_ed25519
  UserKnownHostsFile /home/bun/.ssh/known_hosts

Host mac-host
  HostName mac-host.example.ts.net
  User example

Host work-a
  HostName work-a.example.ts.net
  User example

Host work-phi
  HostName work-phi.example.ts.net
  User example
```

`scripts/watch-pull.ts` and the daemon's periodic puller enforce
`BatchMode=yes`, `StrictHostKeyChecking=yes`, `ConnectTimeout=8`, and
`KexAlgorithms=mlkem768x25519-sha256` on every SSH invocation. If a remote host
runs OpenSSH 9.0–9.8 (prior to ML-KEM-768 support), override `kex_algorithms`
per pull source in `agent.local.yaml` with the hybrid post-quantum fallback
`mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com` rather than weakening
global defaults.

### Built-in periodic Watch pull

Enable overlap-safe periodic pulls and remote consumer-lease renewals directly
inside the daemon with `watch.pull_interval_seconds` (default `0` / disabled).
The daemon ingests directly into `WatchStore` and triggers proactive triage
deltas without requiring `watch.ingest_enabled: true` or `WATCH_INGEST_TOKEN`:

```yaml
schema_version: 2

policy:
  hosts:
    work-phi:
      trust_profile: restricted

extensions:
  watch:
    pull_interval_seconds: 300
    proactive_triage: true
    proactive_min_priority: normal
    pull_sources:
      - host: work-a
        ssh: work-a
        path: ~/dev/watch
        lease_ttl_seconds: 900
        passthrough_priority: emergency
      - host: work-phi
        ssh: work-phi
        path: ~/dev/watch
        trust_profile: restricted
      lease_ttl_seconds: 900
      passthrough_priority: emergency
      # Optional hybrid PQ fallback for OpenSSH 9.0-9.8 remote servers:
      # kex_algorithms: mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com
```

Run an on-demand pull or connectivity dry-run from the container CLI:

```sh
docker compose -f docker-compose.example.yaml exec agent-member-a \
  agent watch-pull --dry-run
```

(`agent watch-pull` without `--dry-run` posts to the local authenticated ingest
endpoint and requires `watch.ingest_enabled: true` and `WATCH_INGEST_TOKEN`.)

### Per-host `authorized_keys` forced-command templates

Pin each container key in `~/.ssh/authorized_keys` on the remote host with
`restrict` (disables port/agent/X11 forwarding and PTY allocation) and a narrow
`command="..."` so the key can never open an interactive shell. Use a separate
keypair per remote host (especially for `restricted` hosts).

**1. Mac Host MCP Bridge (`mac-host`, Aqua LaunchAgent Unix-socket proxy):**

```text
restrict,command="/Users/example/.local/share/mise/shims/bun /Users/example/dev/agent/scripts/host-mcp-bridge.ts --connect-socket /Users/example/dev/agent/.state/host-mcp-bridge.sock" ssh-ed25519 AAAA... agent-mac-bridge@example
```

**2. Standard Watch pull + lease renewal (`work-a`):**

Install a small executable dispatcher at `~/bin/watch-pull-dispatch` on
`work-a`:

```sh
#!/bin/sh
set -eu
WATCH_DIR="$HOME/dev/watch"
case "${SSH_ORIGINAL_COMMAND:-}" in
  *relay-inbox.json*inbox.json*)
    if [ -f "$WATCH_DIR/.state/relay-inbox.json" ]; then
      cat "$WATCH_DIR/.state/relay-inbox.json"
    elif [ -f "$WATCH_DIR/.state/inbox.json" ]; then
      cat "$WATCH_DIR/.state/inbox.json"
    fi
    ;;
  *relay-followups.json*followups.json*)
    if [ -f "$WATCH_DIR/.state/relay-followups.json" ]; then
      cat "$WATCH_DIR/.state/relay-followups.json"
    elif [ -f "$WATCH_DIR/.state/followups.json" ]; then
      cat "$WATCH_DIR/.state/followups.json"
    fi
    ;;
  *"src/lease.ts renew --ttl "*s" --passthrough "*" --consumer agent")
    cd "$WATCH_DIR"
    exec /opt/homebrew/bin/bun src/lease.ts renew --ttl 900s --passthrough emergency --consumer agent
    ;;
  *)
    echo "forbidden command" >&2
    exit 126
    ;;
esac
```

Pin it in `work-a:~/.ssh/authorized_keys`:

```text
restrict,command="/Users/example/bin/watch-pull-dispatch" ssh-ed25519 AAAA... agent-watch-work-a@example
```

**3. Restricted host (`work-phi`, fail-closed scrubbed relay artifacts only):**

Install `~/bin/watch-pull-restricted` on `work-phi` — it serves ONLY scrubbed
`.state/relay-inbox.json` (exiting 66 if absent) and
`.state/relay-followups.json`, never raw `.state/inbox.json` or
`.state/followups.json`:

```sh
#!/bin/sh
set -eu
WATCH_DIR="$HOME/dev/watch"
case "${SSH_ORIGINAL_COMMAND:-}" in
  *relay-inbox.json*)
    if [ -f "$WATCH_DIR/.state/relay-inbox.json" ]; then
      cat "$WATCH_DIR/.state/relay-inbox.json"
    else
      echo "restricted host missing required .state/relay-inbox.json" >&2
      exit 66
    fi
    ;;
  *relay-followups.json*)
    if [ -f "$WATCH_DIR/.state/relay-followups.json" ]; then
      cat "$WATCH_DIR/.state/relay-followups.json"
    fi
    ;;
  *"src/lease.ts renew --ttl "*s" --passthrough "*" --consumer agent")
    cd "$WATCH_DIR"
    exec /opt/homebrew/bin/bun src/lease.ts renew --ttl 900s --passthrough emergency --consumer agent
    ;;
  *)
    echo "forbidden command" >&2
    exit 126
    ;;
esac
```

Pin it in `work-phi:~/.ssh/authorized_keys` with a dedicated key:

```text
restrict,command="/Users/example/bin/watch-pull-restricted" ssh-ed25519 AAAA... agent-watch-work-phi@example
```

## Cutover checklist: macOS Telegram -> Containerized Linux Unharness

Use this end-to-end checklist when migrating an existing macOS Telegram
deployment to a containerized Linux homelab host running Unharness without
losing curated memory, MCP OAuth tokens, or paired Unharness devices.

### 1. Prepare read-only config, persona, skills, and SSH mounts

Keep per-member configuration, persona, allowlisted skills, and outbound SSH
keys in host-side read-only directories mounted into the container:

```yaml
volumes:
  - agent_member_a_state:/app/.state
  - ./deploy/member-a/agent.local.yaml:/app/agent.local.yaml:ro
  - ./deploy/member-a/SOUL.local.md:/app/SOUL.local.md:ro
  - ./deploy/member-a/skills:/app/skills:ro
  - ./deploy/member-a/ssh/config:/home/bun/.ssh/config:ro
  - ./deploy/member-a/ssh/known_hosts:/home/bun/.ssh/known_hosts:ro
  - ./deploy/member-a/ssh/id_ed25519:/home/bun/.ssh/id_ed25519:ro
```

In `deploy/member-a/agent.local.yaml`, explicitly allowlist mounted skills
(`skills` is fail-closed), enable Unharness, disable Telegram on the container
(or keep Telegram off until cutover), and enable built-in periodic Watch pulls:

```yaml
schema_version: 2

channels:
  telegram:
    enabled: false
  unharness:
    enabled: true
    bind: 0.0.0.0
    port: 4174
    public_origin: https://agent-a.example.com

extensions:
  skills:
    dirs:
      - /app/skills
    allow:
      - triage-playbook
      - weekly-review
  watch:
    pull_interval_seconds: 300
  proactive_triage: true
  proactive_min_priority: normal
```

Start the container once so it initializes `/app/.state` (`0700` owned by UID
`1000`), generates its own `usp-vapid.json`, and lets you pair your Unharness
devices (`agent pair`) before migrating curated state.

### 2. Migrate curated memory and MCP OAuth credentials selectively

**Never copy `.state/` wholesale between hosts.** Copying `app.sqlite`,
`usp-vapid.json`, or `session.sqlite` overwrites the container's paired
`usp_devices`, Web Push VAPID keypair, and Pi Durable session checkpoints.

Use `scripts/migrate-state.ts` (`task state:export` / `agent migrate-state`) to
transfer only `memory_items`, curated `memory/*.md` + `memory/daily/*.md` files,
and `mcp-auth.json`. It leaves target `usp_devices`, `usp-vapid.json`,
`session.sqlite`, and target-only MCP credentials untouched.

Preview the import first with `--dry-run` (streaming over SSH avoids writing
plaintext OAuth tokens to disk on either host):

```sh
# Dry-run: stream macOS export over SSH into the container without writing changes
bun scripts/migrate-state.ts export --output - \
  | ssh homelab.example.ts.net \
      'docker compose -f /srv/agent/docker-compose.yaml exec -T agent-member-a \
         agent migrate-state import --input - --dry-run'

# Apply: import memory_items, memory/*.md, and mcp-auth.json (default: --on-conflict skip)
bun scripts/migrate-state.ts export --output - \
  | ssh homelab.example.ts.net \
      'docker compose -f /srv/agent/docker-compose.yaml exec -T agent-member-a \
         agent migrate-state import --input -'
```

If you prefer an intermediate file instead of streaming, `export --output`
writes atomically with mode `0600` (remove it with `trash` after import):

```sh
task state:export -- --output /tmp/agent-state-bundle.json
# Transfer /tmp/agent-state-bundle.json privately, then inside the container:
agent migrate-state import --input /tmp/agent-state-bundle.json --on-conflict skip
```

Conflict and scope flags:

- `--on-conflict skip` (default): keeps existing container rows, Markdown files,
  and MCP server credentials intact (safe for idempotent re-runs).
- `--on-conflict overwrite`: replaces matching `memory_items` IDs, Markdown
  files, and matching `mcp-auth.json` server entries while still preserving
  target-only MCP servers, `usp_devices`, `usp-vapid.json`, and
  `session.sqlite`.
- `--no-memory-files` / `--no-mcp-auth` / `--no-memory`: narrow the transfer to
  specific slices when needed.

Restart the container (`docker compose restart agent-member-a`) after importing
if you want fresh MCP connections to pick up newly imported credentials
immediately.

### 3. Expose Agent Inbox privately only and reconfigure MCP clients

The Agent Inbox (`POST /mcp` and `POST /v1/events`, default port `8766`) is for
trusted coding agents and the Mac Host MCP Bridge — **never** expose it through
public Traefik or Cloudflare Tunnel routers.

Enable Inbox in `deploy/member-a/agent.local.yaml` and publish it **only** to
host loopback (`127.0.0.1`) in Compose:

```yaml
# deploy/member-a/agent.local.yaml
inbox:
  enabled: true
  bind: 0.0.0.0
  port: 8766
  rate_limit_per_minute: 10
```

```yaml
# docker-compose.yaml (excerpt on agent-member-a)
ports:
  - "127.0.0.1:8766:8766"
environment:
  AGENT_INBOX_TOKENS: "coding-agent:<token-16-plus-chars>,mac-bridge:<token-16-plus-chars>"
```

Publish the loopback port exclusively to your private tailnet with Tailscale
Serve:

```sh
tailscale serve --bg --https=8766 http://127.0.0.1:8766
```

Reconfigure clients to point at the private tailnet Inbox endpoint:

- **External coding-agent MCP clients** (Pi, Claude Code, Codex, etc.): change
  the Streamable HTTP MCP server URL from `http://127.0.0.1:8766/mcp` to
  `https://homelab.example.ts.net:8766/mcp` with header
  `Authorization: Bearer <coding-agent-token>`.
- **Mac Host MCP Bridge (`HerdrWatcher` -> Inbox forwarding):** update
  `.env.local` on the Mac to point at the private container Inbox URL, then
  reinstall/restart the bridge LaunchAgent:

```dotenv
HOST_MCP_BRIDGE_INBOX_URL=https://homelab.example.ts.net:8766
HOST_MCP_BRIDGE_INBOX_TOKEN=<mac-bridge-token>
```

#### Opt-in Gotify, ntfy, and Pushover adapters for monitors & webhooks

Enable protocol-compatible routes in `deploy/member-a/agent.local.yaml` so
self-hosted monitors (Uptime Kuma, Healthchecks.io, Borgmatic/Restic, Apprise,
Grafana) push directly into `InboxStore` and Layer-0 routing without exposing
`/mcp`:

```yaml
inbox:
  enabled: true
  bind: 0.0.0.0
  port: 8766
  adapters:
    gotify: true
    ntfy: true
    pushover: true
  allow_query_token: false
```

If an external SaaS webhook (such as hosted Healthchecks.io) must reach an
adapter through Traefik, scope the public Traefik router rule strictly to the
adapter paths (``Path(`/gotify/message`)``, ``PathPrefix(`/ntfy/`)``, or
``Path(`/pushover/1/messages.json`)``) and **never** expose `/mcp` or
`/v1/events` publicly. Keep `allow_query_token: false` so tokens are never
passed in reverse-proxy query logs. Direct inbox alerts render as native
Unharness alert cards (`application/vnd.unharness.card+json`) with structured
markdown fields parsed cleanly and standard `ntfy` tag shortcodes (such as
`warning`, `rotating_light`, `white_check_mark`) mapped to emoji. See
[Notification-proxy ingress, dead-man switch & Pushover migration](#notification-proxy-ingress-dead-man-switch--pushover-migration)
below for the full network topology, per-member isolation, dead-man switch, and
migration checklist.

Client configuration examples (using synthetic placeholders):

- **Uptime Kuma:**
  - **Gotify:** Server URL `https://homelab.example.ts.net:8766/gotify`,
    Application Token `<uptime-kuma-token>`, Priority `8`.
  - **ntfy:** Server URL `https://homelab.example.ts.net:8766/ntfy`, Topic
    `homelab`, Authentication Method `Access Token` (`<uptime-kuma-token>`).
- **Healthchecks.io:**
  - **ntfy:** Server URL `https://alerts.example.com/ntfy`, Topic `backups`,
    Access Token `<healthchecks-token>`.
  - **Pushover (custom endpoint):**
    `https://alerts.example.com/pushover/1/messages.json` with
    `token=<healthchecks-token>` and `user=uSyntheticUserKey1234567890`.
- **Apprise (`gotify://` and `ntfy://`):**
  - `gotifys://homelab.example.ts.net:8766/gotify/<apprise-token>/?priority=normal`
  - `ntfys://:<apprise-token>@homelab.example.ts.net:8766/ntfy/homelab`
- **`curl` smoke tests:**

```sh
curl -X POST https://homelab.example.ts.net:8766/gotify/message \
  -H "X-Gotify-Key: <uptime-kuma-token>" \
  -H "Content-Type: application/json" \
  -d '{"title":"Uptime Kuma","message":"[Media] [Down] ECONNREFUSED","priority":8}'

curl -X PUT https://homelab.example.ts.net:8766/ntfy/backups \
  -H "Authorization: Bearer <healthchecks-token>" \
  -H "X-Title: Nightly Backup" \
  -H "X-Priority: high" \
  -d "Restic snapshot failed on nas-01"

curl -X POST https://homelab.example.ts.net:8766/pushover/1/messages.json \
  -d "token=<uptime-kuma-token>" \
  -d "user=uSyntheticUserKey1234567890" \
  -d "title=Proxmox" \
  -d "message=ZFS scrub warning on pool tank" \
  -d "priority=1"
```

### 4. Take consistent state snapshots and run restore drills

Both `app.sqlite` and `session.sqlite` run in WAL mode (`journal_mode = WAL`).
Never back up live SQLite files with raw `cp` or `tar` alone, which can capture
inconsistent `-wal` / `-shm` frames.

Use the built-in snapshot command (`task backup:snapshot` on a host checkout, or
`agent backup snapshot` inside a container). It uses SQLite's online
`VACUUM INTO` to write crash-consistent copies of `app.sqlite` and
`session.sqlite` alongside `memory/`, `skills/`, and selected non-expired
`artifacts/` into a private `0700` directory with a SHA-256 `manifest.json`
while the daemon is running. All staging stays inside the configured snapshot
directory so no plaintext snapshot files are written elsewhere.

Device and VAPID secrets (`usp-vapid.json` plus `usp_devices`,
`usp_pairing_codes`, and `usp_push_subscriptions` in `app.sqlite`) are excluded
by default so backups can be restored onto a fresh host without replaying old
device tokens. Pass `--include-device-keys` only when you intentionally want to
preserve paired devices and Web Push keys.

```sh
# Host checkout (writes .backups/<timestamp>/ by default, or --output-dir <dir>)
SNAP_DIR="/var/backups/agent-member-a/$(date -u +%Y%m%dT%H%M%SZ)"
task backup:snapshot -- --output-dir "$SNAP_DIR"

# Or inside a running container (mount a private 0700 backup directory)
docker compose -f /srv/agent/docker-compose.yaml exec -T agent-member-a \
  agent backup snapshot --output-dir /var/backups/agent/latest
```

**Encryption and retention belong to the backup tool.** `agent` deliberately
adds no custom archive format or encryption layer. Pair the snapshot directory
with a standard backup tool:

- **Restic** (256-bit symmetric encryption, post-quantum safe; handles
  deduplication and retention):

  ```sh
  restic -r "$RESTIC_REPOSITORY" backup "$SNAP_DIR" --tag agent
  restic -r "$RESTIC_REPOSITORY" forget --keep-daily 14 --keep-weekly 8 --prune
  ```

- **Kopia** (256-bit symmetric encryption, post-quantum safe; handles
  deduplication and retention):

  ```sh
  kopia snapshot create "$SNAP_DIR" --tags=app:agent
  ```

- **Standalone encrypted archive with `age` post-quantum recipients**
  (`age-keygen -pq` generates a hybrid ML-KEM-768 + X25519 recipient):

  ```sh
  # Generate a post-quantum age identity once and store it offline:
  # age-keygen -pq -o ~/.config/age/agent-pq.txt

  tar -C "$SNAP_DIR" -cf - . \
    | age -r "$AGE_PQ_RECIPIENT" -o "${SNAP_DIR}.tar.age"
  ```

Remove the local plaintext snapshot directory once your backup tool has ingested
it (or keep only the latest snapshot inside the configured `0700` backup
directory).

**Prove backups are restorable with a restore drill.**
`task backup:restore-drill` (or `agent backup restore-drill`) verifies every
SHA-256 entry in `manifest.json` (failing closed on any mismatch or unlisted
file), restores into a clean ephemeral `0700`/`0600` directory, runs
`PRAGMA integrity_check` and `PRAGMA foreign_key_check`, boots the agent offline
against the restored state, and deletes the temporary directory before exiting:

```sh
# Host checkout (auto-selects latest under .backups/ if --snapshot is omitted)
task backup:restore-drill -- --snapshot "$SNAP_DIR"

# Inside a container
docker compose -f /srv/agent/docker-compose.yaml exec -T agent-member-a \
  agent backup restore-drill --snapshot /var/backups/agent/latest
```

### 5. Verify container readiness before decommissioning macOS

Confirm every path works on the container before stopping the macOS daemon:

1. `docker compose exec agent-member-a agent doctor --offline` reports no
   errors.
2. `docker compose exec agent-member-a agent watch-pull --dry-run` succeeds for
   every configured `watch.pull_sources` entry (standard and `restricted`).
3. Unharness PWA pairs via `agent pair`, streams SSE replies, renders Tier-2
   approval cards, and delivers Web Push notifications when backgrounded.
4. A read-only bridged macOS tool (`calendar_events` or `herdr_snapshot`) works
   end-to-end over the PQ SSH forced-command socket bridge.
5. A test `notify_assistant` call from a coding client reaches the private
   Tailscale Inbox endpoint and appears in Unharness.

### 6. Decommission the macOS Telegram LaunchAgent

Once the container is verified, retire the local macOS Telegram daemon while
keeping local Watch triage active:

1. **Retire or convert the `com.local.agent` LaunchAgent on the Mac:**
   - **If you keep macOS integrations via the Mac Host MCP Bridge:** switch
     `com.local.agent` in-place from daemon mode to Unix-socket bridge mode.
     This stops Telegram polling immediately while preserving the signed
     `~/Applications/<macos.app_name>.app` TCC grants:

     ```sh
     task service:bridge:install -- --groups macos,herdr,watch,tell,repos
     task service:status
     ```

   - **If you no longer need any macOS integrations on this Mac:** uninstall the
     LaunchAgent completely:

     ```sh
     task service:uninstall
     ```

2. **Keep local `watch` (`../watch`) triage running:**
   - Do **not** stop or uninstall `../watch`'s own `noon` triage jobs on the Mac
     (or on remote `work-a` / `work-phi` hosts). Local `watch` must continue
     refreshing `.state/inbox.json` and `.state/relay-inbox.json` so the
     container can pull snapshots over PQ SSH.
   - Because Watch consumer leases are time-bounded (`lease_ttl_seconds`), if
     the homelab container ever goes down, local `watch` automatically fails
     open and resumes direct Tell notifications once the lease expires.

## Home Assistant integration

`agent` includes a fail-closed, schema-validated `home_assistant` tool group
(`ha_query` for read-only inspection and `ha_call_service` for Tier-2
approval-gated service calls) designed for both containerized homelab and macOS
deployments.

1. **Create a Long-Lived Access Token** in Home Assistant (Profile → Security →
   Long-Lived Access Tokens) and supply it via Varlock in `.env.local` (or as a
   Docker Compose secret/env var):

   ```dotenv
   HOME_ASSISTANT_TOKEN=<long-lived-access-token>
   ```

2. **Enable and scope `home_assistant` in `agent.local.yaml`** (per household
   member container if desired):

   ```yaml
   extensions:
     home_assistant:
       enabled: true
       # Prefer HTTPS (e.g. Tailscale Serve or reverse proxy). Plaintext http:// is
       # rejected unless loopback or `allow_insecure_local: true` on a private LAN/tailnet IP.
       base_url: https://ha.example.ts.net
       allow_insecure_local: false
       token_env: HOME_ASSISTANT_TOKEN
       timeout_ms: 10000
       max_output_chars: 8000
       # Optional read scope (empty = all domains)
       allowed_domains:
         - light
         - climate
         - sensor
         - binary_sensor
         - person
       # Fail-closed mutating service allowlist (empty = read-only; ha_call_service is not exposed)
       allow_services:
         - light.turn_on
         - light.turn_off
         - climate.set_temperature
     # Optional entity allowlist for mutating service calls
     allow_entities:
       - light.living_room
       - climate.downstairs
   ```

Security guardrails enforced in host code:

- **SSRF & token protection:** `base_url` rejects embedded credentials,
  query/fragment/path traversal, cloud metadata/link-local/multicast IPs (both
  literal and DNS-resolved), plaintext `http://` to public IPs, and all `3xx`
  redirects (so the `Authorization: Bearer` header is never forwarded across
  origins). Bearer tokens, JWTs, and sensitive entity attributes
  (`access_token`, `token`, `password`, etc.) are redacted from all tool outputs
  and errors.
- **Untrusted-data framing & bounded output:** `ha_query` supports `states`,
  `summary` (by domain and area), `presence` (`person.*`, omitting raw GPS
  coordinates), and bounded `history` (up to 7 days). Responses are truncated to
  `max_output_chars` and wrapped in `<home_assistant_data>` untrusted-data
  delimiters.
- **Tier-2 approval for mutations:** `ha_call_service` is hard-denied by
  `PolicyGate` if `domain.service` is not in `allow_services` (or `entity_id` is
  not in `allow_entities` when configured), and every allowlisted call always
  requires one-tap Tier-2 human approval bound to
  `SHA-256(toolName + canonicalArgs)`.

## Mealie recipe & meal-plan integration

Connect `agent` to a self-hosted [Mealie](https://mealie.io/) instance to search
recipes, inspect ingredients (and bridge them into allowlisted Reminders grocery
lists), check upcoming meal plans, and read Mealie shopping lists — with
optional Tier-2 approval-gated writes.

1. Store the Mealie API token in gitignored `.env.local` (or pass it as a
   container environment variable; Varlock marks `MEALIE_API_TOKEN` sensitive
   and fail-closed in `.env.schema`):

```dotenv
MEALIE_API_TOKEN=<mealie-api-token>
# Optional override instead of mealie.base_url in agent.local.yaml:
# MEALIE_BASE_URL=https://mealie.example.com
```

2. Enable the integration in `deploy/member-a/agent.local.yaml` (or host
   `agent.local.yaml`):

```yaml
extensions:
  mealie:
    enabled: true
    base_url: https://mealie.example.com
    # Set true only when reaching Mealie over a private Docker network or trusted LAN http:// URL:
    allow_insecure_local: false
    # Keep false for strictly read-only access; set true to expose Tier-2 approval-gated mutations:
    allow_mutations: false
    # Optional bounds & custom token variable name (defaults shown):
    token_env: MEALIE_API_TOKEN
    timeout_ms: 15000
    max_output_chars: 12000
```

3. Optional grocery-list bridging with Reminders: add your grocery Reminders
   list name to `extensions.reminders.allow_lists` (e.g. `Groceries`) so the
   assistant can read recipe ingredients via `mealie_recipe_get` or unchecked
   Mealie shopping items via `mealie_shopping_lists` and add them to Reminders
   without leaving Mealie mutating access enabled.

Security & guardrails:

- **Fail-closed:** disabled by default (`mealie.enabled: false`), requires
  `https://` unless `base_url` is loopback or `allow_insecure_local: true`,
  refuses embedded URL credentials and HTTP 3xx redirects (so bearer tokens are
  never forwarded), and rejects invalid slugs, IDs, dates, and API response
  schemas.
- **Tier-2 approval for mutations:** when `mealie.allow_mutations: true`,
  `mealie_mealplan_add` and `mealie_shopping_item_add` are unconditionally
  enforced as Tier-2 approvals in `PolicyGate`
  (`SHA-256(toolName + canonicalArgs)`).
- **Untrusted external data framing:** all read-only Mealie tool outputs are
  bounded by `max_output_chars` and wrapped in
  `<external_data source="mealie" ... untrusted="true">` with JSON angle
  brackets escaped to prevent tag breakout.
- **Diagnostics:** run `agent doctor --offline` (or `task doctor`) to verify
  `mealie.base_url` and `MEALIE_API_TOKEN` configuration without making network
  calls.

## SparkyFitness nutrition, workout & goal integration

Connect `agent` to a self-hosted
[SparkyFitness](https://github.com/CodeWithCJ/SparkyFitness) instance to query
bounded daily/multi-day nutrition summaries, workout sessions, and daily goals,
with optional Tier-2 approval-gated entry and workout logging.

1. Generate an API key in SparkyFitness (**Settings → Developer & Integrations →
   API Key Management**; grant `health_data_write` only if enabling
   `allow_mutations: true`) and store it in gitignored `.env.local` (Varlock
   marks `SPARKYFITNESS_API_KEY` sensitive and fail-closed in `.env.schema`):

```dotenv
SPARKYFITNESS_API_KEY=<sparkyfitness-api-key>
# Optional override instead of sparkyfitness.base_url in agent.local.yaml:
# SPARKYFITNESS_BASE_URL=https://fitness.example.com
```

2. Enable the integration in `deploy/member-a/agent.local.yaml` (or host
   `agent.local.yaml`):

```yaml
extensions:
  sparkyfitness:
    enabled: true
    base_url: https://fitness.example.com
    # Set true only when reaching SparkyFitness over a private Docker network or trusted LAN http:// URL:
    allow_insecure_local: false
    # Keep false for strictly read-only summaries; set true to expose Tier-2 approval-gated logging:
    allow_mutations: false
    # Optional bounds & custom API key variable name (defaults shown):
    api_key_env: SPARKYFITNESS_API_KEY
    timeout_ms: 15000
    max_output_chars: 12000
```

Tools exposed under the `sparkyfitness` tool group:

- **Read-only (Tier-1 auto):** `sparkyfitness_nutrition_summary` (single-day
  detail via `GET /api/daily-summary` or 1–14 day range via
  `GET /api/daily-summary/range`), `sparkyfitness_workout_summary`
  (`GET /api/exercise-entries/by-date`), and `sparkyfitness_goals_summary`
  (`GET /api/goals/for-date`).
- **Approval-gated logging (Tier-2, only when `allow_mutations: true`):**
  `sparkyfitness_log_entry` (logs `water`, `weight`, `step`, or
  `Active Calories` via `POST /api/health-data`) and `sparkyfitness_log_workout`
  (logs an `ExerciseSession` via `POST /api/health-data`).

Security & guardrails:

- **Fail-closed:** disabled by default (`sparkyfitness.enabled: false`),
  requires `https://` unless `base_url` is loopback or
  `allow_insecure_local: true`, refuses embedded URL credentials and HTTP 3xx
  redirects (so `X-API-Key` is never forwarded), and strictly validates dates,
  ISO timestamps, source IDs, and API response schemas.
- **Tier-2 approval for mutations:** when `sparkyfitness.allow_mutations: true`,
  `sparkyfitness_log_entry` and `sparkyfitness_log_workout` are unconditionally
  enforced as Tier-2 approvals in `PolicyGate`
  (`SHA-256(toolName + canonicalArgs)`).
- **Credential isolation:** API keys are sent only via the `X-API-Key` header,
  never placed in URLs, sanitized out of error messages, and redacted from
  `agent_logs` output.
- **Untrusted external data framing:** all read-only SparkyFitness outputs are
  bounded by `max_output_chars` and wrapped in
  `<external_data source="sparkyfitness" ... untrusted="true">` with JSON angle
  brackets escaped to prevent tag breakout.
- **Diagnostics:** run `agent doctor --offline` (or `task doctor`) to verify
  `sparkyfitness.base_url` and `SPARKYFITNESS_API_KEY` configuration without
  making network calls.

## Homelab infrastructure health integration

`agent` includes a strictly read-only `homelab` tool group (`homelab_health`)
for answering infrastructure health questions and running proactive triage
checks across four opt-in subsystems:

- **Docker containers & restarts:** queries a read-only Docker socket proxy
  (`GET /containers/json?all=true` and best-effort `GET /containers/{id}/json`)
  and discards raw `Env`, `Mounts`, `Binds`, `Labels`, and `Cmd` fields.
- **Scrutiny SMART drive status:** queries `GET /api/summary` and returns only
  drive name, model, protocol, capacity, SMART/Scrutiny status, temperature, and
  power-on hours (omitting serial numbers, WWNs, and raw host paths).
- **Restic backup freshness:** reads either a read-only HTTP JSON status
  endpoint (`base_url`) or an `O_NOFOLLOW`-confined read-only JSON status file
  (`status_file`), flagging snapshots older than `max_age_hours` while omitting
  backed-up host paths, usernames, and repository URLs.
- **AdGuard Home DNS summary:** queries `GET /control/status` and
  `GET /control/stats` for aggregate query/block counts and protection status
  (omitting client IPs, top domains, and query logs).

### 1. Run a read-only Docker socket proxy sidecar

Never mount `/var/run/docker.sock` directly into the `agent` container. Instead,
place `tecnativa/docker-socket-proxy` on an internal Compose network with
read-only container access only (`CONTAINERS=1`, `POST=0`):

```yaml
services:
  docker-socket-proxy:
    image: tecnativa/docker-socket-proxy:0.3
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /run
    environment:
      CONTAINERS: "1"
      POST: "0"
      ALLOW_START: "0"
      ALLOW_STOP: "0"
      ALLOW_RESTARTS: "0"
      IMAGES: "0"
      NETWORKS: "0"
      VOLUMES: "0"
      EXEC: "0"
      SYSTEM: "0"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks:
      - homelab-internal

  agent-member-a:
    # ... existing hardened agent service ...
    volumes:
      - agent_member_a_state:/app/.state
      - ./deploy/member-a/agent.local.yaml:/app/agent.local.yaml:ro
      - ./deploy/member-a/SOUL.local.md:/app/SOUL.local.md:ro
      # Optional read-only Restic status JSON written by a host backup timer
      - /var/lib/restic-status/restic-status.json:/app/homelab/restic-status.json:ro
    networks:
      - homelab-internal

networks:
  homelab-internal:
    internal: true
```

To populate the optional Restic status file from a host systemd timer or cron
job without giving the container Restic credentials:

```sh
restic snapshots --latest 5 --json > /var/lib/restic-status/restic-status.json.tmp \
  && mv /var/lib/restic-status/restic-status.json.tmp /var/lib/restic-status/restic-status.json
```

### 2. Configure credentials and `homelab` in `agent.local.yaml`

Supply any optional credentials via Varlock in `.env.local` (or Docker Compose
secrets/env vars):

```dotenv
ADGUARD_USERNAME=<read-only-adguard-user>
ADGUARD_PASSWORD=<adguard-password>
# Optional Bearer tokens if endpoints sit behind an auth proxy:
# HOMELAB_DOCKER_TOKEN=<token>
# HOMELAB_SCRUTINY_TOKEN=<token>
# HOMELAB_RESTIC_TOKEN=<token>
```

Enable only the subsystems present in your homelab in `agent.local.yaml`:

```yaml
extensions:
  homelab:
    enabled: true
    timeout_ms: 8000
    max_output_chars: 8000
    docker:
      enabled: true
      base_url: http://docker-socket-proxy:2375
      allow_insecure_local: true
    scrutiny:
      enabled: true
      base_url: https://scrutiny.example.ts.net
    restic:
      enabled: true
      status_file: /app/homelab/restic-status.json
      max_age_hours: 36
    adguard:
      enabled: true
      base_url: https://adguard.example.ts.net
    username_env: ADGUARD_USERNAME
    password_env: ADGUARD_PASSWORD
```

Security guardrails enforced in host code:

- **Zero mutating actions:** only `GET` requests and `O_NOFOLLOW` regular-file
  reads are performed; no container restart, exec, backup trigger, or DNS write
  tools exist.
- **SSRF & redirect protection:** every `base_url` rejects embedded credentials,
  query/fragment/path traversal, cloud metadata/link-local/multicast IPs
  (literal and DNS-resolved), plaintext `http://` to public IPs, and all `3xx`
  redirects so `Authorization` headers never leak across origins.
- **Graceful partial-outage degradation & redaction:** disabled subsystems
  return `"disabled"` without network I/O; unreachable or timed-out subsystems
  return `"unreachable"` with redacted errors while healthy subsystems still
  report normally. Bearer tokens, Basic Auth credentials, JWTs, secret-like env
  assignments, and sensitive host paths are scrubbed from all outputs, and
  responses are bounded to `max_output_chars` inside `<homelab_health_data>`
  untrusted-data delimiters.

## Seerr, Plex, and Tautulli media integration

Connect `agent` to self-hosted Plex, Tautulli, and Seerr (Jellyseerr/Overseerr)
instances via the lazy `media` tool group for read-only library/activity
inspection and optional Tier-2 approval-gated Seerr media requests:

- **Plex (read-only):** `plex_library_search` searches movies, shows, episodes,
  artists, and albums via `GET /hubs/search` (sending `X-Plex-Token` as a header
  rather than a query parameter); `plex_recently_added` lists recently added
  items globally or per library `section_id`.
- **Tautulli (read-only):** `tautulli_activity` inspects active streams
  (direct-play/transcode counts, bandwidth, sessions without user IPs or
  emails), recently added items, or recent watch history via `/api/v2`.
- **Seerr (read-only + optional Tier-2 writes):** `seerr_requests_list` checks
  request status (all/pending/approved/available/failed or a single
  `request_id`), and `seerr_search` looks up TMDB IDs and availability. When
  `media.seerr.allow_mutations: true` is opted into, `seerr_request_create` and
  `seerr_request_modify` (`approve`, `decline`, `retry`, `delete`, `update`) are
  exposed and unconditionally require Tier-2 human approval via `PolicyGate`.

1. Store API tokens in gitignored `.env.local` (managed fail-closed by Varlock)
   or pass them as container environment variables:

```dotenv
PLEX_TOKEN=<plex-token>
TAUTULLI_API_KEY=<tautulli-api-key>
SEERR_API_KEY=<seerr-api-key>
```

2. Enable only the subsystems you run in `agent.local.yaml`:

```yaml
extensions:
  media:
    enabled: true
    timeout_ms: 10000
    max_output_chars: 12000
    plex:
      enabled: true
      base_url: https://plex.example.ts.net
      token_env: PLEX_TOKEN
    tautulli:
      enabled: true
      base_url: https://tautulli.example.ts.net
      token_env: TAUTULLI_API_KEY
    seerr:
      enabled: true
      base_url: https://seerr.example.ts.net
      token_env: SEERR_API_KEY
      # Opt in to Tier-2 approval-gated Seerr writes (`seerr_request_create`, `seerr_request_modify`):
      allow_mutations: false
```

For services reachable only over an internal Docker Compose bridge or trusted
LAN `http://` address (for example `http://seerr:5055`), set
`allow_insecure_local: true` on that subsystem.

Security guardrails enforced in host code:

- **Fail-closed:** disabled by default (`media.enabled: false` and each
  subsystem disabled); `seerr_request_create` and `seerr_request_modify` are not
  registered unless `media.seerr.allow_mutations: true`.
- **Tier-2 approval for Seerr writes:** `PolicyGate` unconditionally requires
  out-of-band human approval for `seerr_request_create` and
  `seerr_request_modify` (bound to `SHA-256(toolName + canonicalArgs)` and
  consumed once), even if omitted from `policy.approve`.
- **SSRF, redirect, and token-redaction protection:** every `base_url` blocks
  embedded credentials, query/fragment/path traversal, metadata/link-local/
  reserved IPs (literal and DNS-resolved), plaintext `http://` to public IPs,
  and all `3xx` redirects. API tokens (`X-Plex-Token`, `X-Api-Key`, Tautulli
  `apikey`), JWTs, URL credentials, and host paths are scrubbed from all
  responses and error messages.
- **Bounded untrusted data framing:** read-only responses are capped at 1 MiB on
  the wire and formatted inside `<external_data source="..." untrusted="true">`
  bounded to `max_output_chars`. Run `agent doctor` to verify subsystem URL and
  Varlock token configuration without making network calls.

## Notification-proxy ingress, dead-man switch & Pushover migration

When running `agent` as a Pushover replacement in the containerized household
deployment, keep internal monitors off the public internet, isolate every
household member's tokens and state, validate configuration with `agent doctor`,
and run an independent zero-LLM dead-man switch so a host, network, or LLM
outage still pages the operator.

### 1. Internal Docker / Tailnet ingress (zero public exposure)

[docker-compose.example.yaml](../docker-compose.example.yaml) attaches each
member container to its own internal-only Docker bridge network
(`notify_member_a` / `notify_member_b`, `internal: true`) alongside its
dedicated `edge_member_*` bridge. Self-hosted LAN and Compose services (Uptime
Kuma, Proxmox/backup runners, Home Assistant) on `notify_member_a` POST directly
to Member A's internal hostname with zero public exposure and zero visibility
into Member B's container:

- Gotify: `http://agent-member-a:8766/gotify/message` (`X-Gotify-Key: <token>`)
- ntfy: `http://agent-member-a:8766/ntfy/<topic>`
  (`Authorization: Bearer <token>`)
- Pushover: `http://agent-member-a:8766/pushover/1/messages.json`

For LAN hosts outside the Compose stack, bind port `8766` only to host loopback
(`127.0.0.1:8766:8766`) or your host's Tailscale IP and publish it privately via
`tailscale serve --bg --https=8766 http://127.0.0.1:8766`.

### 2. Optional path-scoped, rate-limited Traefik webhook router (excluding `/mcp`)

If an external SaaS monitor (for example hosted Healthchecks.io or an external
uptime probe for `acme.example.com`) must push webhooks through Cloudflare
Tunnel + Traefik, uncomment the narrow `agent-member-a-webhooks` router in
[docker-compose.example.yaml](../docker-compose.example.yaml):

```yaml
traefik.http.routers.agent-member-a-webhooks.rule:
  "Host(`alerts-a.${PUBLIC_DOMAIN:-example.com}`) && (Path(`/gotify/message`) ||
  PathPrefix(`/ntfy/`) || Path(`/pushover/1/messages.json`))"
traefik.http.routers.agent-member-a-webhooks.entrypoints: "web"
traefik.http.routers.agent-member-a-webhooks.priority: "100"
traefik.http.routers.agent-member-a-webhooks.middlewares: "agent-webhook-ratelimit"
traefik.http.routers.agent-member-a-webhooks.service: "agent-member-a-inbox"
traefik.http.middlewares.agent-webhook-ratelimit.ratelimit.average: "30"
traefik.http.middlewares.agent-webhook-ratelimit.ratelimit.burst: "60"
traefik.http.middlewares.agent-webhook-ratelimit.ratelimit.period: "1m"
traefik.http.services.agent-member-a-inbox.loadbalancer.server.port: "8766"
```

- **Explicitly excludes `/mcp` and `/v1/events`:** Traefik matches only the
  three adapter paths on `alerts-a.example.com` and returns `404` for `/mcp`,
  `/v1/events`, and all other routes.
- **Keep `inbox.allow_query_token: false`:** forces header/body authentication
  (`X-Gotify-Key`, `Authorization: Bearer`) so secrets never appear in
  reverse-proxy or tunnel URL logs.

### 3. Per-member household isolation & `trust_profile: restricted`

Never share `AGENT_INBOX_TOKENS` or `.state/app.sqlite` across household
members. Each member container (`agent-member-a`, `agent-member-b`) receives its
own `MEMBER_*_INBOX_TOKENS` environment variable, its own `.state/` volume
(`agent_member_a_state` / `agent_member_b_state`), and its own
`deploy/member-*/agent.local.yaml`.

Mark untrusted external SaaS webhook sources with `trust_profile: restricted` in
`deploy/member-a/agent.local.yaml`:

```yaml
inbox:
  enabled: true
  bind: 0.0.0.0
  port: 8766
  adapters:
    gotify: true
    ntfy: true
    pushover: false
  allow_query_token: false
  sources:
    uptime-kuma:
      mode: immediate
      min_urgency: normal
      cooldown_seconds: 300
      flap_debounce_seconds: 90
      trust_profile: restricted
    healthchecks:
      mode: immediate
      min_urgency: normal
      trust_profile: restricted
    backups:
      mode: digest
      trust_profile: restricted
  budget:
    max_per_source_per_hour: 6
    max_total_per_day: 30
    fail_open_high_urgency: true
```

Run `agent doctor --offline` after any notification-proxy change:

```sh
docker compose -f docker-compose.example.yaml exec agent-member-a \
  agent doctor --offline
```

`agent doctor` validates `AGENT_INBOX_TOKENS` (fail-closed) and warns when:

- `inbox.allow_query_token: true` is paired with a non-loopback `inbox.bind`,
- `inbox.budget.fail_open_high_urgency: true` is set with no enabled outbound
  channel (`unharness`, `telegram`, or `tell`), or
- webhook adapters are enabled with non-restricted (`standard`) inbox client
  trust profiles.

### 4. Zero-LLM dead-man switch (independent alert channel)

`agent` must never be the sole monitor of its own availability. If the container
host crashes, home internet drops, or the LLM provider has an outage, an
external dead-man switch must still page you over an independent channel (direct
Pushover, email, or SMS) with zero LLM involvement.

**Option A — Compose sidecar (`--profile deadman`):**

[docker-compose.example.yaml](../docker-compose.example.yaml) includes hardened
`deadman-member-a` and `deadman-member-b` sidecars (`read_only: true`,
`cap_drop: ALL`) on each member's isolated `edge_member_*` network. Each checks
its member's `http://agent-member-*:4174/healthz` every 60 seconds and pings an
independent external Healthchecks.io monitor URL (`MEMBER_A_DEADMAN_PING_URL` /
`MEMBER_B_DEADMAN_PING_URL`):

```sh
MEMBER_A_DEADMAN_PING_URL="https://hc-ping.com/00000000-0000-0000-0000-000000000001" \
MEMBER_B_DEADMAN_PING_URL="https://hc-ping.com/00000000-0000-0000-0000-000000000002" \
  docker compose -f docker-compose.example.yaml --profile deadman up -d
```

**Option B — Host `cron` / `systemd` timer:**

```cron
* * * * * curl -fsS --max-time 5 http://127.0.0.1:4174/healthz >/dev/null && curl -fsS --max-time 10 https://hc-ping.com/00000000-0000-0000-0000-000000000000 >/dev/null
```

Configure the Healthchecks.io check with a 2–5 minute period + grace window and
route its failure notification **directly** to Pushover, email, or SMS — never
back into `agent`.

### 5. Phased Pushover migration checklist

Migrate gradually so noisy sources prove out your routing rules before touching
higher-signal alerts:

1. **Phase 1 — Noisy sources first (2–3 low-risk producers):**
   - Point 2–3 chatty Pushover sources (for example nightly backup summaries,
     media/download stack notifications, or flapping LAN monitors) at
     `http://agent-member-a:8766/gotify/message` or `/ntfy/<topic>`.
   - Keep `inbox.digest.enabled: true` and verify cooldowns, flap debounce,
     quiet hours, and `notifications.md` volume-control feedback over 3–7 days.
2. **Phase 2 — Medium & higher-signal service alerts:**
   - Migrate service health monitors (Uptime Kuma app checks, CI/homelab job
     failures) with per-source `inbox.sources.<client>` rules, `min_urgency`,
     and `trust_profile: restricted` on external SaaS webhooks.
   - Verify `agent doctor --offline` passes with zero errors and no unintended
     `inbox:*` warnings, and confirm `fail_open_high_urgency` delivers directly
     to Unharness/Telegram when the hourly/daily LLM wake budget is exhausted.
3. **Phase 3 — Keep critical infrastructure out-of-band (never migrate):**
   - Leave critical host/UPS power-loss alerts, hypervisor/NAS hardware faults,
     router/WAN outage monitors, and the `/healthz` dead-man switch on an
     independent Pushover/email/SMS path that bypasses `agent` completely.

## Personal GitHub integration

Connect a containerized `agent` directly to personal GitHub repositories 24/7
without relying on a workstation relay — supporting read-only inspection of
repositories, issues, pull requests, CI checks/workflow runs, and notifications,
plus optional Tier-2 approval-gated writes.

1. Create a **fine-grained personal access token** scoped strictly to your
   personal account/repositories:
   - Read-only permissions: `Metadata: Read`, `Issues: Read`,
     `Pull requests: Read`, `Actions: Read`, `Checks: Read`, and
     `Notifications: Read` (classic PAT `notifications` scope if needed for
     `/notifications`).
   - Only grant `Issues: Read and write` / `Pull requests: Read and write` if
     you also intend to enable `github.allow_mutations: true`.

2. Store the token in gitignored `.env.local` (or pass it as a container
   environment variable; `.env.schema` marks `GITHUB_TOKEN` sensitive and
   fail-closed by default):

```dotenv
GITHUB_TOKEN=github_pat_...
```

3. Enable the integration with an explicit owner/repo allowlist in
   `deploy/member-a/agent.local.yaml` (or host `agent.local.yaml`):

```yaml
extensions:
  github:
    enabled: true
    # Fail-closed: at least one owner or owner/repo entry is required.
    allowed_owners:
      - example-user
    allowed_repos:
      - example-org/personal-project
    # Keep false for strictly read-only inspection; set true to expose Tier-2 approval-gated writes:
    allow_mutations: false
    # Optional overrides (defaults shown):
    api_base_url: https://api.github.com
    token_env: GITHUB_TOKEN
    timeout_ms: 15000
    max_output_chars: 12000
```

Security & guardrails:

- **Fail-closed scoping:** disabled by default (`github.enabled: false`),
  requires `https://` `api_base_url` with no embedded credentials or redirects,
  and refuses startup or tool execution without an explicit `allowed_owners` /
  `allowed_repos` allowlist. Out-of-scope repositories and notifications are
  filtered out or rejected before returning data.
- **Tier-2 approval & cross-host warnings:** when
  `github.allow_mutations: true`, `github_comment_create`,
  `github_issue_create`, `github_issue_edit`, `github_pr_create`,
  `github_pr_edit`, `github_labels_add`, and `github_reaction_add` are
  unconditionally enforced as Tier-2 approvals in `PolicyGate`
  (`SHA-256(toolName + canonicalArgs)`), fail closed on out-of-scope repos
  before prompting, and attach `CROSS-HOST WARNING` banners if triggered during
  a turn originating from another host (such as `work-a`).
- **Secret redaction & untrusted framing:** GitHub tokens (`ghp_*`,
  `github_pat_*`, `Bearer ...`, and the active token value) are redacted from
  errors, logs, and tool outputs. Read-only responses are bounded by
  `max_output_chars` and wrapped in
  `<external_data source="github" ... untrusted="true">`.
- **Diagnostics:** run `agent doctor --offline` (or `task doctor`) to verify
  scope allowlists and `GITHUB_TOKEN` configuration without making network
  calls.

## Miniflux & Linkding reading-list integration

`agent` includes a `reading` tool group for self-hosted
[Miniflux](https://miniflux.app/) RSS feeds (`miniflux_entries`,
`miniflux_feeds` — strictly read-only) and [Linkding](https://linkding.link/)
bookmarks (`linkding_bookmarks`, `linkding_tags`, `linkding_bookmark_get` —
read-only by default, with optional Tier-2 approval-gated bookmark writes) so
the assistant can summarize unread articles, search saved references by keyword
or tag, compile daily digests, and optionally organize bookmarks.

1. **Create API tokens** in Miniflux (Settings → API Keys) and/or Linkding
   (Settings → Integrations → REST API) and store them in gitignored
   `.env.local` (or pass them as container environment variables; Varlock marks
   both variables sensitive and fail-closed in `.env.schema`):

   ```dotenv
   MINIFLUX_API_TOKEN=<miniflux-api-key>
   LINKDING_API_TOKEN=<linkding-api-token>
   ```

2. **Enable one or both services in `agent.local.yaml`** (each is independent
   and disabled by default):

   ```yaml
   extensions:
     miniflux:
       enabled: true
       base_url: https://miniflux.example.ts.net
       # Set true only for private Docker/LAN/tailnet http:// URLs:
       allow_insecure_local: false
       token_env: MINIFLUX_API_TOKEN
       timeout_ms: 10000
       max_output_chars: 10000

     linkding:
       enabled: true
       base_url: https://linkding.example.ts.net
       allow_insecure_local: false
       # Opt in to Tier-2 approval-gated bookmark writes (default false):
       allow_mutations: false
       token_env: LINKDING_API_TOKEN
       timeout_ms: 10000
       max_output_chars: 10000
   ```

Security & guardrails:

- **Read-only by default, fail-closed opt-in writes for Linkding:** Miniflux
  issues only `GET` requests (`/v1/entries`, `/v1/feeds/{id}/entries`,
  `/v1/feeds`). Linkding defaults to read-only (`linkding_bookmarks`,
  `linkding_tags`, `linkding_bookmark_get`). Only when
  `linkding.allow_mutations: true` is explicitly set are
  `linkding_bookmark_create`, `linkding_bookmark_update`,
  `linkding_bookmark_archive`, and `linkding_bookmarks_batch_update` (capped at
  25 bookmarks per call) registered, and every write remains Tier-2
  approval-gated in `PolicyGate` and `policy.approve`. Permanent `DELETE` is
  omitted (prefer non-destructive archive).
- **SSRF & token protection:** `base_url` rejects embedded credentials, query or
  fragment strings, path traversal, cloud metadata/link-local/multicast IPs
  (both literal and DNS-resolved), plaintext `http://` to public IPs, and all
  `3xx` redirects (preventing `X-Auth-Token` or `Authorization: Token` header
  forwarding). API tokens, auth headers, JWTs, URL credentials, and sensitive
  query parameters are redacted from all outputs and error messages.
- **Untrusted external data & bounded output:** Miniflux HTML content is
  stripped of `<script>`/`<style>` blocks and tags into bounded plain-text
  excerpts; all payloads are validated with Zod, truncated within
  `max_output_chars`, and wrapped in
  `<external_data source="miniflux|linkding" ... untrusted="true">` with JSON
  angle brackets escaped to prevent tag breakout.
- **Diagnostics:** run `agent doctor --offline` (or `task doctor`) to verify
  `base_url` and token environment variables without making network calls.

## Compute Sidecar (Sandboxed Code Execution)

Give the assistant a real Python and shell runtime for data analysis, charts,
PDFs, and arithmetic verification without giving the `agent` container a shell,
a container runtime, or any way to start containers (`docs/harness-2027.md`
§10.2).

- **Separate long-lived MCP sidecar:** built from
  [Dockerfile.sandbox](../Dockerfile.sandbox) (`oven/bun:1.4.5-slim` + Python 3
  - DuckDB + matplotlib/numpy/pandas/Pillow/pypdf + `poppler-utils` +
    `tesseract-ocr` + `bubblewrap`), running as dedicated unprivileged user
    `sandbox` (UID `10001`).
- **Zero outbound network, zero mounts, zero secrets:** attached solely to an
  `internal: true` Docker network (`sandbox`), with `read_only: true`,
  `cap_drop: [ALL]`, `no-new-privileges: true`, `pids_limit`, `mem_limit`,
  `cpus`, and a bounded `tmpfs` scratch mount (`/sandbox/work`). Enable
  `runtime: runsc` on hosts with gVisor installed.
- **Fail-closed per-request isolation:** every `run_script` call gets a fresh
  `0700` working directory (`inputs/`, `outputs/`, `tmp/`), a stripped
  environment, POSIX `ulimit` + process-group watchdog enforcement for CPU,
  memory, processes, wall-clock time, and scratch bytes, and a mandatory Linux
  per-request inner sandbox (`bubblewrap` where unprivileged user namespaces are
  permitted, or Linux Landlock LSM inside hardened `cap_drop: ALL` /
  `no-new-privileges: true` containers). If no per-request inner sandbox can
  start, the sidecar refuses to run requests and `check_isolation` reports
  `inner_sandbox` as failed.
- **Artifact-handle data plane:** inputs are accepted strictly as
  `artifact://<id>` handles (raw inline data and host paths are rejected), and
  files written to `$SANDBOX_OUTPUT_DIR` (`outputs/`) return as artifacts
  carrying the lattice join of the input labels so raw dataset rows never enter
  model context.

### Hardened Compose example

```yaml
services:
  agent:
    image: personal-agent:local
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    networks:
      - edge
      - sandbox

  compute-sandbox:
    image: personal-agent-sandbox:local
    build:
      context: .
      dockerfile: Dockerfile.sandbox
    # Uncomment on hosts with gVisor installed:
    # runtime: runsc
    restart: unless-stopped
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    pids_limit: 64
    mem_limit: 768m
    cpus: "1.0"
    tmpfs:
      - /sandbox/work:size=128m,nosuid,nodev,uid=10001,gid=10001,mode=0700
    environment:
      SANDBOX_BIND: "0.0.0.0"
      SANDBOX_PORT: "8780"
      SANDBOX_SCRATCH_DIR: "/sandbox/work"
      SANDBOX_CPU_SECONDS: "15"
      SANDBOX_MEMORY_MB: "512"
      SANDBOX_MAX_PROCESSES: "32"
      SANDBOX_TIMEOUT_MS: "30000"
      SANDBOX_SCRATCH_MB: "64"
    networks:
      - sandbox

networks:
  edge:
    driver: bridge
  sandbox:
    driver: bridge
    internal: true
```

Wire the sidecar in `agent.local.yaml` like any other HTTP MCP server (no second
code path in the agent):

```yaml
extensions:
  sandbox:
    type: mcp_remote
    enabled: true
    transport: http
    host: local
    sandbox: true
    url: http://compute-sandbox:8780/mcp
    allow_insecure_local: true
    allow_tools:
      - run_script
      - check_isolation
    auto_allow_tools:
      - run_script
      - check_isolation
    timeout_ms: 35000
```

### Local verification on internal-only networks

Never run `compute-sandbox` on Docker's default `bridge` network or publish it
with `-p 127.0.0.1:8780:8780`: the default bridge provides outbound internet
egress, which violates the zero-egress invariant and fails `check_isolation`.
Always run the sidecar on an `internal: true` Compose network alongside `agent`
(or probe it from inside the Compose network):

```sh
# Build compute-sandbox and browser-egress-proxy, pull the pinned Playwright MCP image,
# start the compose sidecars, and run real doctor + isolation + redirect probes from
# inside the internal Docker networks:
task ci:sidecars
```

`task doctor` fails `sandbox:<name>` if outbound TCP egress succeeds, any agent
state/config path is accessible, any secret environment variable is present, the
sidecar runs as root, a container runtime socket is visible, or the per-request
inner sandbox (`bubblewrap` or Linux Landlock LSM) cannot start.

## Browser verification sidecar (Playwright MCP + deny-private egress proxy)

JavaScript-rendered page inspection and screenshot verification run in a pinned
Playwright MCP sidecar (`mcr.microsoft.com/playwright/mcp:v0.0.68`) behind a
dedicated deny-private forward proxy (`Dockerfile.egress-proxy`), as specified
in `docs/harness-2027.md` §10.3. The agent never embeds a browser launcher and
never touches the operator's personal browser profile.

Because Playwright MCP states that it is not a security boundary, isolation is
enforced by the deployment topology and the agent's policy gate:

- **Two-network boundary:** `playwright-browser` attaches **only** to
  `browser_internal` (`internal: true`, zero direct internet route). Its only
  outbound path is `browser-egress-proxy:3128` via `--proxy-server` (with
  `NO_PROXY=""`). `browser-egress-proxy` is dual-homed on `browser_internal` and
  `browser_egress`.
- **Deny-private egress proxy (`src/browser/egress-proxy.ts`):** resolves DNS
  itself, connects directly to the validated IP (preventing DNS rebinding), and
  refuses loopback (`127.0.0.0/8`, `::1`), RFC 1918 (`10/8`, `172.16/12`,
  `192.168/16`), link-local and cloud metadata (`169.254/16`, `fe80::/10`,
  `*.internal`), CGNAT and Tailscale (`100.64/10`, `fc00::/7`, `*.ts.net`),
  IPv4-mapped IPv6 (`::ffff:0:0/96`), IPv4-compatible IPv6 (`::/96`),
  documentation and test ranges (`192.0.2.0/24`, `198.51.100.0/24`,
  `203.0.113.0/24`, `2001:db8::/32`, `3fff::/20`), `.local`, and single-label
  internal service names on **every hop including HTTP 3xx redirects**.
- **Fresh isolated context per navigation:** Playwright MCP runs `--headless`
  and `--isolated` (in-memory profile, never persisted to disk), and the agent's
  `HttpMcpClient` terminates the prior MCP session before each
  `browser_navigate` call so pages never share cookies or storage across
  navigations.
- **Strict tool surface:** `McpServerConfigSchema` and `PolicyGate` allow only
  `browser_navigate`, `browser_snapshot`, `browser_take_screenshot`, and
  `browser_wait_for` on `browser: true` servers. Script evaluation
  (`browser_evaluate`, `browser_run_code`), file upload, network inspection,
  cookie/storage, and form-filling tools stay denied by name.
- **Information-flow labels & artifact handles:** every browser result is
  labeled `untrusted` and `public`, persisted as an `artifact://<id>` handle
  (screenshots as `image/*`, page snapshots/extracts as `text/plain`), and every
  browser call is an `egress` sink under `PolicyGate` Rule-of-Two (escalated in
  untrusted contexts; hard-denied in restricted contexts).

### Docker Compose example

```yaml
services:
  browser-egress-proxy:
    image: personal-agent-browser-proxy:local
    build:
      context: .
      dockerfile: Dockerfile.egress-proxy
    restart: unless-stopped
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    pids_limit: 64
    mem_limit: 256m
    cpus: "0.5"
    environment:
      EGRESS_PROXY_BIND: "0.0.0.0"
      EGRESS_PROXY_PORT: "3128"
    networks:
      - browser_internal
      - browser_egress

  playwright-browser:
    image: mcr.microsoft.com/playwright/mcp:v0.0.68
    restart: unless-stopped
    init: true
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    pids_limit: 256
    mem_limit: 1536m
    cpus: "1.5"
    shm_size: 512m
    tmpfs:
      - /tmp:size=256m,nosuid,nodev
    entrypoint:
      - node
    command:
      - /app/cli.js
      - --headless
      - --browser
      - chromium
      - --no-sandbox
      - --isolated
      - --proxy-server
      - http://browser-egress-proxy:3128
      - --host
      - 0.0.0.0
      - --port
      - "8931"
      - --allowed-hosts
      - playwright-browser:8931,localhost:8931,127.0.0.1:8931
    environment:
      HOME: "/tmp"
      XDG_CONFIG_HOME: "/tmp/.config"
      XDG_CACHE_HOME: "/tmp/.cache"
      HTTP_PROXY: "http://browser-egress-proxy:3128"
      HTTPS_PROXY: "http://browser-egress-proxy:3128"
      NO_PROXY: ""
    depends_on:
      - browser-egress-proxy
    networks:
      - browser_internal

networks:
  browser_internal:
    driver: bridge
    internal: true
  browser_egress:
    driver: bridge
```

Wire the sidecar in `agent.local.yaml`:

```yaml
extensions:
  browser:
    type: mcp_remote
    enabled: true
    transport: http
    host: local
    browser: true
    url: http://playwright-browser:8931/mcp
    allow_insecure_local: true
    allow_tools:
      - browser_navigate
      - browser_snapshot
      - browser_take_screenshot
      - browser_wait_for
    timeout_ms: 30000
```

Verify the deny-private egress block from inside the running sidecar with
`task doctor`:

```sh
# Probes browser_navigate against loopback, metadata, CGNAT, probe.local,
# IPv4-compatible IPv6 (::127.0.0.1), and documentation/test ranges
task doctor
```

`task doctor` fails `browser:<name>` if any private target is reachable from
inside the Playwright MCP sidecar or if any tool outside `browser_navigate`,
`browser_snapshot`, `browser_take_screenshot`, and `browser_wait_for` is
allowlisted.

## Day-2 operations

```sh
# Mint a single-use 90s Unharness pairing link for Member A
docker compose -f docker-compose.example.yaml exec agent-member-a \
  agent pair

# Run offline configuration and permission checks inside the container
docker compose -f docker-compose.example.yaml exec agent-member-a \
  agent doctor --offline

# Trigger an on-demand Watch pull dry-run over PQ SSH
docker compose -f docker-compose.example.yaml exec agent-member-a \
  agent watch-pull --dry-run

# Selectively import curated memory & MCP OAuth credentials (dry-run first)
docker compose -f docker-compose.example.yaml exec -T agent-member-a \
  agent migrate-state import --input - --dry-run < /tmp/agent-state-bundle.json

# Permanently clear conversation history (stop daemon first; preserves paired devices & memory)
docker compose -f docker-compose.example.yaml stop agent-member-a
docker compose -f docker-compose.example.yaml run --rm agent-member-a \
  agent reset-history --confirm
docker compose -f docker-compose.example.yaml start agent-member-a

# Gracefully drain in-flight turns and restart
docker compose -f docker-compose.example.yaml restart agent-member-a
```
