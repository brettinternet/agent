import { describe, expect, test } from "bun:test";
import { FakeLiveVoiceProvider } from "@unharness/live-voice";
import { generateUuidV7 } from "@unharness/protocol/conformance";
import { IdempotencyStore, UspSessionHub } from "@unharness/protocol/server";
import { UnharnessLiveVoiceConfigSchema } from "../../config.ts";
import { parseRealtimeModelIds } from "../live-voice.ts";
import { UnharnessLiveVoiceManager } from "./live-voice.ts";
import type { UspSessionRuntime } from "./streams.ts";

function makeManager(
  overrides: Partial<ConstructorParameters<typeof UnharnessLiveVoiceManager>[0]> = {},
) {
  const hub = new UspSessionHub({ now: () => 10_000 });
  const log = hub.createSession({
    id: "main",
    title: "Main",
    default: true,
    epoch: "ep_1",
  });
  const runtime: UspSessionRuntime = {
    log,
    queuedMessages: [],
    pendingRunStarts: new Set(),
  };
  return new UnharnessLiveVoiceManager({
    maxAttachmentBytes: 1024 * 1024,
    defaultBusyMode: "steer",
    soulPrompt: "SOUL",
    restrictedHosts: new Set(),
    idempotency: new IdempotencyStore({ now: () => 10_000 }),
    getAllowedOrigins: () => ["https://app.example.com"],
    readJsonBody: async (req) => ({ ok: true as const, data: await req.json() }),
    getSessionRuntime: (sid) => (sid === "main" ? runtime : null),
    isSessionBusy: () => false,
    releaseRunStart: () => {},
    markEmittedRequestId: () => {},
    emitDurableEvent: () => {},
    putArtifact: async () => ({ id: "art_1", etag: "etag_1" }),
    acknowledgeEscalations: async () => {},
    checkLiveVoiceDailyBudget: () => ({ ok: true }),
    recordLiveVoiceCallStart: () => {},
    recordLiveVoiceSeconds: () => {},
    openDelegateSpan: () => ({ asParentRef: () => ({}) as never, end: () => {} }) as never,
    registerPendingSpanParent: () => {},
    submitAndWait: async () => ({ wait: async () => null }),
    stopSession: async () => {},
    answerQuestion: () => ({ ok: false }),
    countPendingApprovals: () => 0,
    now: () => 10_000,
    ...overrides,
  });
}

describe("src/channels/unharness/live-voice", () => {
  test("reports disabled capability and enforces STT /transcribe validation without full service", async () => {
    const disabled = makeManager();
    expect(disabled.isLiveVoiceEnabled()).toBe(false);
    expect(disabled.getLiveVoiceCapability()).toBeNull();
    expect(
      (await disabled.handleTranscribe(new Request("http://localhost/transcribe"))).status,
    ).toBe(501);
    expect((await disabled.handleEndCall("main", "call_1")).status).toBe(501);

    const sttOnly = makeManager({
      transcribeBuffer: async () => "transcribed hello",
    });
    expect(sttOnly.isVoiceSttEnabled()).toBe(true);

    const badType = await sttOnly.handleTranscribe(
      new Request("http://localhost/transcribe", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "abc",
      }),
    );
    expect(badType.status).toBe(415);

    const empty = await sttOnly.handleTranscribe(
      new Request("http://localhost/transcribe", {
        method: "POST",
        headers: { "content-type": "audio/ogg" },
        body: new Uint8Array(),
      }),
    );
    expect(empty.status).toBe(400);

    const ok = await sttOnly.handleTranscribe(
      new Request("http://localhost/transcribe", {
        method: "POST",
        headers: { "content-type": "audio/ogg" },
        body: new Uint8Array([1, 2, 3]),
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ text: "transcribed hello" });
  });

  test("rejects disallowed WebSocket audio upgrade origins and missing calls without full service", () => {
    const mgr = makeManager({
      liveVoiceConfig: {
        enabled: true,
        provider: "openai",
        transports: ["websocket"],
        allow_webrtc: false,
        voice: "alloy",
        voices: [{ id: "alloy", label: "Alloy" }],
        sample_rate: 24_000,
        idle_timeout_seconds: 120,
        max_call_minutes: 30,
        disconnect_timeout_seconds: 30,
        daily_budget_minutes: 30,
        context_staging: true,
        allow_spoken_question_answers: false,
        allow_restricted_context: false,
      } as never,
      liveVoiceProvider: {
        id: "openai",
        transports: ["websocket"],
      } as never,
    });

    expect(mgr.isLiveVoiceEnabled()).toBe(true);
    expect(mgr.getLiveVoiceCapability()?.transports).toEqual(["websocket"]);

    const badOrigin = mgr.handleAudioUpgrade(
      new Request("http://localhost/audio", { headers: { origin: "https://evil.example" } }),
      { upgrade: () => true },
      "main",
      "call_missing",
    );
    expect(badOrigin.status).toBe(403);

    const missingCall = mgr.handleAudioUpgrade(
      new Request("http://localhost/audio", { headers: { origin: "https://app.example.com" } }),
      { upgrade: () => true },
      "main",
      "call_missing",
    );
    expect(missingCall.status).toBe(404);
  });

  test("parses OpenRouter /realtime/models bodies defensively", () => {
    const ids = (body: unknown) => {
      const parsed = parseRealtimeModelIds(body);
      return parsed ? [...parsed].sort() : null;
    };
    expect(
      ids({ data: [{ id: "openai/gpt-realtime-2.1" }, { id: "elevenlabs/realtime-v1-max" }] }),
    ).toEqual(["elevenlabs/realtime-v1-max", "openai/gpt-realtime-2.1"]);
    expect(ids({ models: [{ slug: "microsoft/realtime-flash-1" }] })).toEqual([
      "microsoft/realtime-flash-1",
    ]);
    expect(ids(["openai/gpt-realtime-2.1", { model: "elevenlabs/realtime-v1-mini" }, 7])).toEqual([
      "elevenlabs/realtime-v1-mini",
      "openai/gpt-realtime-2.1",
    ]);
    expect(ids({ data: [] })).toEqual([]);
    // Unrecognized shapes keep the curated catalog instead of hiding every model.
    expect(ids({ error: "nope" })).toBeNull();
    expect(ids({ data: [{ name: "x" }] })).toBeNull();
    expect(ids("not json")).toBeNull();
  });

  const autoConfig = () =>
    UnharnessLiveVoiceConfigSchema.parse({
      enabled: true,
      provider: "auto",
      model: "elevenlabs/realtime-v1-max",
      transports: ["websocket"],
    });
  const bothKeys = { OPENROUTER_API_KEY: "or-test", OPENAI_API_KEY: "oa-test" };
  const modelIds = (mgr: UnharnessLiveVoiceManager) =>
    mgr.getLiveVoiceCapability()?.models?.map((m) => m.id) ?? [];

  test("filters OpenRouter Realtime models by alpha discovery and keeps the catalog when discovery fails", async () => {
    const offline = makeManager({ liveVoiceConfig: autoConfig(), liveVoiceEnv: bothKeys });
    const before = modelIds(offline);
    expect(before).toContain("elevenlabs/realtime-v1-max");
    await offline.refreshOpenRouterRealtimeModels({
      fetch: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    });
    expect(modelIds(offline)).toEqual(before);

    const requested: string[] = [];
    const filtered = makeManager({ liveVoiceConfig: autoConfig(), liveVoiceEnv: bothKeys });
    await filtered.refreshOpenRouterRealtimeModels({
      fetch: (async (url: string, init?: RequestInit) => {
        requested.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
        return Response.json({ data: [{ id: "openai/gpt-realtime-2.1" }] });
      }) as unknown as typeof fetch,
    });
    expect(requested).toEqual(["https://openrouter.ai/api/alpha/realtime/models Bearer or-test"]);
    expect(modelIds(filtered).filter((id) => !id.startsWith("openai:"))).toEqual([
      "openai/gpt-realtime-2.1",
    ]);
    // The configured default was filtered out, so the first remaining model becomes default.
    expect(filtered.getLiveVoiceCapability()?.default_model).toBe("openai/gpt-realtime-2.1");

    const none = makeManager({
      liveVoiceConfig: autoConfig(),
      liveVoiceEnv: { OPENROUTER_API_KEY: "or-test" },
    });
    await none.refreshOpenRouterRealtimeModels({
      fetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
    });
    expect(none.isLiveVoiceEnabled()).toBe(false);
  });

  test("falls back from a failed OpenRouter handshake to direct OpenAI and meters estimated USD per model", async () => {
    let nowMs = 10_000;
    const metered: Array<[string, number, number]> = [];
    const mgr = makeManager({
      liveVoiceConfig: autoConfig(),
      liveVoiceEnv: bothKeys,
      now: () => nowMs,
      createLiveVoiceProvider: (_config, model) =>
        model.provider === "openrouter"
          ? {
              id: model.id,
              transports: ["websocket"],
              startWebSocketCall: async () => {
                throw new Error("WebSocket closed before open (code 1006)");
              },
            }
          : new FakeLiveVoiceProvider({ id: model.id, transports: ["websocket"] }),
      recordLiveVoiceSeconds: (provider, _transport, seconds, _now, costUsd) => {
        metered.push([provider, seconds, costUsd]);
      },
    });
    const createCall = (model: string) =>
      mgr.handleCreateCall(
        "main",
        new Request("http://localhost/calls", {
          method: "POST",
          body: JSON.stringify({
            idempotency_key: generateUuidV7(),
            transport: "websocket",
            model,
          }),
        }),
        "dev_1",
      );

    // No direct-OpenAI equivalent for ElevenLabs: actionable 502.
    const failed = await createCall("elevenlabs/realtime-v1-max");
    expect(failed.status).toBe(502);
    const problem = (await failed.json()) as { detail: string };
    expect(problem.detail).toContain(
      'OpenRouter Realtime (alpha) handshake failed for "elevenlabs/realtime-v1-max"',
    );
    expect(problem.detail).toContain("OPENROUTER_API_KEY");

    const created = await createCall("openai/gpt-realtime-2.1");
    expect(created.status).toBe(201);
    const { call_id } = (await created.json()) as { call_id: string };
    nowMs += 120_000;
    await mgr.handleEndCall("main", call_id);
    expect(new Set(metered.map(([provider]) => provider))).toEqual(
      new Set(["openai:gpt-realtime-2.1"]),
    );
    expect(metered.reduce((sum, [, seconds]) => sum + seconds, 0)).toBeCloseTo(120, 6);
    expect(metered.reduce((sum, [, , costUsd]) => sum + costUsd, 0)).toBeCloseTo(0.2, 6);
  });
});
