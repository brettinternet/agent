import { describe, expect, it } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctorChecks } from "./doctor.ts";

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
});
