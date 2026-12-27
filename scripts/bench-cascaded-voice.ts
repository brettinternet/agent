#!/usr/bin/env bun
import { LiveCallController } from "@unharness/live-voice";
import type { KnownDurableEventEnvelope } from "@unharness/protocol";
/**
 * Measure cascaded Live Voice pipeline overhead and barge-in behavior.
 *
 * Runs `CascadedLiveVoiceProvider` + `LiveCallController` + the agent `LiveContextPolicy`
 * against a local Deepgram-compatible WebSocket mock (real sockets, zero vendor latency),
 * so results isolate what this code adds on top of vendor STT/LLM/TTS latency.
 *
 *   bun scripts/bench-cascaded-voice.ts [--iterations 200]
 */
import type { ServerWebSocket } from "bun";
import { CascadedLiveVoiceProvider } from "../src/channels/cascaded-voice.ts";
import { createAgentLiveContextPolicy } from "../src/channels/live-voice.ts";

const iterArg = process.argv.indexOf("--iterations");
const ITERATIONS = iterArg > 0 ? Number(process.argv[iterArg + 1]) : 200;
const CHUNK = new Uint8Array(960); // 20 ms of 24 kHz mono PCM16
const CHUNK_INTERVAL_MS = 5; // TTS streams faster than realtime

type Path = "listen" | "speak";
let listenWs = null as ServerWebSocket<{ path: Path }> | null;
let clearReceivedAt = 0;
let streaming: ReturnType<typeof setInterval> | null = null;

const server = Bun.serve<{ path: Path }>({
  port: 0,
  fetch(req, srv) {
    const path: Path = new URL(req.url).pathname.endsWith("/listen") ? "listen" : "speak";
    return srv.upgrade(req, { data: { path } }) ? undefined : new Response("no", { status: 400 });
  },
  websocket: {
    open(ws) {
      if (ws.data.path === "listen") listenWs = ws;
    },
    message(ws, message) {
      if (ws.data.path !== "speak" || typeof message !== "string") return;
      const msg = JSON.parse(message) as { type: string };
      if (msg.type === "Speak") {
        // Stream audio until cleared, as a vendor would while synthesizing a long reply.
        ws.sendBinary(CHUNK);
        streaming = setInterval(() => ws.sendBinary(CHUNK), CHUNK_INTERVAL_MS);
      } else if (msg.type === "Clear") {
        clearReceivedAt = performance.now();
        if (streaming) clearInterval(streaming);
        streaming = null;
        ws.send(JSON.stringify({ type: "Cleared" }));
      }
    },
  },
});

const results = (transcript: string, final: boolean) =>
  JSON.stringify({
    type: "Results",
    is_final: final,
    speech_final: final,
    channel: { alternatives: [{ transcript }] },
  });

const provider = new CascadedLiveVoiceProvider({
  id: "cascaded:bench",
  apiKey: "bench",
  baseUrl: `ws://127.0.0.1:${String(server.port)}`,
});
const started = await provider.startWebSocketCall({ instructions: "", sessionId: "bench" });

let onDelegate = null as (() => void) | null;
let onInterrupted = null as (() => void) | null;
let onAudio = null as (() => void) | null;
let audioAfterInterrupt = 0;
let interrupted = false;
started.session.onEvent((event) => {
  if (event.type === "interrupted") {
    interrupted = true;
    onInterrupted?.();
  }
});
void (async () => {
  for await (const _chunk of started.audioStream) {
    if (interrupted) audioAfterInterrupt += 1;
    onAudio?.();
  }
})();

const controller = new LiveCallController({
  callId: "call_bench",
  sessionId: "bench",
  deviceId: "dev_bench",
  transport: "websocket",
  providerSession: started.session,
  backend: {
    delegate: () => {
      onDelegate?.();
      return { disposition: "started" };
    },
    cancelCurrent: () => {},
    cancelSubagent: () => {},
  },
  events: {},
  traceSink: { appendDelegatedTurn: () => {}, appendCallSummary: () => {} },
  contextPolicy: createAgentLiveContextPolicy({ restrictedHosts: new Set() }),
  idleTimeoutMs: null,
  maxDurationMs: null,
  meteringIntervalMs: null,
});
controller.start();

const waitFor = (set: (resolve: () => void) => void) =>
  new Promise<void>((resolve) => set(resolve));

const sttToDelegate: number[] = [];
const replyToAudio: number[] = [];
const bargeToInterrupted: number[] = [];
const bargeToClear: number[] = [];

for (let i = 0; i < ITERATIONS; i += 1) {
  let t = performance.now();
  let pending = waitFor((r) => (onDelegate = r));
  listenWs?.send(results(`question ${String(i)}`, true));
  await pending;
  sttToDelegate.push(performance.now() - t);

  interrupted = false;
  t = performance.now();
  pending = waitFor((r) => (onAudio = r));
  await controller.handleDurableEvent({
    event: "message.created",
    data: {
      message_id: `m${String(i)}`,
      role: "assistant",
      parts: [{ type: "text", text: "Here is a **long** spoken answer." }],
    },
  } as unknown as KnownDurableEventEnvelope);
  await pending;
  replyToAudio.push(performance.now() - t);
  onAudio = null;
  await Bun.sleep(20); // let playback run before the user talks over it

  t = performance.now();
  clearReceivedAt = 0;
  pending = waitFor((r) => (onInterrupted = r));
  listenWs?.send(results("wait", false));
  await pending;
  bargeToInterrupted.push(performance.now() - t);
  while (clearReceivedAt === 0) await Bun.sleep(1);
  bargeToClear.push(clearReceivedAt - t);
  await Bun.sleep(20); // stale in-flight chunks would surface here

  pending = waitFor((r) => (onDelegate = r));
  listenWs?.send(results("wait", true));
  await pending;
}

const pct = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
};
const row = (label: string, values: number[]) =>
  `| ${label} | ${pct(values, 50).toFixed(2)} | ${pct(values, 95).toFixed(2)} | ${pct(values, 100).toFixed(2)} |`;

console.log(
  `Bun ${Bun.version} on ${process.platform}/${process.arch}, ${String(ITERATIONS)} iterations\n`,
);
console.log("| Stage (ms) | p50 | p95 | max |\n| --- | --- | --- | --- |");
console.log(row("STT speech_final -> durable delegate", sttToDelegate));
console.log(row("Speakable reply -> first TTS audio chunk", replyToAudio));
console.log(row("Barge-in words -> `interrupted` (client flush)", bargeToInterrupted));
console.log(row("Barge-in words -> TTS `Clear` at server", bargeToClear));
console.log(`\nStale audio chunks surfaced after barge-in: ${String(audioAfterInterrupt)}`);

await controller.end("ended");
server.stop(true);
