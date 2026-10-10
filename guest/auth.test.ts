import assert from "node:assert/strict";
import { chmod, lstat, symlink } from "node:fs/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { openStore } from "./store.ts";
import { openService } from "./service.ts";
import { guestModels, modelSettings } from "./models.ts";
import { testDirectory } from "./test-support.ts";

const credential = (expires = 0): OAuthCredential => ({
  type: "oauth",
  access: "synthetic-access",
  refresh: "synthetic-refresh",
  expires,
});

test("guest OAuth refresh is serialized and persisted under store ownership", async () => {
  const directory = await testDirectory();
  let store = await openStore(directory);
  try {
    assert.equal(await store.credentials.read("openai-codex"), undefined);
    await store.credentials.modify("openai-codex", async () => credential());
    const provider = openaiCodexProvider();
    let refreshes = 0;
    const models = createModels({ credentials: store.credentials });
    models.setProvider({
      ...provider,
      auth: {
        oauth: {
          ...provider.auth.oauth!,
          async refresh(current) {
            refreshes++;
            assert.equal(current.refresh, "synthetic-refresh");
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
    assert.equal(refreshes, 1);
    assert.ok(
      results.every((result) => result?.auth.apiKey === "synthetic-refreshed"),
    );
    assert.deepEqual(await store.credentials.list(), [
      { providerId: "openai-codex", type: "oauth" },
    ]);
    assert.equal(await store.credentials.read("openai"), undefined);
    assert.equal((await lstat(`${directory}/auth.json`)).mode & 0o077, 0);
    await store.storage.close(context);
    await store.release();
    await assert.rejects(store.credentials.read("openai-codex"), /closed/);
    store = await openStore(directory);
    const restored = await store.credentials.read("openai-codex");
    assert.equal(restored?.type, "oauth");
    assert.ok(restored?.type === "oauth");
    assert.equal(restored.access, "synthetic-refreshed");
    await assert.rejects(
      store.credentials.modify("openai-codex", async () => {
        throw new Error("Synthetic refresh failure");
      }),
    );
    assert.deepEqual(await store.credentials.read("openai-codex"), restored);
    await store.credentials.delete("openai-codex");
    assert.deepEqual(await store.credentials.list(), []);
  } finally {
    await store.storage.close(context);
    await store.release();
  }
});

test("OAuth storage rejects unsafe credential files without importing Pi auth", async () => {
  const directory = await testDirectory();
  const store = await openStore(directory);
  try {
    await store.credentials.modify("openai-codex", async () => credential());
    await chmod(`${directory}/auth.json`, 0o644);
    await assert.rejects(store.credentials.read("openai-codex"), /Unsafe/);
    await chmod(`${directory}/auth.json`, 0o600);
    const other = await testDirectory();
    await symlink(`${directory}/auth.json`, `${other}/auth.json`);
    await assert.rejects(openStore(other), /private regular/);
    await assert.rejects(
      store.credentials.modify("other", async () => credential()),
      /Unsupported/,
    );
  } finally {
    await store.storage.close(context);
    await store.release();
  }
});

test("explicit Codex model and medium thinking are selected and persisted", async () => {
  assert.equal(modelSettings({}).model.provider, "faux");
  const selected = modelSettings({ COMPUTER_PROVIDER: "openai-codex" });
  assert.deepEqual(selected, {
    model: { provider: "openai-codex", modelId: "gpt-6-astra" },
    thinkingLevel: "medium",
  });
  assert.throws(() => modelSettings({ COMPUTER_THINKING: "unbounded" }));
  const directory = await testDirectory();
  const service = await openService(
    directory,
    (credentials) => guestModels(credentials, "openai-codex"),
    selected.model,
    selected.thinkingLevel,
  );
  try {
    const agent = await service.root.agent(context);
    assert.deepEqual(agent.model, selected.model);
    assert.equal(agent.thinkingLevel, "medium");
  } finally {
    await service.close();
  }
  const reopened = await openService(
    directory,
    (credentials) => guestModels(credentials, "openai-codex"),
    selected.model,
    selected.thinkingLevel,
  );
  try {
    assert.equal((await reopened.root.agent(context)).thinkingLevel, "medium");
  } finally {
    await reopened.close();
  }
});
