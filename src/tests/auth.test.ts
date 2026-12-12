import { describe, expect, it } from "bun:test";
import { chmod, lstat, symlink } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { buildAgentModels, resolveModelSelection } from "../models.ts";
import { openService } from "../service.ts";
import { openStore } from "../storage/store.ts";
import { testDirectory } from "./test-support.ts";

const credential = (expires = 0): OAuthCredential => ({
  type: "oauth",
  access: "synthetic-access",
  refresh: "synthetic-refresh",
  expires,
});

describe("OAuth credential storage and explicit model selection", () => {
  it("serializes OAuth refresh and persists credentials atomically under store ownership", async () => {
    const directory = await testDirectory();
    let store = await openStore(directory);
    try {
      expect(await store.credentials.read("openai-codex")).toBeUndefined();
      await store.credentials.modify("openai-codex", async () => credential());

      const provider = openaiCodexProvider();
      let refreshes = 0;
      const models = createModels({ credentials: store.credentials });
      const oauth = provider.auth.oauth;
      expect(oauth).toBeDefined();
      if (!oauth) return;
      models.setProvider({
        ...provider,
        auth: {
          oauth: {
            ...oauth,
            async refresh(current) {
              refreshes++;
              expect(current.refresh).toBe("synthetic-refresh");
              return {
                ...credential(Date.now() + 3_600_000),
                access: "synthetic-refreshed",
              };
            },
          },
        },
      });

      const results = await Promise.all([
        models.getAuth("openai-codex"),
        models.getAuth("openai-codex"),
      ]);
      expect(refreshes).toBe(1);
      expect(results.every((r) => r?.auth.apiKey === "synthetic-refreshed")).toBe(true);
      expect(await store.credentials.list()).toEqual([
        { providerId: "openai-codex", type: "oauth" },
      ]);
      expect(await store.credentials.read("openai")).toBeUndefined();
      expect((await lstat(`${directory}/auth.json`)).mode & 0o077).toBe(0);

      await store.storage.close(context);
      await store.release();
      await expect(store.credentials.read("openai-codex")).rejects.toThrow(/closed/);

      store = await openStore(directory);
      const restored = await store.credentials.read("openai-codex");
      expect(restored?.type).toBe("oauth");
      if (restored?.type === "oauth") {
        expect(restored.access).toBe("synthetic-refreshed");
      }

      await expect(
        store.credentials.modify("openai-codex", async () => {
          throw new Error("Synthetic refresh failure");
        }),
      ).rejects.toThrow();
      expect(await store.credentials.read("openai-codex")).toEqual(restored);

      await store.credentials.delete("openai-codex");
      expect(await store.credentials.list()).toEqual([]);
    } finally {
      await store.storage.close(context);
      await store.release();
    }
  });

  it("rejects unsafe credential files and symlinks", async () => {
    const directory = await testDirectory();
    const store = await openStore(directory);
    try {
      await store.credentials.modify("openai-codex", async () => credential());
      await chmod(`${directory}/auth.json`, 0o644);
      await expect(store.credentials.read("openai-codex")).rejects.toThrow(/Unsafe/);
      await chmod(`${directory}/auth.json`, 0o600);

      const other = await testDirectory();
      await symlink(`${directory}/auth.json`, `${other}/auth.json`);
      await expect(openStore(other)).rejects.toThrow(/private regular/);
      await expect(store.credentials.modify("other", async () => credential())).rejects.toThrow(
        /Unsupported/,
      );
    } finally {
      await store.storage.close(context);
      await store.release();
    }
  });

  it("validates and persists explicit model and thinking selection", async () => {
    expect(resolveModelSelection({}).model.provider).toBe("faux");
    const selected = resolveModelSelection({ AGENT_PROVIDER: "openai-codex" });
    expect(selected).toEqual({
      model: { provider: "openai-codex", modelId: "gpt-6-astra" },
      thinkingLevel: "medium",
    });
    expect(() => resolveModelSelection({ AGENT_THINKING: "unbounded" })).toThrow();

    const directory = await testDirectory();
    const service = await openService({
      directory,
      buildModels: (credentials) => buildAgentModels(credentials, "openai-codex", {}),
      model: selected.model,
      thinkingLevel: selected.thinkingLevel,
    });
    try {
      const agent = await service.root.agent(context);
      expect(agent.model).toEqual(selected.model);
      expect(agent.thinkingLevel).toBe("medium");
    } finally {
      await service.close();
    }

    const reopened = await openService({
      directory,
      buildModels: (credentials) => buildAgentModels(credentials, "openai-codex", {}),
      model: selected.model,
      thinkingLevel: selected.thinkingLevel,
    });
    try {
      expect((await reopened.root.agent(context)).thinkingLevel).toBe("medium");
    } finally {
      await reopened.close();
    }
  });
});
