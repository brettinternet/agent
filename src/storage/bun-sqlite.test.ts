import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { openBunSqliteStorage } from "./bun-sqlite.ts";

registerStorageConformance(
  {
    describe,
    expect: expect as Parameters<typeof registerStorageConformance>[0]["expect"],
    it,
  },
  "BunSqliteStorage",
  async (use) => {
    const dir = await mkdtemp(join(tmpdir(), "agent-bun-sqlite-"));
    const storage = await openBunSqliteStorage(join(dir, "session.sqlite"));
    try {
      await use(storage);
    } finally {
      await storage.close(context);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
