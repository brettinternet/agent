import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_V2_MAPPING_DOC } from "./config.ts";
import { runDoctorChecks } from "./doctor.ts";
import { openMcpAuthStore } from "./mcp/auth.ts";
import { startSandboxServer } from "./sandbox/server.ts";

describe("doctor health checks", () => {
  it("fails closed on v1 config with mapping doc reference and validates a migrated v2 config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-v2-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "model:\n  provider: faux\n");
      const v1Checks = await runDoctorChecks({ rootDir: dir, offline: true, env: {} });
      expect(v1Checks).toHaveLength(1);
      expect(v1Checks[0]?.name).toBe("config");
      expect(v1Checks[0]?.status).toBe("fail");
      expect(v1Checks[0]?.detail).toContain(CONFIG_V2_MAPPING_DOC);

      // Migrate to v2
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: openrouter",
          "    id: anthropic/claude-sonnet-4.6",
          "    thinking: low",
          "budgets:",
          "  daily_usd: 5.0",
          "context:",
          "  idle_rollover_minutes: 240",
          "policy:",
          "  labels:",
          "    mode: shadow",
          "channels:",
          "  tell:",
          "    enabled: false",
          "extensions:",
          "  memory:",
          "    core_files: [profile.md]",
        ].join("\n"),
      );
      await writeFile(join(dir, "agent.local.yaml"), "schema_version: 2\n");
      const envPath = join(dir, ".env.local");
      await writeFile(envPath, "");
      await chmod(envPath, 0o600);

      const v2Checks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        platform: "linux",
        env: { OPENROUTER_API_KEY: "test-placeholder" },
      });
      const byName = new Map(v2Checks.map((c) => [c.name, c]));
      expect(v2Checks.filter((c) => c.status === "fail")).toHaveLength(0);
      expect(byName.get("config")?.status).toBe("pass");
      expect(byName.get("model")?.status).toBe("pass");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("flags provider key mismatch, malformed telegram config, short ingest token, and loose .env.local perms", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-fail-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: faux\n",
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: openrouter",
          "    id: google/gemini-4-neon",
          "channels:",
          "  telegram:",
          "    enabled: true",
          "extensions:",
          "  watch:",
          "    ingest_enabled: true",
          "supervision:",
          "  autopilot:",
          "    rules:",
          "      - { id: tests, effect: allow, command_prefix: [bun test] }",
          "      - { id: anything-on-a, effect: allow, machines: [work-a] }",
        ].join("\n"),
      );
      const envPath = join(dir, ".env.local");
      await writeFile(envPath, "");
      await chmod(envPath, 0o644);

      const checks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        env: {
          TELEGRAM_BOT_TOKEN: "not-a-valid-token",
          WATCH_INGEST_TOKEN: "short",
        },
      });

      const byName = new Map(checks.map((c) => [c.name, c]));
      expect(byName.get("env")?.status).toBe("fail");
      expect(byName.get("model")?.status).toBe("fail");
      expect(byName.get("telegram")?.status).toBe("fail");
      expect(byName.get("watch:ingest")?.status).toBe("fail");
      expect(byName.get("supervision:autopilot")).toEqual({
        name: "supervision:autopilot",
        status: "warn",
        detail:
          "allow rule(s) anything-on-a constrain none of tool, command_prefix, or path_within",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes cleanly when provider, telegram, and watch ingest are validly configured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-pass-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: faux\n",
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: openrouter",
          "    id: google/gemini-4-neon",
          "    thinking: medium",
          "channels:",
          "  telegram:",
          "    enabled: true",
          "  tell:",
          "    enabled: false",
          "extensions:",
          "  watch:",
          "    ingest_enabled: true",
          "    pull_sources:",
          "      - host: box1",
          "        ssh: box1",
          "        path: ~/dev/watch",
        ].join("\n"),
      );
      const envPath = join(dir, ".env.local");
      await writeFile(envPath, "");
      await chmod(envPath, 0o600);

      const checks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        env: {
          OPENROUTER_API_KEY: "test-placeholder",
          TELEGRAM_BOT_TOKEN: `123456:${"x".repeat(12)}`,
          TELEGRAM_ALLOWED_USERS: "987654321",
          WATCH_INGEST_TOKEN: "x".repeat(24),
        },
      });

      const byName = new Map(checks.map((c) => [c.name, c]));
      expect(byName.get("config")?.status).toBe("pass");
      expect(byName.get("env")?.status).toBe("pass");
      expect(byName.get("model")?.status).toBe("pass");
      expect(byName.get("telegram")?.status).toBe("pass");
      expect(byName.get("watch:ingest")?.status).toBe("pass");
      expect(byName.get("watch:pull")?.status).toBe("pass");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports authenticated HTTP MCP server readiness without leaking secret values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-mcp-"));
    try {
      const stateDir = join(dir, ".state");
      await mkdir(stateDir, { mode: 0o700 });
      const authStore = openMcpAuthStore(stateDir);
      await authStore.set("oauth_valid", {
        type: "oauth",
        accessToken: "super-secret-oauth-token",
        refreshToken: "super-secret-refresh-token",
        expiresAt: Date.now() + 60 * 60_000,
        clientId: "cid",
        tokenEndpoint: "https://auth.example.com/token",
        updatedAt: Date.now(),
      });
      await authStore.set("oauth_expired", {
        type: "oauth",
        accessToken: "expired-secret-token",
        refreshToken: "refresh-token-present",
        expiresAt: Date.now() - 60_000,
        clientId: "cid",
        tokenEndpoint: "https://auth.example.com/token",
        updatedAt: Date.now(),
      });
      await authStore.close();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: faux\n",
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "channels:",
          "  tell:",
          "    enabled: false",
          "extensions:",
          "  oauth_valid:",
          "    type: mcp_remote",
          "    enabled: true",
          "    url: https://mcp.example.com/mcp",
          "    auth:",
          "      type: oauth",
          "    allow_tools: [get_accounts]",
          "  oauth_expired:",
          "    type: mcp_remote",
          "    enabled: true",
          "    url: https://mcp.example.com/mcp",
          "    auth:",
          "      type: oauth",
          "    allow_tools: [get_accounts]",
          "  oauth_missing:",
          "    type: mcp_remote",
          "    enabled: true",
          "    url: https://mcp.example.com/mcp",
          "    auth:",
          "      type: oauth",
          "    allow_tools: [get_accounts]",
          "  bearer_env:",
          "    type: mcp_remote",
          "    enabled: true",
          "    url: https://api.example.com/mcp",
          "    auth:",
          "      type: bearer",
          "      token_env: PRIVATE_API_TOKEN",
          "    allow_tools: [search]",
        ].join("\n"),
      );
      const envPath = join(dir, ".env.local");
      await writeFile(envPath, "");
      await chmod(envPath, 0o600);

      const checks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        env: { PRIVATE_API_TOKEN: "super-secret-bearer-token" },
      });

      const byName = new Map(checks.map((c) => [c.name, c]));
      expect(byName.get("mcp:oauth_valid")?.status).toBe("pass");
      expect(byName.get("mcp:oauth_expired")?.status).toBe("warn");
      expect(byName.get("mcp:oauth_missing")?.status).toBe("fail");
      expect(byName.get("mcp:bearer_env")?.status).toBe("pass");

      const serialized = JSON.stringify(checks);
      expect(serialized).not.toContain("super-secret-oauth-token");
      expect(serialized).not.toContain("super-secret-refresh-token");
      expect(serialized).not.toContain("super-secret-bearer-token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports per-host trust profiles in hosts:trust, watch:pull, and MCP checks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-trust-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: faux\n",
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  hosts:",
          "    work-phi:",
          "      trust_profile: restricted",
          "channels:",
          "  tell:",
          "    enabled: false",
          "extensions:",
          "  watch:",
          "    ingest_enabled: true",
          "    pull_sources:",
          "      - host: work-a",
          "        ssh: work-a",
          "        path: ~/dev/watch",
          "      - host: work-phi",
          "        ssh: work-phi",
          "        path: ~/dev/watch",
          "  work_phi:",
          "    type: mcp_remote",
          "    enabled: true",
          "    host: work-phi",
          "    command: [sh]",
          "    allow_tools: [watch_status, draft_send]",
          "    approve_tools: [draft_send]",
        ].join("\n"),
      );
      const envPath = join(dir, ".env.local");
      await writeFile(envPath, "");
      await chmod(envPath, 0o600);

      const checks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        env: { WATCH_INGEST_TOKEN: "x".repeat(24) },
      });

      const byName = new Map(checks.map((c) => [c.name, c]));
      expect(byName.get("hosts:trust")?.status).toBe("pass");
      expect(byName.get("hosts:trust")?.detail).toContain("work-a=standard");
      expect(byName.get("hosts:trust")?.detail).toContain("work-phi=restricted");
      expect(byName.get("watch:pull")?.detail).toContain("work-phi [restricted]");
      expect(byName.get("mcp:work_phi")?.detail).toContain("trust=restricted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("succeeds cleanly on non-Darwin with extensions.macos.* auto-disabled and validates Unharness static_dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-linux-"));
    try {
      const pwaDir = join(dir, "pwa-dist");
      await mkdir(pwaDir, { mode: 0o755 });
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: openrouter",
          "channels:",
          "  tell:",
          "    enabled: false",
          "extensions:",
          "  macos:",
          "    calendar: true",
          "    reminders: true",
          "    imessage_read: true",
        ].join("\n"),
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: openrouter\n",
      );
      const envPath = join(dir, ".env.local");
      await writeFile(envPath, "");
      await chmod(envPath, 0o600);

      const checks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {
          OPENROUTER_API_KEY: "test-placeholder",
          UNHARNESS_ENABLED: "true",
          UNHARNESS_BIND: "0.0.0.0",
          UNHARNESS_PORT: "4174",
          UNHARNESS_PUBLIC_URL: "https://agent-a.example.com",
          UNHARNESS_WEB_DIST_DIR: pwaDir,
        },
      });

      const byName = new Map(checks.map((c) => [c.name, c]));
      expect(checks.filter((c) => c.status === "fail")).toHaveLength(0);
      expect(byName.get("macos")?.status).toBe("info");
      expect(byName.get("macos")?.detail).toContain("linux");
      expect(byName.has("macos:imessage")).toBe(false);
      expect(byName.get("service")?.status).toBe("info");
      expect(byName.get("service")?.detail).toContain("linux");
      expect(byName.get("unharness")?.status).toBe("pass");
      expect(byName.get("unharness")?.detail).toContain("origin=https://agent-a.example.com");

      // Missing UNHARNESS_WEB_DIST_DIR fails closed in doctor.
      const missingPwaChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {
          OPENROUTER_API_KEY: "test-placeholder",
          UNHARNESS_ENABLED: "true",
          UNHARNESS_WEB_DIST_DIR: join(dir, "does-not-exist"),
        },
      });
      const missingByName = new Map(missingPwaChecks.map((c) => [c.name, c]));
      expect(missingByName.get("unharness")?.status).toBe("fail");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates inbox notification-proxy config, warnings, and fail-closed token requirements", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-inbox-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: faux\n",
      );
      const envPath = join(dir, ".env.local");
      await writeFile(envPath, "");
      await chmod(envPath, 0o600);

      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "channels:",
          "  telegram:",
          "    enabled: false",
          "  tell:",
          "    enabled: false",
          "  unharness:",
          "    enabled: false",
          "inbox:",
          "  enabled: true",
          "  bind: 0.0.0.0",
          "  port: 8766",
          "  adapters:",
          "    gotify: true",
          "    ntfy: true",
          "  allow_query_token: true",
          "  budget:",
          "    fail_open_high_urgency: true",
          "  sources:",
          "    healthchecks:",
          "      mode: immediate",
          "      trust_profile: standard",
        ].join("\n"),
      );

      const riskyChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {},
      });
      const riskyByName = new Map(riskyChecks.map((c) => [c.name, c]));
      expect(riskyByName.get("inbox")?.status).toBe("fail");
      expect(riskyByName.get("inbox")?.detail).toContain("AGENT_INBOX_TOKENS");
      expect(riskyByName.get("inbox:query_token")?.status).toBe("warn");
      expect(riskyByName.get("inbox:fail_open")?.status).toBe("warn");
      expect(riskyByName.get("inbox:trust")?.status).toBe("warn");
      expect(riskyByName.get("inbox:trust")?.detail).toContain("healthchecks");

      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  hosts:",
          "    uptime-kuma:",
          "      trust_profile: restricted",
          "channels:",
          "  telegram:",
          "    enabled: false",
          "  tell:",
          "    enabled: false",
          "  unharness:",
          "    enabled: true",
          "inbox:",
          "  enabled: true",
          "  bind: 0.0.0.0",
          "  port: 8766",
          "  adapters:",
          "    gotify: true",
          "    ntfy: true",
          "  allow_query_token: false",
          "  budget:",
          "    fail_open_high_urgency: true",
          "  sources:",
          "    healthchecks:",
          "      mode: immediate",
          "      trust_profile: restricted",
        ].join("\n"),
      );

      const secretTokenA = "synthetic-inbox-secret-token-a-0123456789";
      const secretTokenB = "synthetic-inbox-secret-token-b-9876543210";
      const safeChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {
          AGENT_INBOX_TOKENS: `healthchecks:${secretTokenA},uptime-kuma:${secretTokenB}`,
        },
      });
      const safeByName = new Map(safeChecks.map((c) => [c.name, c]));
      expect(safeByName.get("inbox")?.status).toBe("pass");
      expect(safeByName.get("inbox")?.detail).toContain("2 client(s)");
      expect(safeByName.get("inbox")?.detail).toContain("adapters=gotify,ntfy");
      expect(safeByName.has("inbox:query_token")).toBe(false);
      expect(safeByName.has("inbox:fail_open")).toBe(false);
      expect(safeByName.get("inbox:trust")?.status).toBe("pass");

      const serialized = JSON.stringify(safeChecks);
      expect(serialized).not.toContain(secretTokenA);
      expect(serialized).not.toContain(secretTokenB);

      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "channels:",
          "  unharness:",
          "    enabled: true",
          "inbox:",
          "  enabled: true",
          "  bind: 127.0.0.1",
          "  adapters:",
          "    gotify: true",
          "  allow_query_token: true",
          "  sources:",
          "    legacy-client:",
          "      trust_profile: restricted",
        ].join("\n"),
      );

      const loopbackChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {
          AGENT_INBOX_TOKENS: `legacy-client:${secretTokenA}`,
        },
      });
      const loopbackByName = new Map(loopbackChecks.map((c) => [c.name, c]));
      expect(loopbackByName.get("inbox")?.status).toBe("pass");
      expect(loopbackByName.has("inbox:query_token")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports unharness:live_voice provider, enabled transports, and credential status", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-live-voice-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "channels:",
          "  unharness:",
          "    enabled: true",
          "    live_voice:",
          "      enabled: true",
          "      provider: openai",
          "      transports: [websocket, webrtc]",
          "      allow_webrtc: true",
        ].join("\n"),
      );

      const missingChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {},
      });
      const missingLv = missingChecks.find((c) => c.name === "unharness:live_voice");
      expect(missingLv?.status).toBe("warn");
      expect(missingLv?.detail).toContain("provider=openai");
      expect(missingLv?.detail).toContain("transports=websocket,webrtc");
      expect(missingLv?.detail).toContain("unresolved");

      const okChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: { LIVE_VOICE_API_KEY: "test-synthetic-live-voice-key" },
      });
      const okLv = okChecks.find((c) => c.name === "unharness:live_voice");
      expect(okLv?.status).toBe("pass");
      expect(okLv?.detail).toContain("provider=openai");
      expect(okLv?.detail).toContain("transports=websocket,webrtc");
      expect(okLv?.detail).toContain("credentials=resolved (LIVE_VOICE_API_KEY)");

      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "channels:",
          "  unharness:",
          "    live_voice:",
          "      provider: self_hosted",
          "      base_url: ws://127.0.0.1:8080/v1/realtime",
          "      transports: [websocket]",
          "      allow_webrtc: false",
        ].join("\n"),
      );
      const selfHostedChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {},
      });
      const shLv = selfHostedChecks.find((c) => c.name === "unharness:live_voice");
      expect(shLv?.status).toBe("pass");
      expect(shLv?.detail).toContain("provider=self_hosted");
      expect(shLv?.detail).toContain("transports=websocket");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("verifies compute sandbox sidecar isolation from inside the sidecar (egress, state mounts, env secrets)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-sandbox-"));
    const cleanSidecar = startSandboxServer({
      isolationOptions: {
        env: { PATH: "/usr/bin:/bin", SANDBOX_PORT: "8780" },
        uid: 10001,
        probeTcp: async () => ({ connected: false, reason: "ENETUNREACH" }),
        pathExists: () => false,
        probeInnerSandbox: () => ({
          ok: true,
          kind: "landlock",
          detail: "Linux Landlock LSM per-request sandbox active (landlock-abi=4)",
        }),
      },
    });
    const leakySidecar = startSandboxServer({
      isolationOptions: {
        env: { PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: "test-placeholder-never-leaked" },
        uid: 10001,
        probeTcp: async () => ({ connected: true, reason: "connected" }),
        pathExists: (p) => p === "/app/.state",
        probeInnerSandbox: () => ({
          ok: false,
          kind: "none",
          detail: "per-request sandbox cannot start (bwrap: EPERM; landlock: ENOSYS)",
        }),
      },
    });

    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: faux",
          "extensions:",
          "  compute:",
          "    type: mcp_remote",
          "    enabled: true",
          "    transport: http",
          "    host: local",
          "    sandbox: true",
          `    url: ${cleanSidecar.url}`,
          "    allow_insecure_local: true",
          "    allow_tools: [run_script, check_isolation]",
          "    auto_allow_tools: [run_script, check_isolation]",
          "  leaky:",
          "    type: mcp_remote",
          "    enabled: true",
          "    transport: http",
          "    host: local",
          "    sandbox: true",
          `    url: ${leakySidecar.url}`,
          "    allow_insecure_local: true",
          "    allow_tools: [run_script, check_isolation]",
          "    auto_allow_tools: [run_script, check_isolation]",
        ].join("\n"),
      );

      const checks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: false,
        env: {},
      });

      const byName = new Map(checks.map((c) => [c.name, c]));
      expect(byName.get("sandbox:compute")?.status).toBe("pass");
      expect(byName.get("sandbox:compute")?.detail).toContain("no egress");
      expect(byName.get("sandbox:compute")?.detail).toContain("no state mounts");
      expect(byName.get("sandbox:compute")?.detail).toContain("no env secrets");

      expect(byName.get("sandbox:leaky")?.status).toBe("fail");
      expect(byName.get("sandbox:leaky")?.detail).toContain("egress");
      expect(byName.get("sandbox:leaky")?.detail).toContain("state_mounts");
      expect(byName.get("sandbox:leaky")?.detail).toContain("env_secrets");
      expect(byName.get("sandbox:leaky")?.detail).toContain("inner_sandbox");
      expect(byName.get("sandbox:leaky")?.detail).not.toContain("test-placeholder-never-leaked");

      // Offline mode skips live sidecar probes cleanly.
      const offlineChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {},
      });
      const offlineByName = new Map(offlineChecks.map((c) => [c.name, c]));
      expect(offlineByName.get("sandbox:compute")?.status).toBe("info");
    } finally {
      cleanSidecar.stop();
      leakySidecar.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("verifies browser sidecar deny-private egress block from inside the sidecar", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-browser-"));

    const startMockBrowserSidecar = (blockPrivate: boolean) =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          if (req.method === "DELETE") return new Response(null, { status: 204 });
          const body = (await req.json()) as {
            id?: number;
            method: string;
            params?: { name?: string; arguments?: { url?: string } };
          };
          if (body.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (body.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {},
                  serverInfo: { name: "playwright-mcp", version: "0.0.68" },
                },
              },
              { headers: { "mcp-session-id": "doctor-pw-1" } },
            );
          }
          if (body.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  { name: "browser_navigate", inputSchema: { type: "object" } },
                  { name: "browser_snapshot", inputSchema: { type: "object" } },
                  { name: "browser_take_screenshot", inputSchema: { type: "object" } },
                ],
              },
            });
          }
          if (body.method === "tools/call" && body.params?.name === "browser_navigate") {
            const url = body.params.arguments?.url ?? "";
            if (blockPrivate) {
              return Response.json({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `Blocked by browser egress proxy: refused ${url}`,
                    },
                  ],
                },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                isError: false,
                content: [{ type: "text", text: `<html><body>200 OK from ${url}</body></html>` }],
              },
            });
          }
          return new Response("Not Found", { status: 404 });
        },
      });

    const isolatedBrowser = startMockBrowserSidecar(true);
    const leakyBrowser = startMockBrowserSidecar(false);

    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: faux",
          "extensions:",
          "  browser_ok:",
          "    type: mcp_remote",
          "    enabled: true",
          "    transport: http",
          "    host: local",
          "    browser: true",
          `    url: http://127.0.0.1:${isolatedBrowser.port}/mcp`,
          "    allow_insecure_local: true",
          "    allow_tools: [browser_navigate, browser_snapshot, browser_take_screenshot]",
          "  browser_leaky:",
          "    type: mcp_remote",
          "    enabled: true",
          "    transport: http",
          "    host: local",
          "    browser: true",
          `    url: http://127.0.0.1:${leakyBrowser.port}/mcp`,
          "    allow_insecure_local: true",
          "    allow_tools: [browser_navigate, browser_snapshot, browser_take_screenshot]",
        ].join("\n"),
      );

      const checks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: false,
        env: {},
      });
      const byName = new Map(checks.map((c) => [c.name, c]));
      expect(byName.get("browser:browser_ok")?.status).toBe("pass");
      expect(byName.get("browser:browser_ok")?.detail).toContain("8/8 private targets blocked");

      expect(byName.get("browser:browser_leaky")?.status).toBe("fail");
      expect(byName.get("browser:browser_leaky")?.detail).toContain("private egress NOT blocked");
      expect(byName.get("browser:browser_leaky")?.detail).toContain("metadata");

      const offlineChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {},
      });
      const offlineByName = new Map(offlineChecks.map((c) => [c.name, c]));
      expect(offlineByName.get("browser:browser_ok")?.status).toBe("info");
    } finally {
      isolatedBrowser.stop();
      leakyBrowser.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes cleanly with zero warnings when Unharness is enabled and Telegram is disabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-unharness-only-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: openrouter",
          "    id: anthropic/claude-sonnet-4.6",
          "channels:",
          "  unharness:",
          "    enabled: true",
          "  telegram:",
          "    enabled: false",
          "  tell:",
          "    enabled: false",
        ].join("\n"),
      );
      await writeFile(join(dir, "agent.local.yaml"), "schema_version: 2\n");
      const envPath = join(dir, ".env.local");
      await writeFile(envPath, "");
      await chmod(envPath, 0o600);

      // Clean Unharness-only environment: zero failures and zero warnings.
      const cleanChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: { OPENROUTER_API_KEY: "test-placeholder" },
      });
      const cleanByName = new Map(cleanChecks.map((c) => [c.name, c]));
      expect(cleanChecks.filter((c) => c.status === "fail")).toHaveLength(0);
      expect(cleanChecks.filter((c) => c.status === "warn")).toHaveLength(0);
      expect(cleanByName.get("unharness")?.status).toBe("pass");
      expect(cleanByName.get("telegram")?.status).toBe("info");
      expect(cleanByName.get("telegram")?.detail).toBe("disabled");

      // Even with leftover/partial Telegram env vars, disabled Telegram stays info (no warn/fail).
      const partialEnvChecks = await runDoctorChecks({
        rootDir: dir,
        platform: "linux",
        offline: true,
        env: {
          OPENROUTER_API_KEY: "test-placeholder",
          TELEGRAM_BOT_TOKEN: "123456:leftover-token-without-users",
        },
      });
      expect(partialEnvChecks.filter((c) => c.status === "fail")).toHaveLength(0);
      expect(partialEnvChecks.filter((c) => c.status === "warn")).toHaveLength(0);
      expect(partialEnvChecks.find((c) => c.name === "telegram")?.status).toBe("info");

      // Boot src/main.ts with Unharness enabled and Telegram disabled, verify /healthz + live doctor + SIGTERM drain.
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
      const port = probe.port;
      await probe.stop(true);

      const stateDir = join(await realpath(dir), ".state");
      const mainPath = join(import.meta.dir, "main.ts");
      const bootEnv = {
        ...process.env,
        AGENT_STATE_DIR: stateDir,
        AGENT_PROVIDER: "faux",
        AGENT_MODEL: "faux-1",
        AGENT_THINKING: "off",
        UNHARNESS_ENABLED: "true",
        UNHARNESS_BIND: "127.0.0.1",
        UNHARNESS_PORT: String(port),
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_ALLOWED_USERS: "",
      };
      const proc = Bun.spawn([process.execPath, mainPath], {
        cwd: dir,
        env: bootEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let readyLine: Record<string, unknown> | null = null;
        const deadline = Date.now() + 10_000;
        while (!readyLine && Date.now() < deadline) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const nl = buf.indexOf("\n");
          if (nl !== -1) {
            readyLine = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          }
        }
        reader.releaseLock();

        expect(readyLine?.status).toBe("ready");
        expect(readyLine?.telegram).toBe(false);
        expect(readyLine?.unharness).toBe(`http://127.0.0.1:${port}`);

        const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
        expect(healthRes.status).toBe(200);

        const liveChecks = await runDoctorChecks({
          rootDir: dir,
          platform: "linux",
          offline: false,
          env: {
            AGENT_STATE_DIR: stateDir,
            OPENROUTER_API_KEY: "test-placeholder",
            UNHARNESS_ENABLED: "true",
            UNHARNESS_BIND: "127.0.0.1",
            UNHARNESS_PORT: String(port),
          },
        });
        expect(liveChecks.filter((c) => c.status === "fail")).toHaveLength(0);
        expect(liveChecks.filter((c) => c.status === "warn")).toHaveLength(0);
        const liveUh = liveChecks.find((c) => c.name === "unharness");
        expect(liveUh?.status).toBe("pass");
        expect(liveUh?.detail).toContain("listening");

        proc.kill("SIGTERM");
        expect(await proc.exited).toBe(0);
      } finally {
        proc.kill("SIGTERM");
        await proc.exited.catch(() => {});
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates unharness attention_relay and attention_webhooks secrets fail-closed without leaking values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-attention-relay-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: faux",
          "channels:",
          "  tell:",
          "    enabled: false",
          "  unharness:",
          "    enabled: true",
          "    attention_relay:",
          "      enabled: true",
          "      auth_type: hmac",
          "      secret_env: TEST_RELAY_SECRET",
          "    attention_webhooks:",
          "      - url: https://agent-a.example.com/usp/v1/attention-relay",
          "        auth_type: bearer",
          "        secret_env: TEST_WEBHOOK_TOKEN",
        ].join("\n"),
      );

      // Missing / short secrets fail closed without echoing the secret.
      const shortSecret = "too-short-secret";
      const failChecks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        platform: "linux",
        env: { TEST_RELAY_SECRET: "short", TEST_WEBHOOK_TOKEN: "" },
      });
      const failByName = new Map(failChecks.map((c) => [c.name, c]));
      expect(failByName.get("unharness:attention_relay")?.status).toBe("fail");
      expect(failByName.get("unharness:attention_relay")?.detail).toContain("TEST_RELAY_SECRET");
      expect(failByName.get("unharness:attention_relay")?.detail).not.toContain("short");
      expect(failByName.get("unharness:attention_webhooks")?.status).toBe("fail");
      expect(failByName.get("unharness:attention_webhooks")?.detail).toContain(
        "TEST_WEBHOOK_TOKEN",
      );

      // Valid >=16-char secrets pass cleanly without echoing secret values.
      const validSecret = `relay-${shortSecret}-256-bit-key`;
      const validToken = `token-${shortSecret}-256-bit-key`;
      const passChecks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        platform: "linux",
        env: { TEST_RELAY_SECRET: validSecret, TEST_WEBHOOK_TOKEN: validToken },
      });
      const passByName = new Map(passChecks.map((c) => [c.name, c]));
      expect(passByName.get("unharness:attention_relay")?.status).toBe("pass");
      expect(passByName.get("unharness:attention_relay")?.detail).not.toContain(validSecret);
      expect(passByName.get("unharness:attention_webhooks")?.status).toBe("pass");
      expect(passByName.get("unharness:attention_webhooks")?.detail).not.toContain(validToken);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates openai ChatGPT OAuth and openai-codex credentials against .state/auth.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-oauth-"));
    try {
      const stateDir = join(dir, ".state");
      await mkdir(stateDir, { mode: 0o700 });
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: openai",
          "    id: gpt-5.4",
          "    thinking: low",
          "channels:",
          "  tell:",
          "    enabled: false",
        ].join("\n"),
      );

      // Missing both OPENAI_API_KEY and .state/auth.json fails closed.
      const missingChecks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        platform: "linux",
        env: { AGENT_STATE_DIR: stateDir },
      });
      const missingModel = missingChecks.find((c) => c.name === "model");
      expect(missingModel?.status).toBe("fail");
      expect(missingModel?.detail).toContain("agent login");

      // Stored openai OAuth in .state/auth.json passes without OPENAI_API_KEY.
      const authPath = join(stateDir, "auth.json");
      await writeFile(
        authPath,
        JSON.stringify({
          version: 2,
          providers: {
            openai: {
              type: "oauth",
              access: "synthetic-access",
              refresh: "synthetic-refresh",
              expires: Date.now() + 3_600_000,
              clientId: "synthetic-client",
            },
          },
        }),
        { mode: 0o600 },
      );
      await chmod(authPath, 0o600);

      const passChecks = await runDoctorChecks({
        rootDir: dir,
        offline: true,
        platform: "linux",
        env: { AGENT_STATE_DIR: stateDir },
      });
      const passModel = passChecks.find((c) => c.name === "model");
      expect(passModel?.status).toBe("pass");
      expect(passModel?.detail).toContain("ChatGPT OAuth present");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
