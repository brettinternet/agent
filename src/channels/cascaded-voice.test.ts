import { describe, expect, test } from "bun:test";
import {
  type LiveCallBackendBridge,
  LiveCallController,
  type LiveDelegationInput,
} from "@unharness/live-voice";
import type { KnownDurableEventEnvelope } from "@unharness/protocol";
import { CascadedLiveVoiceProvider, type CascadedVoiceSocket } from "./cascaded-voice.ts";
import { createAgentLiveContextPolicy } from "./live-voice.ts";

type Listener = (event: never) => void;

class FakeSocket implements CascadedVoiceSocket {
  readyState = 1;
  binaryType?: string;
  readonly sent: Array<string | Uint8Array> = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {}

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  receive(data: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) {
      (listener as (event: { data: unknown }) => void)({ data });
    }
  }
  json(): Array<Record<string, unknown>> {
    return this.sent
      .filter((d): d is string => typeof d === "string")
      .map((d) => JSON.parse(d) as Record<string, unknown>);
  }
}

function results(transcript: string, flags: { is_final?: boolean; speech_final?: boolean } = {}) {
  return JSON.stringify({
    type: "Results",
    is_final: flags.is_final ?? false,
    speech_final: flags.speech_final ?? false,
    channel: { alternatives: [{ transcript }] },
  });
}

async function startCall() {
  const sockets: FakeSocket[] = [];
  const provider = new CascadedLiveVoiceProvider({
    id: "cascaded:deepgram",
    apiKey: "dg-test",
    createWebSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
  });
  const started = await provider.startWebSocketCall({
    instructions: "",
    voice: "aura-2-thalia-en",
    sessionId: "main",
  });
  const stt = sockets.find((s) => s.url.includes("/v1/listen"));
  const tts = sockets.find((s) => s.url.includes("/v1/speak"));
  if (!stt || !tts) throw new Error("missing sockets");
  return { started, stt, tts };
}

function speakTexts(tts: FakeSocket): string[] {
  return tts
    .json()
    .filter((m) => m.type === "Speak")
    .map((m) => String(m.text));
}

const assistantReply = (messageId: string, text: string): KnownDurableEventEnvelope =>
  ({
    event: "message.created",
    data: { message_id: messageId, role: "assistant", parts: [{ type: "text", text }] },
  }) as unknown as KnownDurableEventEnvelope;

describe("CascadedLiveVoiceProvider", () => {
  test("delegates verbatim user speech to the durable model and speaks only policy-approved replies", async () => {
    const { started, stt, tts } = await startCall();
    const delegations: LiveDelegationInput[] = [];
    const backend: LiveCallBackendBridge = {
      delegate: (input) => {
        delegations.push(input);
        return { disposition: "started" };
      },
      cancelCurrent: () => {},
      cancelSubagent: () => {},
    };
    const controller = new LiveCallController({
      callId: "call_1",
      sessionId: "main",
      deviceId: "dev_1",
      transport: "websocket",
      providerSession: started.session,
      backend,
      events: {},
      traceSink: { appendDelegatedTurn: () => {}, appendCallSummary: () => {} },
      contextPolicy: createAgentLiveContextPolicy({ restrictedHosts: new Set(["work-a"]) }),
      idleTimeoutMs: null,
      maxDurationMs: null,
      meteringIntervalMs: null,
    });
    controller.start();

    started.audioSink.write(new Uint8Array([1, 2, 3, 4]));
    expect(stt.sent.some((d) => d instanceof Uint8Array)).toBe(true);

    stt.receive(results("what's on my", { is_final: true }));
    stt.receive(results("calendar today", { is_final: true, speech_final: true }));
    await Bun.sleep(0);
    expect(delegations.map((d) => d.task)).toEqual(["what's on my calendar today"]);

    // Raw tool output never reaches TTS; the final reply is spoken without its untrusted frame.
    await controller.handleDurableEvent({
      event: "tool.completed",
      data: { tool_call_id: "t1", run_id: "run_1", summary: "raw output" },
    } as unknown as KnownDurableEventEnvelope);
    await controller.handleDurableEvent(assistantReply("m1", "You have **two** meetings."));
    expect(speakTexts(tts)).toEqual(["You have two meetings."]);

    // Restricted-host content is withheld from the third-party TTS vendor.
    await controller.handleDurableEvent(
      assistantReply("m2", "The work-a deploy finished with secret details."),
    );
    const spoken = speakTexts(tts);
    expect(spoken[1]).toBe("A reply was posted in the thread. Check your screen.");
    expect(spoken.join(" ")).not.toContain("work-a");

    await controller.end("ended");
  });

  test("barge-in clears in-flight TTS, emits interrupted, and drops stale audio until Cleared", async () => {
    const { started, stt, tts } = await startCall();
    const events: string[] = [];
    started.session.onEvent((event) => events.push(event.type));
    const iterator = started.audioStream[Symbol.asyncIterator]();

    started.session.appendContext({ channel: "speakable", text: "Here is a long answer." });
    tts.receive(new Uint8Array([9, 9]).buffer);
    expect((await iterator.next()).value).toEqual(new Uint8Array([9, 9]));

    // User starts talking over the reply: TTS is cleared and the client told to flush.
    stt.receive(results("wait"));
    expect(tts.json().map((m) => m.type)).toEqual(["Speak", "Flush", "Clear"]);
    expect(events).toContain("interrupted");

    // Audio still in flight from the cancelled reply is dropped until the server acks.
    tts.receive(new Uint8Array([7, 7]).buffer);
    tts.receive(JSON.stringify({ type: "Flushed" }));
    tts.receive(JSON.stringify({ type: "Cleared" }));

    // A reply arriving mid-utterance is held until the user finishes speaking.
    started.session.appendContext({ channel: "speakable", text: "Next reply." });
    expect(speakTexts(tts)).toEqual(["Here is a long answer."]);
    stt.receive(results("wait stop", { is_final: true, speech_final: true }));
    expect(speakTexts(tts)).toEqual(["Here is a long answer.", "Next reply."]);

    tts.receive(new Uint8Array([5, 5]).buffer);
    expect((await iterator.next()).value).toEqual(new Uint8Array([5, 5]));
    started.session.close();
  });
});
