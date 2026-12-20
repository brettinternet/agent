import { describe, expect, test } from "bun:test";
import { IdempotencyStore, UspSessionHub } from "@unharness/protocol/server";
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
    pendingRunStart: false,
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
    markEmittedRequestId: () => {},
    emitDurableEvent: () => {},
    putArtifact: async () => ({ id: "art_1", etag: "etag_1" }),
    acknowledgeEscalations: async () => {},
    getDailyBudgetMinutes: () => 30,
    getDailyLiveVoiceSeconds: () => 0,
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
});
