import type {
  AppendLiveContextInput,
  LiveAudioSink,
  LiveProviderEvent,
  LiveProviderSession,
  LiveVoiceProvider,
  StartWebSocketCallInput,
  StartWebSocketCallResult,
} from "@unharness/live-voice";
import type { LiveVoiceTransport, LiveVoiceVoice } from "@unharness/protocol";

// ---------------------------------------------------------------------------
// Cascaded Live Voice: streaming STT -> primary durable model -> streaming TTS
//
// Deepgram Listen (STT) and Speak (TTS) WebSockets share one API key. Finalized user
// utterances become `delegate` actions carrying the verbatim transcript, so the durable
// assistant model answers directly (no realtime voice LLM in the loop). Replies arrive back
// as `speakable` injections already filtered by the backend `LiveContextPolicy` and are
// spoken verbatim. See docs/cascaded-live-voice.md for measurements and tradeoffs.
// ---------------------------------------------------------------------------

export const DEFAULT_DEEPGRAM_WS_URL = "wss://api.deepgram.com";
export const DEFAULT_CASCADED_STT_MODEL = "nova-3";
export const DEFAULT_CASCADED_SAMPLE_RATE = 24_000;
/** Deepgram Speak `linear16` output sample rates. */
const TTS_SAMPLE_RATES = new Set([8_000, 16_000, 24_000, 32_000, 48_000]);
/** Silence (ms) that finalizes a Deepgram utterance (`speech_final`). */
const STT_ENDPOINTING_MS = 300;
/** Word-gap fallback (ms) that closes an utterance when `speech_final` never arrives. */
const STT_UTTERANCE_END_MS = 1_000;
/** Deepgram closes idle Listen sockets after ~10s without audio (e.g. while muted). */
const STT_KEEPALIVE_MS = 5_000;
const SOCKET_OPEN_TIMEOUT_MS = 10_000;

export const DEEPGRAM_AURA_VOICES: readonly LiveVoiceVoice[] = [
  { id: "aura-2-thalia-en", label: "Thalia" },
  { id: "aura-2-andromeda-en", label: "Andromeda" },
  { id: "aura-2-helena-en", label: "Helena" },
  { id: "aura-2-apollo-en", label: "Apollo" },
  { id: "aura-2-arcas-en", label: "Arcas" },
  { id: "aura-2-orion-en", label: "Orion" },
];

/** Minimal WebSocket surface (Bun `WebSocket` compatible) so tests can inject fakes. */
export interface CascadedVoiceSocket {
  readonly readyState: number;
  binaryType?: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type CascadedVoiceSocketFactory = (
  url: string,
  options: { headers: Record<string, string> },
) => CascadedVoiceSocket;

const WS_OPEN = 1;

function defaultCreateSocket(
  url: string,
  options: { headers: Record<string, string> },
): CascadedVoiceSocket {
  // Bun's WebSocket constructor accepts `{ headers }` as its second argument.
  const WS = WebSocket as unknown as new (
    url: string,
    opts?: { headers?: Record<string, string> },
  ) => CascadedVoiceSocket;
  return new WS(url, { headers: options.headers });
}

function waitForOpen(ws: CascadedVoiceSocket, label: string, signal?: AbortSignal): Promise<void> {
  if (ws.readyState === WS_OPEN) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new Error(`${label} WebSocket open timed out`)),
      SOCKET_OPEN_TIMEOUT_MS,
    );
    signal?.addEventListener("abort", () => finish(new Error("aborted")), { once: true });
    ws.addEventListener("open", () => finish());
    ws.addEventListener("error", () => finish(new Error(`${label} WebSocket failed to connect`)));
    ws.addEventListener("close", (event) =>
      finish(new Error(`${label} WebSocket closed during connect (${String(event.code ?? 1006)})`)),
    );
  });
}

function toWebSocketBase(baseUrl: string): string {
  return baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/^http(s?):\/\//i, "ws$1://");
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

const UNTRUSTED_FRAME =
  /^\[UNTRUSTED_CONTEXT kind="([^"]*)"\]\n([\s\S]*)\n\[\/UNTRUSTED_CONTEXT\]$/;

/**
 * Convert a policy-approved `speakable` injection into words for TTS.
 *
 * Injections are phrased for a voice LLM ("Tell the user to …"); with no LLM in the loop
 * we unwrap the untrusted frame and rewrite those directives as direct speech. Text is
 * only ever synthesized, never interpreted, so untrusted content cannot trigger actions.
 */
function toSpokenText(injection: string): string {
  const framed = UNTRUSTED_FRAME.exec(injection.trim());
  const kind = framed?.[1] ?? "";
  let body = (framed?.[2] ?? injection).trim();
  if (kind === "question.requested") {
    body = body.replace(/^The agent asked a question \([^)]*\):\s*/, "");
  }
  return body
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => {
      const directive = /^Tell the user (?:briefly )?to (.+)$/i.exec(sentence.trim());
      if (!directive?.[1]) return sentence.trim();
      const rewritten = directive[1].replace(/\btheir\b/gi, "your");
      return rewritten.charAt(0).toUpperCase() + rewritten.slice(1);
    })
    .filter((sentence) => sentence.length > 0)
    .join(" ");
}

class CascadedVoiceSession implements LiveProviderSession {
  private readonly listeners = new Set<(event: LiveProviderEvent) => void>();
  private readonly audioQueue: Uint8Array[] = [];
  private readonly audioWaiters: Array<(result: IteratorResult<Uint8Array>) => void> = [];
  private closed = false;
  private muted = false;
  private disconnectReported = false;

  /** Finalized STT segments plus the latest interim hypothesis for the open user utterance. */
  private finalSegments: string[] = [];
  private interimText = "";
  private userTurnId: string | null = null;
  private userTurnCounter = 0;

  /** Reply turns sent to TTS (`Speak` + `Flush`) still awaiting `Flushed`. */
  private readonly speakingTurnIds: string[] = [];
  /** Replies that arrived mid-utterance; spoken once the user's utterance commits. */
  private readonly heldReplies: string[] = [];
  private replyCounter = 0;
  /** Outstanding `Clear` requests; TTS audio is dropped until each is acknowledged. */
  private pendingClears = 0;
  /** Estimated wall-clock end of audio already handed to the client (barge-in window). */
  private playbackEndsAt = 0;
  private lastAudioSentAt = Date.now();
  private readonly keepAliveTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly stt: CascadedVoiceSocket,
    private readonly tts: CascadedVoiceSocket,
    private readonly sampleRate: number,
  ) {
    stt.addEventListener("message", (event) => this.handleSttMessage(event.data));
    tts.addEventListener("message", (event) => this.handleTtsMessage(event.data));
    for (const [socket, label] of [
      [stt, "stt"],
      [tts, "tts"],
    ] as const) {
      socket.addEventListener("close", (event) => this.handleSocketClosed(label, event));
      socket.addEventListener("error", () => {
        if (!this.closed) {
          this.emit({ type: "error", message: `Cascaded ${label} WebSocket error`, fatal: false });
        }
      });
    }
    this.keepAliveTimer = setInterval(() => {
      if (Date.now() - this.lastAudioSentAt >= STT_KEEPALIVE_MS) {
        this.send(this.stt, JSON.stringify({ type: "KeepAlive" }));
      }
    }, STT_KEEPALIVE_MS);
  }

  onEvent(listener: (event: LiveProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  appendContext(input: AppendLiveContextInput): void {
    // Commentary exists to keep a voice LLM informed; the durable model already has it.
    if (this.closed || input.channel !== "speakable") return;
    const spoken = toSpokenText(input.text);
    if (spoken.length === 0) return;
    if (this.hasOpenUtterance()) {
      this.heldReplies.push(spoken);
      return;
    }
    this.speak(spoken);
  }

  mute(muted: boolean): void {
    this.muted = muted;
    // No more audio means no `UtteranceEnd`; muting ends the user's turn and releases held replies.
    if (muted && !this.closed) this.commitUserTurn();
  }

  /** Client-initiated barge-in (`flush` frame): drop queued and in-flight speech. */
  flush(): void {
    if (this.closed) return;
    this.cancelSpeech();
  }

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepAliveTimer);
    this.send(this.stt, JSON.stringify({ type: "CloseStream" }));
    this.send(this.tts, JSON.stringify({ type: "Close" }));
    for (const socket of [this.stt, this.tts]) {
      try {
        socket.close(1000, reason ?? "ended");
      } catch {
        // Already closed.
      }
    }
    this.closeAudioStream();
    this.listeners.clear();
  }

  createAudioSink(): LiveAudioSink {
    return {
      write: (pcm16: Uint8Array) => {
        if (this.closed || this.muted || pcm16.byteLength === 0) return;
        this.send(this.stt, pcm16);
        this.lastAudioSentAt = Date.now();
      },
      flush: () => this.flush(),
      close: () => this.closeAudioStream(),
    };
  }

  createAudioStream(): AsyncIterable<Uint8Array> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<Uint8Array>> => {
          const queued = this.audioQueue.shift();
          if (queued !== undefined) return Promise.resolve({ value: queued, done: false });
          if (this.closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => this.audioWaiters.push(resolve));
        },
      }),
    };
  }

  private handleSttMessage(raw: unknown): void {
    if (this.closed) return;
    const msg = parseJsonObject(raw);
    if (!msg) return;

    if (msg.type === "Results") {
      const channel = msg.channel as { alternatives?: Array<{ transcript?: unknown }> } | undefined;
      const rawTranscript = channel?.alternatives?.[0]?.transcript;
      const transcript = typeof rawTranscript === "string" ? rawTranscript.trim() : "";
      // Barge-in on recognized words (not raw VAD) so coughs and echo don't cut replies.
      if (transcript.length > 0) this.bargeIn();
      if (msg.is_final === true) {
        if (transcript.length > 0) this.finalSegments.push(transcript);
        this.interimText = "";
      } else {
        this.interimText = transcript;
      }
      const pending = this.pendingUserText();
      if (pending.length > 0) {
        this.userTurnId ??= `cv_user_${++this.userTurnCounter}`;
        this.emit({
          type: "input_transcript",
          text: pending,
          finalized: false,
          turnId: this.userTurnId,
        });
      }
      if (msg.speech_final === true) this.commitUserTurn();
      return;
    }

    if (msg.type === "UtteranceEnd") {
      this.commitUserTurn();
    }
  }

  private handleTtsMessage(raw: unknown): void {
    if (this.closed) return;
    const bytes = toBytes(raw);
    if (bytes) {
      if (this.pendingClears > 0 || bytes.byteLength === 0) return;
      const now = Date.now();
      const durationMs = (bytes.byteLength / 2 / this.sampleRate) * 1000;
      this.playbackEndsAt = Math.max(now, this.playbackEndsAt) + durationMs;
      this.pushAudio(bytes);
      return;
    }

    const msg = parseJsonObject(raw);
    if (!msg) return;
    switch (msg.type) {
      case "Flushed": {
        if (this.pendingClears > 0) return;
        const turnId = this.speakingTurnIds.shift();
        if (turnId !== undefined) this.emit({ type: "turn_done", turnId });
        return;
      }
      case "Cleared": {
        this.pendingClears = Math.max(0, this.pendingClears - 1);
        return;
      }
      case "Error": {
        const description =
          typeof msg.description === "string" ? msg.description : "Cascaded TTS error";
        this.emit({ type: "error", message: description, fatal: false });
        return;
      }
      default:
        return;
    }
  }

  private handleSocketClosed(label: string, event: { code?: number; reason?: string }): void {
    if (this.closed || this.disconnectReported) return;
    this.disconnectReported = true;
    clearInterval(this.keepAliveTimer);
    this.closeAudioStream();
    const code = event.code ?? 1006;
    const reason = event.reason || `cascaded_${label}_closed_${String(code)}`;
    if (code === 1008 || (code >= 4000 && code < 5000)) {
      this.emit({ type: "error", message: reason, code: String(code), fatal: true });
    } else {
      this.emit({ type: "disconnected", reason });
    }
  }

  private pendingUserText(): string {
    return [...this.finalSegments, this.interimText].filter((s) => s.length > 0).join(" ");
  }

  private hasOpenUtterance(): boolean {
    return this.finalSegments.length > 0 || this.interimText.length > 0;
  }

  /** Close the user's utterance and hand the verbatim transcript to the durable model. */
  private commitUserTurn(): void {
    const text = this.pendingUserText();
    this.finalSegments = [];
    this.interimText = "";
    const turnId = this.userTurnId ?? `cv_user_${++this.userTurnCounter}`;
    this.userTurnId = null;
    if (text.length === 0) return;

    this.emit({ type: "user_speech_committed", turnId });
    this.emit({ type: "input_transcript", text, finalized: true, turnId });
    this.emit({ type: "action", action: { kind: "delegate", task: text }, turnId });
    this.emit({ type: "turn_done", turnId });

    for (const reply of this.heldReplies.splice(0)) this.speak(reply);
  }

  private speak(text: string): void {
    const turnId = `cv_reply_${++this.replyCounter}`;
    this.speakingTurnIds.push(turnId);
    this.send(this.tts, JSON.stringify({ type: "Speak", text }));
    this.send(this.tts, JSON.stringify({ type: "Flush" }));
    this.emit({ type: "output_transcript", text, finalized: true, turnId });
  }

  private isAssistantAudible(): boolean {
    return (
      this.speakingTurnIds.length > 0 ||
      this.audioQueue.length > 0 ||
      Date.now() < this.playbackEndsAt
    );
  }

  private bargeIn(): void {
    if (!this.isAssistantAudible()) return;
    const turnId = this.speakingTurnIds[0];
    this.cancelSpeech();
    this.emit({ type: "interrupted", ...(turnId !== undefined ? { turnId } : {}) });
  }

  private cancelSpeech(): void {
    if (this.speakingTurnIds.length > 0) {
      this.pendingClears += 1;
      this.send(this.tts, JSON.stringify({ type: "Clear" }));
    }
    this.speakingTurnIds.length = 0;
    this.audioQueue.length = 0;
    this.playbackEndsAt = 0;
  }

  private send(socket: CascadedVoiceSocket, data: string | Uint8Array): void {
    if (socket.readyState !== WS_OPEN) return;
    try {
      socket.send(data);
    } catch {
      // Socket closing; close handler reports the disconnect.
    }
  }

  private pushAudio(chunk: Uint8Array): void {
    const waiter = this.audioWaiters.shift();
    if (waiter !== undefined) waiter({ value: chunk, done: false });
    else this.audioQueue.push(chunk);
  }

  private closeAudioStream(): void {
    for (const waiter of this.audioWaiters.splice(0)) waiter({ value: undefined, done: true });
  }

  private emit(event: LiveProviderEvent): void {
    for (const listener of Array.from(this.listeners)) listener(event);
  }
}

export interface CascadedLiveVoiceProviderOptions {
  /** Catalog model id (also used for metering and traces). */
  id: string;
  apiKey: string;
  /** Deepgram API origin (`wss://`/`https://`); override for self-hosted Deepgram. */
  baseUrl?: string;
  sttModel?: string;
  /** Requested PCM16 rate; unsupported TTS rates fall back to 24 kHz (the relay resamples). */
  sampleRate?: number;
  createWebSocket?: CascadedVoiceSocketFactory;
}

/** Cascaded `LiveVoiceProvider` over WebSocket audio (Deepgram Listen + Speak). */
export class CascadedLiveVoiceProvider implements LiveVoiceProvider {
  readonly id: string;
  readonly transports: readonly LiveVoiceTransport[] = ["websocket"];
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly sttModel: string;
  private readonly sampleRate: number;
  private readonly createWebSocket: CascadedVoiceSocketFactory;
  private callCounter = 0;

  constructor(options: CascadedLiveVoiceProviderOptions) {
    this.id = options.id;
    this.apiKey = options.apiKey;
    this.baseUrl = toWebSocketBase(options.baseUrl ?? DEFAULT_DEEPGRAM_WS_URL);
    this.sttModel = options.sttModel || DEFAULT_CASCADED_STT_MODEL;
    const rate = options.sampleRate ?? DEFAULT_CASCADED_SAMPLE_RATE;
    this.sampleRate = TTS_SAMPLE_RATES.has(rate) ? rate : DEFAULT_CASCADED_SAMPLE_RATE;
    this.createWebSocket = options.createWebSocket ?? defaultCreateSocket;
  }

  async startWebSocketCall(input: StartWebSocketCallInput): Promise<StartWebSocketCallResult> {
    const rate = String(this.sampleRate);
    const sttUrl = new URL(`${this.baseUrl}/v1/listen`);
    for (const [key, value] of Object.entries({
      model: this.sttModel,
      encoding: "linear16",
      sample_rate: rate,
      channels: "1",
      interim_results: "true",
      smart_format: "true",
      endpointing: String(STT_ENDPOINTING_MS),
      utterance_end_ms: String(STT_UTTERANCE_END_MS),
    })) {
      sttUrl.searchParams.set(key, value);
    }
    const ttsUrl = new URL(`${this.baseUrl}/v1/speak`);
    ttsUrl.searchParams.set("model", input.voice ?? DEEPGRAM_AURA_VOICES[0]?.id ?? "");
    ttsUrl.searchParams.set("encoding", "linear16");
    ttsUrl.searchParams.set("sample_rate", rate);

    const headers = { Authorization: `Token ${this.apiKey}` };
    const stt = this.createWebSocket(sttUrl.toString(), { headers });
    const tts = this.createWebSocket(ttsUrl.toString(), { headers });
    stt.binaryType = "arraybuffer";
    tts.binaryType = "arraybuffer";
    try {
      await Promise.all([
        waitForOpen(stt, "Cascaded STT", input.signal),
        waitForOpen(tts, "Cascaded TTS", input.signal),
      ]);
    } catch (error) {
      for (const socket of [stt, tts]) {
        try {
          socket.close(1000, "setup_failed");
        } catch {
          // Already closed.
        }
      }
      throw error;
    }

    const session = new CascadedVoiceSession(stt, tts, this.sampleRate);
    this.callCounter += 1;
    return {
      providerCallId: `cascaded_${this.callCounter}`,
      session,
      sampleRate: this.sampleRate,
      encoding: "pcm16",
      audioSink: session.createAudioSink(),
      audioStream: session.createAudioStream(),
    };
  }
}

/** Spoken-reply hint appended to the durable model input for cascaded calls. */
export const CASCADED_SPOKEN_REPLY_HINT =
  "[Live Voice (cascaded): your final reply is read aloud verbatim by text-to-speech. Lead with the answer in 1–3 short plain sentences; no Markdown, lists, URLs, or code (put long detail in an artifact).]";
