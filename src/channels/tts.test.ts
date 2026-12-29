import { describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { InfoResponseSchema } from "@unharness/protocol";
import { AgentConfigSchema, DEFAULT_UNHARNESS_TTS_CONFIG } from "../config.ts";
import { openService } from "../service.ts";
import { testDirectory } from "../tests/test-support.ts";
import {
  cleanMarkdownForSpeech,
  resolveAvailableTtsCatalog,
  type SpeechSynthesisError,
  splitTextForTts,
  synthesizeSpeech,
} from "./tts.ts";
import { UnharnessChannel } from "./unharness.ts";

describe("src/channels/tts", () => {
  test("resolves available TTS models dynamically from present API keys and fails closed without keys", () => {
    const cfg = { ...DEFAULT_UNHARNESS_TTS_CONFIG };

    expect(resolveAvailableTtsCatalog(cfg, {})).toBeNull();
    expect(
      resolveAvailableTtsCatalog({ ...cfg, enabled: false }, { OPENROUTER_API_KEY: "or-key" }),
    ).toBeNull();

    const orOnly = resolveAvailableTtsCatalog(cfg, { OPENROUTER_API_KEY: "or-key" });
    expect(orOnly).not.toBeNull();
    expect(orOnly?.defaultModel).toBe("elevenlabs/eleven-v4-turbo");
    expect(orOnly?.defaultVoice).toBe("george");
    expect(orOnly?.entries.some((e) => e.id === "deepgram/aura-2")).toBe(true);
    expect(orOnly?.entries.some((e) => e.provider === "openai")).toBe(false);

    const openAiOnly = resolveAvailableTtsCatalog(cfg, { OPENAI_API_KEY: "oa-key" });
    expect(openAiOnly).not.toBeNull();
    expect(openAiOnly?.defaultModel).toBe("openai:gpt-4o-mini-tts");
    expect(openAiOnly?.defaultVoice).toBe("marin");
    expect(openAiOnly?.entries.every((e) => e.provider === "openai")).toBe(true);

    const both = resolveAvailableTtsCatalog(cfg, {
      OPENROUTER_API_KEY: "or-key",
      OPENAI_API_KEY: "oa-key",
    });
    expect(both?.entries.some((e) => e.id === "elevenlabs/eleven-v4-turbo")).toBe(true);
    expect(both?.entries.some((e) => e.id === "openai:gpt-4o-mini-tts")).toBe(true);

    // Custom operator model + voice in config is preserved when its provider key exists.
    const custom = resolveAvailableTtsCatalog(
      { ...cfg, model: "mistralai/voxtral-mini-tts-3-1", voice: "voice_3150" },
      { OPENROUTER_API_KEY: "or-key" },
    );
    expect(custom?.defaultModel).toBe("mistralai/voxtral-mini-tts-3-1");
    expect(custom?.defaultVoice).toBe("voice_3150");
  });

  test("cleans markdown into natural speech and splits long replies for bounded TTS models", () => {
    const cleaned = cleanMarkdownForSpeech(
      [
        "## Summary",
        "Check [the docs](https://www.example.com/guide?token=abc) and run `task ci`.",
        "```ts",
        "const secret = 123;",
        "```",
        "- **Status:** green on https://status.example.com/v2/health",
      ].join("\n"),
    );
    expect(cleaned).toContain("Summary");
    expect(cleaned).toContain("Check the docs and run task ci.");
    expect(cleaned).not.toContain("const secret");
    expect(cleaned).not.toContain("?token=abc");
    expect(cleaned).toContain("status.example.com");
    expect(cleaned).not.toContain("**");

    const longText = `${"This is a clean sentence for testing speech chunking. ".repeat(60)}`;
    const chunks = splitTextForTts(longText, 500);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(500);
    }
  });

  test("rejects unknown models/voices fail-closed, chunks Deepgram requests, and routes OpenAI models directly", async () => {
    const cfg = { ...DEFAULT_UNHARNESS_TTS_CONFIG };
    const env = { OPENROUTER_API_KEY: "or-test-key", OPENAI_API_KEY: "oa-test-key" };
    const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        auth: headers.get("authorization"),
      });
      return new Response(new Uint8Array([0xff, 0xfb, calls.length]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    };

    await expect(
      synthesizeSpeech({ text: "Hi", model: "evil/unknown-model" }, cfg, { env, fetchImpl }),
    ).rejects.toMatchObject({ code: "invalid_request" } satisfies Partial<SpeechSynthesisError>);
    await expect(
      synthesizeSpeech(
        { text: "Hi", model: "elevenlabs/eleven-v4-turbo", voice: "not-a-voice" },
        cfg,
        { env, fetchImpl },
      ),
    ).rejects.toMatchObject({ code: "invalid_request" } satisfies Partial<SpeechSynthesisError>);
    expect(calls).toHaveLength(0);

    // Deepgram Aura-2 chunks long replies (>1800 chars) and concatenates MP3 bytes.
    const longReply = "All backups finished cleanly overnight. ".repeat(70);
    const dgResult = await synthesizeSpeech(
      { text: longReply, model: "deepgram/aura-2", voice: "aura-2-apollo-en" },
      cfg,
      { env, fetchImpl },
    );
    expect(calls.length).toBe(2);
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/audio/speech");
    expect(calls[0]?.auth).toBe("Bearer or-test-key");
    expect(calls[0]?.body.model).toBe("deepgram/aura-2");
    expect(calls[0]?.body.voice).toBe("aura-2-apollo-en");
    expect(dgResult.bytes).toEqual(new Uint8Array([0xff, 0xfb, 1, 0xff, 0xfb, 2]));

    // OpenAI model routes directly to api.openai.com with stripped upstream slug.
    calls.length = 0;
    const oaResult = await synthesizeSpeech(
      { text: "Hello from OpenAI.", model: "openai:gpt-4o-mini-tts", voice: "cedar" },
      cfg,
      { env, fetchImpl },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(calls[0]?.auth).toBe("Bearer oa-test-key");
    expect(calls[0]?.body.model).toBe("gpt-4o-mini-tts");
    expect(calls[0]?.body.voice).toBe("cedar");
    expect(oaResult.contentType).toBe("audio/mpeg");
  });

  test("UnharnessChannel advertises dynamic voice_tts and enforces auth, target validation, and model/voice allowlist", async () => {
    const dir = await testDirectory();
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    faux.setResponses([() => fauxAssistantMessage("System checks are green.")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const config = AgentConfigSchema.parse({
      channels: { tell: { enabled: false } },
    });
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model: { provider: "faux", modelId: "faux-1" },
      config,
    });
    const synthesized: Array<{ url: string; body: Record<string, unknown> }> = [];
    const channel = new UnharnessChannel({
      service,
      port: 0,
      ttsConfig: { ...DEFAULT_UNHARNESS_TTS_CONFIG },
      ttsDeps: {
        env: { OPENROUTER_API_KEY: "or-key" },
        fetchImpl: async (url, init) => {
          synthesized.push({
            url,
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          });
          return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          });
        },
      },
    });
    channel.start();

    try {
      const base = channel.url;
      const readMint = await channel.mintPairingCode({ scopes: ["read"] });
      const pairRes = await fetch(`${base}/usp/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: readMint.code, device_name: "Reader", credential: "bearer" }),
      });
      const { token } = (await pairRes.json()) as { token: string };
      const authHeaders = { authorization: `Bearer ${token}` };

      const infoRes = await fetch(`${base}/usp/v1/info`, { headers: authHeaders });
      const info = InfoResponseSchema.parse(await infoRes.json());
      expect(typeof info.capabilities.voice_tts).toBe("object");
      if (typeof info.capabilities.voice_tts === "object") {
        expect(info.capabilities.voice_tts.default_model).toBe("elevenlabs/eleven-v4-turbo");
        expect(info.capabilities.voice_tts.default_voice).toBe("george");
      }

      // Seed one user message and one assistant message.
      const sub = await service.submit("req-tts-1", "Check status", "steer");
      await service.waitForReply(sub);
      const histRes = await fetch(`${base}/usp/v1/sessions/main/history?limit=20`, {
        headers: authHeaders,
      });
      const hist = (await histRes.json()) as {
        events: Array<{ event: string; data: { message_id: string; role: string } }>;
      };
      const userMsg = hist.events.find(
        (e) => e.event === "message.created" && e.data.role === "user",
      );
      const assistantMsg = hist.events.find(
        (e) => e.event === "message.created" && e.data.role === "assistant",
      );
      if (!userMsg || !assistantMsg) {
        throw new Error("Expected seeded user and assistant messages");
      }

      // Unauthenticated -> 401
      const unauth = await fetch(
        `${base}/usp/v1/sessions/main/messages/${assistantMsg.data.message_id}/speech`,
        { method: "POST" },
      );
      expect(unauth.status).toBe(401);

      // Unknown message -> 404
      const missing = await fetch(`${base}/usp/v1/sessions/main/messages/msg_missing/speech`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(missing.status).toBe(404);

      // User message -> 409
      const userTarget = await fetch(
        `${base}/usp/v1/sessions/main/messages/${userMsg.data.message_id}/speech`,
        { method: "POST", headers: authHeaders },
      );
      expect(userTarget.status).toBe(409);

      // Unsupported model -> 400 fail-closed
      const badModel = await fetch(
        `${base}/usp/v1/sessions/main/messages/${assistantMsg.data.message_id}/speech`,
        {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ model: "openai:gpt-4o-mini-tts" }),
        },
      );
      expect(badModel.status).toBe(400);

      // Valid assistant message with client-selected model/voice -> 200 audio/mpeg + no-store
      const ok = await fetch(
        `${base}/usp/v1/sessions/main/messages/${assistantMsg.data.message_id}/speech`,
        {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ model: "deepgram/aura-2", voice: "aura-2-apollo-en" }),
        },
      );
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("audio/mpeg");
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect(new Uint8Array(await ok.arrayBuffer())).toEqual(new Uint8Array([0x49, 0x44, 0x33, 4]));
      expect(synthesized).toHaveLength(1);
      expect(synthesized[0]?.body).toMatchObject({
        model: "deepgram/aura-2",
        voice: "aura-2-apollo-en",
        input: "System checks are green.",
      });

      // Read Aloud TTS usage must be recorded in spend_ledger and attributed to the session.
      const summary = service.getUsageSummary(1);
      const ttsCaller = summary.groups
        ?.find((g) => g.dimension === "caller")
        ?.rows.find((r) => r.key === "tts");
      const ttsModel = summary.groups
        ?.find((g) => g.dimension === "model")
        ?.rows.find((r) => r.key === "openrouter/deepgram/aura-2");
      const mainSession = summary.groups
        ?.find((g) => g.dimension === "session")
        ?.rows.find((r) => r.key === "main");
      expect(ttsCaller?.requests).toBe(1);
      expect(ttsCaller?.cost_usd ?? 0).toBeGreaterThan(0);
      expect(ttsModel?.cost_usd).toBeCloseTo(ttsCaller?.cost_usd ?? 0, 9);
      expect(mainSession?.cost_usd ?? 0).toBeGreaterThanOrEqual(ttsCaller?.cost_usd ?? 0);

      // Push the older assistant message past a 200-event history page boundary (e.g. after /new).
      service.events.emitDurable({
        type: "marker.created",
        markerId: "marker_reset_1",
        kind: "context_reset",
        label: "New session",
      });
      for (let i = 0; i < 210; i += 1) {
        service.events.emitDurable({
          type: "message.created",
          messageId: `msg_newer_${i}`,
          role: "assistant",
          origin: "user",
          parts: [{ type: "text", text: `Newer reply ${i}` }],
        });
      }

      const olderOk = await fetch(
        `${base}/usp/v1/sessions/main/messages/${assistantMsg.data.message_id}/speech`,
        {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ model: "deepgram/aura-2", voice: "aura-2-apollo-en" }),
        },
      );
      expect(olderOk.status).toBe(200);
      expect(synthesized).toHaveLength(2);
      expect(synthesized[1]?.body).toMatchObject({
        model: "deepgram/aura-2",
        voice: "aura-2-apollo-en",
        input: "System checks are green.",
      });
    } finally {
      await channel.stop();
      await service.close();
    }
  });
});
