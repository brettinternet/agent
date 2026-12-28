import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { DeviceRegistry } from "@unharness/protocol/server";
import { runDevicesCli } from "../../../scripts/devices.ts";
import { parseCliArgs as parsePairCliArgs } from "../../../scripts/pair.ts";
import { AgentConfigSchema } from "../../config.ts";
import { openService } from "../../service.ts";
import { testDirectory } from "../../tests/test-support.ts";
import {
  formatDeviceDisplayName,
  SqliteDeviceStore,
  SqlitePairingCodeStore,
  sanitizeCountryCode,
  sanitizeDeviceLabel,
  summarizeUserAgent,
  UnharnessChannel,
} from "../unharness.ts";

describe("Unharness named pairing, metadata, and device CLI", () => {
  test("migrates legacy usp_devices and usp_pairing_codes schemas idempotently without losing rows", async () => {
    const dir = await testDirectory();
    const db = new Database(join(dir, "app.sqlite"), { create: true });
    try {
      db.exec(`
        CREATE TABLE usp_devices (
          device_id TEXT PRIMARY KEY,
          device_name TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          scopes_json TEXT NOT NULL,
          credential TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_seen_at TEXT,
          revoked_at TEXT
        );
        INSERT INTO usp_devices (device_id, device_name, token_hash, scopes_json, credential, created_at, last_seen_at, revoked_at)
        VALUES ('dev_legacy_1234', 'Legacy Phone', 'deadbeef', '["read","send"]', 'cookie', '2026-01-01T00:00:00.000Z', NULL, NULL);

        CREATE TABLE usp_pairing_codes (
          code_hash TEXT PRIMARY KEY,
          scopes_json TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
      `);

      const deviceStore = new SqliteDeviceStore(db);
      const pairingStore = new SqlitePairingCodeStore(db);
      // Re-initializing must remain idempotent.
      new SqliteDeviceStore(db);
      new SqlitePairingCodeStore(db);

      const detailed = deviceStore.getDetailed("dev_legacy_1234");
      expect(detailed).not.toBeNull();
      expect(detailed?.device_name).toBe("Legacy Phone");
      expect(detailed?.label).toBeNull();
      expect(detailed?.paired_ip).toBeNull();
      expect(deviceStore.setLabel("dev_legacy_1234", "Living Room iPad")).toBe(true);
      expect(deviceStore.getDetailed("dev_legacy_1234")?.label).toBe("Living Room iPad");

      // Legacy pairing store gained label column.
      pairingStore.save({
        code_hash: "a".repeat(64),
        scopes: ["read"],
        expires_at_ms: Date.now() + 60_000,
      });
      expect(pairingStore.consume("a".repeat(64))).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test("binds --name on CLI pairing codes, captures trusted proxy metadata + updates last_seen, emits secret-free audit log, and enforces CLI revoke immediately", async () => {
    const dir = await testDirectory();
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model: { provider: "faux", modelId: "faux-1" },
      thinkingLevel: "off",
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
    });
    const channel = new UnharnessChannel({
      service,
      bind: "127.0.0.1",
      port: 0,
      publicUrl: "https://family-agent.example.com",
      trustProxy: true,
      trustCloudflareHeaders: true,
    });
    channel.start();

    const infoSpy = spyOn(console, "info").mockImplementation(() => {});
    try {
      // Simulate out-of-band `agent pair --name "Kitchen iPad"` against the same app.sqlite.
      const parsedPair = parsePairCliArgs(["--name", "Kitchen iPad", "--state-dir", dir], {});
      expect(parsedPair.name).toBe("Kitchen iPad");

      const cliDb = new Database(join(dir, "app.sqlite"));
      let mintedCode = "";
      try {
        const cliPairingStore = new SqlitePairingCodeStore(cliDb);
        const cliRegistry = new DeviceRegistry({ pairingStore: cliPairingStore });
        const minted = await cliRegistry.mintPairingCode({ scopes: ["read", "send"] });
        mintedCode = minted.code;
        expect(cliPairingStore.setLabelForCode(minted.code, parsedPair.name ?? "")).toBe(true);
      } finally {
        cliDb.close();
      }

      const pairRes = await fetch(`${channel.url}/usp/v1/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.42",
          "cf-ipcountry": "us",
          "user-agent":
            "Mozilla/5.0 (iPad; CPU OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1",
          origin: "https://family-agent.example.com",
        },
        body: JSON.stringify({
          code: mintedCode,
          device_name: "Unharness Web",
          credential: "bearer",
        }),
      });
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as { device_id: string; token: string };
      expect(paired.device_id).toBeTruthy();
      expect(paired.token).toBeTruthy();

      // Verify pairing audit log captured safe metadata and never leaked code or bearer token.
      const auditPayloads = infoSpy.mock.calls
        .map((call) => String(call[0] ?? ""))
        .filter((line) => line.includes("unharness.device.paired"));
      expect(auditPayloads.length).toBeGreaterThanOrEqual(1);
      const rawAudit = auditPayloads[auditPayloads.length - 1] ?? "";
      expect(rawAudit).not.toContain(mintedCode);
      expect(rawAudit).not.toContain(paired.token);
      const audit = JSON.parse(rawAudit) as Record<string, unknown>;
      expect(audit.device_id).toBe(paired.device_id);
      expect(audit.label).toBe("Kitchen iPad");
      expect(audit.device_name).toBe("Unharness Web");
      expect(audit.ip).toBe("198.51.100.42");
      expect(audit.country).toBe("US");
      expect(audit.ua).toBe("Safari / iPadOS");
      expect(audit.origin).toBe("https://family-agent.example.com");

      // Subsequent authenticated request from a different network/client updates last_seen_*.
      const infoRes = await fetch(`${channel.url}/usp/v1/info`, {
        headers: {
          authorization: `Bearer ${paired.token}`,
          "cf-connecting-ip": "203.0.113.77",
          "cf-ipcountry": "CA",
          "user-agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1",
        },
      });
      expect(infoRes.status).toBe(200);

      // Inspect via `agent devices list --json`.
      const listJson = runDevicesCli(["list", "--json", "--state-dir", dir], {});
      expect(listJson.exitCode).toBe(0);
      const listed = JSON.parse(listJson.stdout) as Array<Record<string, unknown>>;
      expect(listed).toHaveLength(1);
      expect(listed[0]?.device_id).toBe(paired.device_id);
      expect(listed[0]?.label).toBe("Kitchen iPad");
      expect(listed[0]?.display_name).toBe("Kitchen iPad (Unharness Web)");
      expect(listed[0]?.paired_ip).toBe("198.51.100.42");
      expect(listed[0]?.last_seen_ip).toBe("203.0.113.77");
      expect(listed[0]?.paired_country).toBe("US");
      expect(listed[0]?.last_seen_country).toBe("CA");
      expect(listed[0]?.ua_summary).toBe("Safari / iOS (iPhone)");
      expect(listed[0]?.paired_origin).toBe("https://family-agent.example.com");

      // Rename via unique prefix.
      const prefix = paired.device_id.slice(0, 10);
      const renameRes = runDevicesCli(["rename", prefix, "Pat's Phone", "--state-dir", dir], {});
      expect(renameRes.exitCode).toBe(0);
      expect(renameRes.stdout).toContain("Pat's Phone (Unharness Web)");

      // Text listing notes network change ("paired from ...").
      const listText = runDevicesCli(["--state-dir", dir], {});
      expect(listText.stdout).toContain("Pat's Phone (Unharness Web)");
      expect(listText.stdout).toContain("203.0.113.77 [CA] (paired from 198.51.100.42 [US])");

      // Revoke via CLI takes effect immediately against the running channel without restart.
      const revokeRes = runDevicesCli(["revoke", prefix, "--state-dir", dir], {});
      expect(revokeRes.exitCode).toBe(0);
      expect(revokeRes.stdout).toContain("Revoked");

      const afterRevoke = await fetch(`${channel.url}/usp/v1/info`, {
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(afterRevoke.status).toBe(401);

      // Default list hides revoked; `--all` shows it.
      expect(runDevicesCli(["list", "--state-dir", dir], {}).stdout).toContain(
        "No paired devices found.",
      );
      expect(runDevicesCli(["list", "--all", "--state-dir", dir], {}).stdout).toContain("revoked");
    } finally {
      infoSpy.mockRestore();
      await channel.stop();
      await service.close();
    }
  });

  test("rejects ambiguous device prefixes and validates labels and headers safely", async () => {
    const dir = await testDirectory();
    const db = new Database(join(dir, "app.sqlite"), { create: true });
    try {
      const store = new SqliteDeviceStore(db);
      store.save({
        device_id: "dev_shared_aaa",
        device_name: "Phone A",
        token_hash: "1".repeat(64),
        scopes: ["read"],
        credential: "bearer",
        created_at: "2026-01-01T00:00:00.000Z",
        revoked_at: null,
      });
      store.save({
        device_id: "dev_shared_bbb",
        device_name: "Phone B",
        token_hash: "2".repeat(64),
        scopes: ["read"],
        credential: "bearer",
        created_at: "2026-01-02T00:00:00.000Z",
        revoked_at: null,
      });
    } finally {
      db.close();
    }

    expect(() => runDevicesCli(["revoke", "dev_shared_", "--state-dir", dir], {})).toThrow(
      /Ambiguous device prefix/,
    );
    expect(() => sanitizeDeviceLabel("   \n\t  ")).toThrow(/must not be empty/);
    expect(() => sanitizeDeviceLabel("x".repeat(81))).toThrow(/at most 80/);
    expect(() => parsePairCliArgs(["--name"], {})).toThrow(/requires a value/);
    expect(sanitizeCountryCode("XX")).toBeNull();
    expect(sanitizeCountryCode("de")).toBe("DE");
    expect(
      summarizeUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome / macOS");
    expect(formatDeviceDisplayName({ label: "Phone", device_name: "phone" })).toBe("Phone");
  });
});
