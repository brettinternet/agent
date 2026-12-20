import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  isPrivateOrLoopbackIp,
  normalizeExactOrigin,
  SlidingWindowPairRateLimiter,
  SqliteDeviceStore,
  SqlitePairingCodeStore,
  SqlitePushSubscriptionStore,
} from "./server.ts";

describe("src/channels/unharness/server", () => {
  test("persists devices, single-use pairing codes, and push subscriptions in SQLite without full service", () => {
    const db = new Database(":memory:");
    try {
      const devices = new SqliteDeviceStore(db);
      devices.save({
        device_id: "dev_1",
        device_name: "Phone",
        scopes: ["read", "send"],
        token_hash: "tok_hash",
        credential: "bearer",
        created_at: "2026-01-01T00:00:00.000Z",
        last_seen_at: "2026-01-01T00:00:00.000Z",
        revoked_at: null,
      });
      expect(devices.get("dev_1")?.device_name).toBe("Phone");
      expect(devices.list()).toHaveLength(1);
      expect(devices.revoke("dev_1", "2026-01-02T00:00:00.000Z")).toBe(true);
      expect(devices.list()).toHaveLength(0);
      expect(devices.list(true)).toHaveLength(1);

      const pairing = new SqlitePairingCodeStore(db);
      pairing.save({
        code_hash: "code_hash_1",
        scopes: ["read"],
        expires_at_ms: 20_000,
      });
      expect(pairing.consume("code_hash_1")?.scopes).toEqual(["read"]);
      expect(pairing.consume("code_hash_1")).toBeNull();

      const push = new SqlitePushSubscriptionStore(db);
      push.save({
        subscription_id: "sub_1",
        device_id: "dev_1",
        endpoint: "https://push.example.com/1",
        expirationTime: null,
        keys: { p256dh: "k1", auth: "a1" },
        preview_key: "pk1",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
      expect(push.get("sub_1")?.endpoint).toBe("https://push.example.com/1");
      expect(push.deleteByDevice("dev_1")).toBe(1);
      expect(push.get("sub_1")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("enforces sliding-window pair rate limiting, loopback IP checks, and exact origin normalization", () => {
    const limiter = new SlidingWindowPairRateLimiter({
      windowMs: 1_000,
      maxPerIp: 2,
      maxGlobal: 3,
    });
    expect(limiter.check("203.0.113.1", 100).allowed).toBe(true);
    expect(limiter.check("203.0.113.1", 200).allowed).toBe(true);
    expect(limiter.check("203.0.113.1", 300).allowed).toBe(false);
    expect(limiter.check("203.0.113.2", 400).allowed).toBe(true);
    expect(limiter.check("203.0.113.3", 500).allowed).toBe(false);
    expect(limiter.check("203.0.113.1", 1_500).allowed).toBe(true);

    expect(isPrivateOrLoopbackIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackIp("::ffff:10.0.0.5")).toBe(true);
    expect(isPrivateOrLoopbackIp("198.51.100.42")).toBe(false);

    expect(normalizeExactOrigin("https://agent.example.com/path?x=1")).toBe(
      "https://agent.example.com",
    );
    expect(normalizeExactOrigin("*")).toBeNull();
    expect(normalizeExactOrigin("null")).toBeNull();
  });
});
