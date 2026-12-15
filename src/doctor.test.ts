import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctorChecks } from "./doctor.ts";
import { openMcpAuthStore } from "./mcp/auth.ts";

describe("doctor health checks", () => {
  it("flags provider key mismatch, malformed telegram config, short ingest token, and loose .env.local perms", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-fail-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "model:\n  provider: faux\n");
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "model:",
          "  provider: openrouter",
          "  id: google/gemini-4-neon",
          "channels:",
          "  telegram:",
          "    enabled: true",
          "watch:",
          "  ingest_enabled: true",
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes cleanly when provider, telegram, and watch ingest are validly configured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-pass-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "model:\n  provider: faux\n");
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "model:",
          "  provider: openrouter",
          "  id: google/gemini-4-neon",
          "  thinking: medium",
          "channels:",
          "  telegram:",
          "    enabled: true",
          "  tell:",
          "    enabled: false",
          "watch:",
          "  ingest_enabled: true",
          "  pull_sources:",
          "    - host: box1",
          "      ssh: box1",
          "      path: ~/dev/watch",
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

      await writeFile(join(dir, "agent.yaml"), "model:\n  provider: faux\n");
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "channels:",
          "  tell:",
          "    enabled: false",
          "mcp:",
          "  servers:",
          "    oauth_valid:",
          "      enabled: true",
          "      url: https://mcp.example.com/mcp",
          "      auth:",
          "        type: oauth",
          "      allow_tools: [get_accounts]",
          "    oauth_expired:",
          "      enabled: true",
          "      url: https://mcp.example.com/mcp",
          "      auth:",
          "        type: oauth",
          "      allow_tools: [get_accounts]",
          "    oauth_missing:",
          "      enabled: true",
          "      url: https://mcp.example.com/mcp",
          "      auth:",
          "        type: oauth",
          "      allow_tools: [get_accounts]",
          "    bearer_env:",
          "      enabled: true",
          "      url: https://api.example.com/mcp",
          "      auth:",
          "        type: bearer",
          "        token_env: PRIVATE_API_TOKEN",
          "      allow_tools: [search]",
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
      await writeFile(join(dir, "agent.yaml"), "model:\n  provider: faux\n");
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "hosts:",
          "  work-phi:",
          "    trust_profile: restricted",
          "channels:",
          "  tell:",
          "    enabled: false",
          "watch:",
          "  ingest_enabled: true",
          "  pull_sources:",
          "    - host: work-a",
          "      ssh: work-a",
          "      path: ~/dev/watch",
          "    - host: work-phi",
          "      ssh: work-phi",
          "      path: ~/dev/watch",
          "mcp:",
          "  servers:",
          "    work_phi:",
          "      enabled: true",
          "      host: work-phi",
          "      command: [sh]",
          "      allow_tools: [watch_status, draft_send]",
          "      approve_tools: [draft_send]",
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

  it("succeeds cleanly on non-Darwin with macos.* auto-disabled and validates Unharness static_dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-doctor-linux-"));
    try {
      const pwaDir = join(dir, "pwa-dist");
      await mkdir(pwaDir, { mode: 0o755 });
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "model:",
          "  provider: openrouter",
          "channels:",
          "  tell:",
          "    enabled: false",
          "macos:",
          "  calendar: true",
          "  reminders: true",
          "  imessage_read: true",
        ].join("\n"),
      );
      await writeFile(join(dir, "agent.local.yaml"), "model:\n  provider: openrouter\n");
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
});
