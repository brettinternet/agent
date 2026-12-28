import { describe, expect, it } from "bun:test";
import { chmod, lstat, symlink, writeFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { inspectStoredOAuthProviders } from "../credentials.ts";
import { parseLoginCliArgs } from "../login.ts";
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

  it("stores openai ChatGPT OAuth credentials with clientId/deviceId, preserves legacy openai-codex auth.json, and resolves without OPENAI_API_KEY", async () => {
    const directory = await testDirectory();
    // Seed a legacy single-credential auth.json (pre-v2 format) and verify backward-compatible load.
    await writeFile(
      `${directory}/auth.json`,
      JSON.stringify({
        type: "oauth",
        access: "legacy-codex-access",
        refresh: "legacy-codex-refresh",
        expires: Date.now() + 3_600_000,
      }),
      { mode: 0o600 },
    );

    const store = await openStore(directory);
    let deviceId: string;
    try {
      expect(await store.credentials.read("openai-codex")).toMatchObject({
        type: "oauth",
        access: "legacy-codex-access",
      });

      deviceId = await store.ensureDeviceId();
      expect(await store.ensureDeviceId()).toBe(deviceId);

      const chatgptCred: OAuthCredential = {
        type: "oauth",
        access: "synthetic-chatgpt-access",
        refresh: "synthetic-chatgpt-refresh",
        expires: Date.now() + 3_600_000,
        clientId: "issued-client-123",
        scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"],
      };
      await store.credentials.modify("openai", async () => chatgptCred);

      const models = buildAgentModels(store.credentials, "openai", {});
      const resolved = await models.getAuth("openai");
      expect(resolved?.auth.apiKey).toBe("synthetic-chatgpt-access");

      expect(await store.credentials.list()).toEqual([
        { providerId: "openai", type: "oauth" },
        { providerId: "openai-codex", type: "oauth" },
      ]);

      const inspected = inspectStoredOAuthProviders(directory);
      expect(inspected.error).toBeUndefined();
      expect([...inspected.providers].sort()).toEqual(["openai", "openai-codex"]);
    } finally {
      await store.storage.close(context);
      await store.release();
    }

    const reopened = await openStore(directory);
    try {
      expect(await reopened.ensureDeviceId()).toBe(deviceId);
      const restored = await reopened.credentials.read("openai");
      expect(restored).toMatchObject({
        type: "oauth",
        access: "synthetic-chatgpt-access",
        clientId: "issued-client-123",
      });
    } finally {
      await reopened.storage.close(context);
      await reopened.release();
    }

    expect(parseLoginCliArgs([], {}).provider).toBe("openai");
    expect(parseLoginCliArgs(["--provider", "openai-codex"], {}).provider).toBe("openai-codex");
    expect(parseLoginCliArgs(["--logout", "openai-codex"], {})).toMatchObject({
      action: "logout",
      provider: "openai-codex",
    });
    expect(() => parseLoginCliArgs(["--provider", "anthropic"], {})).toThrow(/Unsupported/);
  });
});
