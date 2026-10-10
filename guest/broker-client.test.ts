import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, symlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { hostRequest } from "../pi/broker-client.ts";
import { openService } from "./service.ts";
import { fake, testDirectory } from "./test-support.ts";

// Fake broker contract only; no host socket, credentials, or personal data used.
test("both Durable host tools preserve authentication and narrow broker endpoints", async () => {
  const directory = await testDirectory();
  const tokenFile = `${directory}/token`;
  const token = randomBytes(32).toString("base64url");
  await writeFile(tokenFile, token, { mode: 0o600 });
  const previousToken = process.env.COMPUTER_TOKEN_FILE;
  process.env.COMPUTER_TOKEN_FILE = tokenFile;
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(
      (init?.headers as Record<string, string>).Authorization,
      `Bearer ${token}`,
    );
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    requests.push(String(url));
    if (String(url).endsWith("/v1/time")) {
      assert.equal(init?.method, "GET");
      return Response.json({ time: "2026-01-01T00:00:00Z" });
    }
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(init?.body as string), { path: "welcome.txt" });
    return Response.json({ text: "Synthetic welcome" });
  };
  const f = fake([
    fauxAssistantMessage(
      [
        fauxToolCall("computer_host_time", {}),
        fauxToolCall("computer_read_text", { path: "welcome.txt" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Synthetic final"),
  ]);
  const service = await openService(
    `${directory}/state`,
    () => f.models,
    f.model,
  );
  try {
    assert.equal(
      (
        await (
          await service.submit("broker-smoke", "Use both tools")
        ).wait(context)
      ).status,
      "done",
    );
    assert.deepEqual(requests.sort(), [
      "http://127.0.0.1:8765/v1/read-text",
      "http://127.0.0.1:8765/v1/time",
    ]);
    const entries = (await service.root.entries({}, 100, undefined, context))
      .items;
    assert.equal(
      entries.filter(
        (entry) =>
          entry.kind === "pi.tool-result" &&
          entry.model?.some(
            (message) => message.role === "toolResult" && !message.isError,
          ),
      ).length,
      2,
    );
    // Host-side denial is propagated, never converted into a successful read.
    for (const status of [401, 403]) {
      globalThis.fetch = async () => new Response("", { status });
      await assert.rejects(
        hostRequest(
          "/v1/read-text",
          { path: "../outside.txt" },
          new AbortController().signal,
        ),
        new RegExp(`HTTP ${status}`),
      );
    }
    globalThis.fetch = async () => Response.json({ text: "x".repeat(65537) });
    await assert.rejects(
      hostRequest(
        "/v1/read-text",
        { path: "welcome.txt" },
        new AbortController().signal,
      ),
      /Invalid Computer response/,
    );
    globalThis.fetch = async () => new Response("x".repeat(400001));
    await assert.rejects(
      hostRequest("/v1/time", null, new AbortController().signal),
      /too large/,
    );
    globalThis.fetch = async () => {
      throw new Error("Fetch must not run with unsafe token");
    };
    await chmod(tokenFile, 0o644);
    await assert.rejects(
      hostRequest("/v1/time", null, new AbortController().signal),
      /owner-only/,
    );
    await chmod(tokenFile, 0o600);
    await symlink(tokenFile, `${directory}/token-link`);
    process.env.COMPUTER_TOKEN_FILE = `${directory}/token-link`;
    await assert.rejects(
      hostRequest("/v1/time", null, new AbortController().signal),
    );
  } finally {
    await service.close();
    globalThis.fetch = originalFetch;
    if (previousToken === undefined) delete process.env.COMPUTER_TOKEN_FILE;
    else process.env.COMPUTER_TOKEN_FILE = previousToken;
  }
});
