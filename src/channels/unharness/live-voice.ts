import type { UserInput } from "@earendil-works/pi-durable";
import {
  buildResumeInstructions,
  LiveAudioRelay,
  type LiveAudioSink,
  type LiveCallBackendBridge,
  LiveCallController,
  type LiveCallMemorySnapshot,
  type LiveCallTraceSink,
  type LiveProviderSession,
  type LiveVoiceProvider,
} from "@unharness/live-voice";
import {
  type BusyMode,
  CreateLiveCallRequestSchema,
  type CreateLiveCallResponse,
  type ErrorCode,
  type KnownDurableEventEnvelope,
  LIVE_VOICE_CHANNEL,
  LiveComposerPresenceSchema,
  type LiveVoiceAudioEncoding,
  type LiveVoiceCapability,
  type LiveVoiceTransport,
  StageLiveCallContextRequestSchema,
  type StageLiveCallContextResponse,
  USP_BASE_PATH,
} from "@unharness/protocol";
import {
  type IdempotencyStore,
  jsonResponse,
  LiveAudioTicketManager,
  LiveCallRegistry,
  problemResponse,
  randomBase64Url,
  validateWebSocketOrigin,
} from "@unharness/protocol/server";
import type { UnharnessLiveVoiceConfig } from "../../config.ts";
import type { DurableSessionEvent } from "../../events/types.ts";
import { formatQuestionAnswer, type QuestionOption } from "../../questions/store.ts";
import {
  AGENT_ATTRS,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  sanitizeSpanAttributes,
} from "../../telemetry/conventions.ts";
import type { BudgetTrip } from "../../telemetry/spend-guard.ts";
import type { SqliteTelemetryContext, TraceSpanParentRef } from "../../telemetry/sqlite-adapter.ts";
import { CASCADED_SPOKEN_REPLY_HINT, CascadedLiveVoiceProvider } from "../cascaded-voice.ts";
import {
  type AgentLiveContextPolicy,
  buildLiveVoiceInstructions,
  createAgentLiveContextPolicy,
  createLiveVoiceProviderForModel,
  describeOpenRouterHandshakeFailure,
  discoverOpenRouterRealtimeModels,
  estimateLiveVoiceCostUsd,
  filterOpenRouterLiveVoiceModels,
  findDirectOpenAiFallback,
  type ResolvedLiveVoiceCatalog,
  type ResolvedLiveVoiceModel,
  resolveLiveVoiceCatalog,
  toUspLiveVoiceModels,
} from "../live-voice.ts";
import {
  ACCEPTED_ATTACHMENT_TYPES,
  AttachmentError,
  composeAttachmentUserInput,
  type MediaProcessorDeps,
  type PreparedAttachment,
  prepareAttachment,
} from "../media.ts";
import {
  type AudioBufferInput,
  DEFAULT_MAX_AUDIO_BYTES,
  normalizeAudioMimeType,
  resolveAvailableSttCatalog,
  transcribeAudioBuffer,
  type VoiceConfig,
  type VoiceSttCapability,
  type VoiceTranscriberDeps,
  VoiceTranscriptionError,
} from "../voice.ts";
import type { UspSessionRuntime } from "./streams.ts";

class LiveVoiceProblemError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    readonly detail: string,
  ) {
    super(detail);
  }
}

export interface ActiveLiveCallState {
  readonly callId: string;
  readonly sessionId: string;
  readonly deviceId: string;
  readonly transport: LiveVoiceTransport;
  readonly providerId: string;
  readonly controller: LiveCallController;
  readonly contextPolicy: AgentLiveContextPolicy;
  readonly providerSession: LiveProviderSession;
  readonly relays: Set<LiveAudioRelay>;
  readonly audioSink?: LiveAudioSink;
  readonly audioStream?: AsyncIterable<Uint8Array>;
  readonly providerSampleRate?: number;
  readonly clientSampleRate?: number;
  readonly encoding?: LiveVoiceAudioEncoding;
  readonly callSpan?: ReturnType<SqliteTelemetryContext["openSpan"]>;
}

export interface LiveAudioSocketData {
  readonly sessionId: string;
  readonly callId: string;
  relay: LiveAudioRelay | null;
}

export interface UnharnessLiveVoiceDeps {
  readonly liveVoiceConfig?: UnharnessLiveVoiceConfig;
  readonly liveVoiceProvider?: LiveVoiceProvider;
  /** Per-model provider factory override (tests); defaults to `createLiveVoiceProviderForModel`. */
  readonly createLiveVoiceProvider?: typeof createLiveVoiceProviderForModel;
  readonly liveVoiceEnv?: NodeJS.ProcessEnv;
  readonly liveAudioTicketTtlMs?: number;
  readonly liveMeteringIntervalMs?: number | null;
  readonly voiceConfig?: VoiceConfig;
  readonly voiceDeps?: VoiceTranscriberDeps;
  readonly transcribeBuffer?: (
    input: AudioBufferInput,
    options?: { model?: string },
  ) => Promise<string>;
  readonly mediaDeps?: MediaProcessorDeps;
  readonly maxAttachmentBytes: number;
  readonly defaultBusyMode: BusyMode;
  readonly soulPrompt: string;
  readonly restrictedHosts: ReadonlySet<string>;
  readonly idempotency: IdempotencyStore;
  readonly getAllowedOrigins: () => string[];
  readonly readJsonBody: (
    request: Request,
    maxBytes: number,
  ) => Promise<{ ok: true; data: unknown } | { ok: false; response: Response }>;
  readonly getSessionRuntime: (sessionId: string) => UspSessionRuntime | null;
  readonly isSessionBusy: (runtime: UspSessionRuntime) => boolean;
  readonly markEmittedRequestId: (requestId: string) => void;
  readonly emitDurableEvent: (event: DurableSessionEvent["data"], sessionId: string) => unknown;
  readonly putArtifact: (input: {
    sessionId: string;
    kind: "markdown";
    title: string;
    mimeType: string;
    data: Uint8Array;
    inlinePreview: string;
  }) => Promise<{ id: string; etag: string }>;
  readonly acknowledgeEscalations: (
    target: string,
    reason: string,
    sessionId: string,
  ) => Promise<unknown>;
  readonly checkLiveVoiceDailyBudget: (
    nowMs: number,
    channelCapMinutes?: number,
  ) => { readonly ok: true } | { readonly ok: false; readonly trip: BudgetTrip };
  readonly recordLiveVoiceCallStart: (
    provider: string,
    transport: LiveVoiceTransport,
    nowMs: number,
  ) => void;
  readonly recordLiveVoiceSeconds: (
    provider: string,
    transport: LiveVoiceTransport,
    deltaSeconds: number,
    nowMs: number,
    costUsd: number,
  ) => void;
  readonly openCallSpan?: (
    attributes: ReturnType<typeof sanitizeSpanAttributes>,
  ) => ReturnType<SqliteTelemetryContext["openSpan"]>;
  readonly openDelegateSpan: (
    attributes: ReturnType<typeof sanitizeSpanAttributes>,
  ) => ReturnType<SqliteTelemetryContext["openSpan"]>;
  readonly registerPendingSpanParent: (sessionId: string, parent: TraceSpanParentRef) => void;
  readonly submitAndWait: (input: {
    requestId: string;
    content: UserInput;
    whenBusy: "followUp" | "steer";
    sessionId: string;
    beforeSubmit?: () => void;
  }) => Promise<{ wait: () => Promise<unknown> }>;
  readonly stopSession: (background: boolean, sessionId: string) => Promise<void>;
  readonly answerQuestion: (
    questionId: string,
    input: {
      sessionId: string;
      text: string;
      optionIds?: readonly string[];
      answerMessageId: string;
      resolvedBy: string;
      now: number;
    },
  ) =>
    | { ok: true; answerText: string; matchedOptions: readonly QuestionOption[] }
    | { ok: false; error?: string };
  readonly countPendingApprovals: (nowMs: number, sessionId: string) => number;
  readonly now: () => number;
}

export class UnharnessLiveVoiceManager {
  readonly liveAudioTickets: LiveAudioTicketManager;
  readonly liveCallRegistry: LiveCallRegistry;
  readonly activeLiveCalls = new Map<string, ActiveLiveCallState>();
  readonly activeLiveCallBySession = new Map<string, ActiveLiveCallState>();
  private readonly pendingLiveCallEnds = new Set<Promise<void>>();
  private liveDelegationCounter = 0;

  private readonly liveVoiceConfig: UnharnessLiveVoiceConfig | null;
  private liveVoiceProvider: LiveVoiceProvider | null;
  private liveVoiceCatalog: ResolvedLiveVoiceCatalog | null;
  private readonly liveVoiceProvidersByModel = new Map<string, LiveVoiceProvider>();
  private liveVoiceTransports: readonly LiveVoiceTransport[];
  private readonly liveMeteringIntervalMs?: number | null;
  private readonly deps: UnharnessLiveVoiceDeps;

  constructor(deps: UnharnessLiveVoiceDeps) {
    this.deps = deps;
    this.liveMeteringIntervalMs = deps.liveMeteringIntervalMs;
    this.liveAudioTickets = new LiveAudioTicketManager({
      now: deps.now,
      ...(deps.liveAudioTicketTtlMs !== undefined
        ? { defaultTtlMs: deps.liveAudioTicketTtlMs }
        : {}),
    });
    this.liveCallRegistry = new LiveCallRegistry({ now: deps.now });

    if (deps.liveVoiceConfig?.enabled) {
      this.liveVoiceConfig = deps.liveVoiceConfig;
      if (deps.liveVoiceProvider) {
        const permitted: LiveVoiceTransport[] = [];
        for (const t of deps.liveVoiceConfig.transports) {
          if (t === "webrtc" && !deps.liveVoiceConfig.allow_webrtc) continue;
          if (deps.liveVoiceProvider.transports.includes(t)) {
            permitted.push(t);
          }
        }
        this.liveVoiceTransports = permitted;
        this.liveVoiceProvider = permitted.length > 0 ? deps.liveVoiceProvider : null;
        this.liveVoiceCatalog = null;
      } else {
        const catalog = resolveLiveVoiceCatalog(
          deps.liveVoiceConfig,
          deps.liveVoiceEnv ?? process.env,
        );
        if (catalog) {
          this.liveVoiceCatalog = catalog;
          this.liveVoiceProvider = this.getProviderForCatalogModel(catalog.defaultModel);
          this.liveVoiceTransports = [...catalog.transports];
        } else {
          this.liveVoiceCatalog = null;
          this.liveVoiceProvider = null;
          this.liveVoiceTransports = [];
        }
      }
    } else {
      this.liveVoiceConfig = null;
      this.liveVoiceCatalog = null;
      this.liveVoiceProvider = null;
      this.liveVoiceTransports = [];
    }
  }

  /**
   * Filter OpenRouter Realtime (Public Alpha) models against `/api/alpha/realtime/models`.
   * Runs after boot with a bounded timeout; on any failure the curated catalog stays as-is.
   */
  async refreshOpenRouterRealtimeModels(
    options: { fetch?: typeof fetch; timeoutMs?: number } = {},
  ): Promise<void> {
    const catalog = this.liveVoiceCatalog;
    const config = this.liveVoiceConfig;
    const probe = catalog?.models.find((m) => m.provider === "openrouter");
    if (!catalog || !config || !probe) return;

    const discovery = await discoverOpenRouterRealtimeModels(probe, options);
    if (!discovery.ok) {
      console.warn(
        `[unharness] OpenRouter Realtime discovery failed (${discovery.reason}); keeping curated Live Voice models`,
      );
      return;
    }
    // The catalog may have been refreshed concurrently; filter the current one.
    const current = this.liveVoiceCatalog;
    if (!current) return;
    const filtered = filterOpenRouterLiveVoiceModels(config, current, discovery.ids);
    const removed = current.models
      .filter((m) => !filtered?.models.some((f) => f.id === m.id))
      .map((m) => m.id);
    if (removed.length === 0) return;
    console.warn(
      `[unharness] OpenRouter Realtime models unavailable for this account: ${removed.join(", ")}`,
    );
    for (const id of removed) this.liveVoiceProvidersByModel.delete(id);
    this.liveVoiceCatalog = filtered;
    this.liveVoiceTransports = filtered ? [...filtered.transports] : [];
    this.liveVoiceProvider = filtered
      ? this.getProviderForCatalogModel(filtered.defaultModel)
      : null;
  }

  private getProviderForCatalogModel(model: ResolvedLiveVoiceModel): LiveVoiceProvider {
    const existing = this.liveVoiceProvidersByModel.get(model.id);
    if (existing) return existing;
    const create = this.deps.createLiveVoiceProvider ?? createLiveVoiceProviderForModel;
    const created = create(this.liveVoiceConfig as UnharnessLiveVoiceConfig, model);
    this.liveVoiceProvidersByModel.set(model.id, created);
    return created;
  }

  isVoiceSttEnabled(): boolean {
    return this.getVoiceSttCapability() !== false;
  }

  /** `usp/1 voice_stt`: structured model catalog from config, or `true` for a test override. */
  getVoiceSttCapability(): VoiceSttCapability | boolean {
    if (this.deps.voiceConfig) {
      const catalog = resolveAvailableSttCatalog(this.deps.voiceConfig, this.deps.voiceDeps);
      if (catalog) return catalog.capability;
    }
    return Boolean(this.deps.transcribeBuffer);
  }

  isLiveVoiceEnabled(): boolean {
    return (
      this.liveVoiceConfig !== null &&
      this.liveVoiceProvider !== null &&
      this.liveVoiceTransports.length > 0
    );
  }

  getLiveVoiceCapability(): LiveVoiceCapability | null {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceConfig) {
      return null;
    }
    if (this.liveVoiceCatalog) {
      const def = this.liveVoiceCatalog.defaultModel;
      return {
        transports: [...this.liveVoiceCatalog.transports],
        models: toUspLiveVoiceModels(this.liveVoiceCatalog.models),
        default_model: def.id,
        ...(def.voices.length > 0
          ? { voices: def.voices.map((v) => ({ id: v.id, label: v.label })) }
          : {}),
        ...(this.liveVoiceCatalog.defaultVoice
          ? { default_voice: this.liveVoiceCatalog.defaultVoice }
          : {}),
        context_staging: this.liveVoiceConfig.context_staging,
      };
    }
    return {
      transports: [...this.liveVoiceTransports],
      ...(this.liveVoiceConfig.voices.length > 0
        ? {
            voices: this.liveVoiceConfig.voices.map((v) => ({ id: v.id, label: v.label })),
          }
        : {}),
      default_voice: this.liveVoiceConfig.voice,
      context_staging: this.liveVoiceConfig.context_staging,
    };
  }

  markRestrictedMessageSource(
    sessionId: string,
    messageId: string,
    source: string | undefined,
    runId: string | undefined,
  ): void {
    const activeCall = this.activeLiveCallBySession.get(sessionId);
    if (activeCall && source && activeCall.contextPolicy.referencesRestrictedHost(source)) {
      activeCall.contextPolicy.markTaintedMessage(messageId);
      if (runId) {
        activeCall.contextPolicy.markTaintedRun(runId);
      }
    }
  }

  forwardDurableEvent(sessionId: string, envelope: KnownDurableEventEnvelope): void {
    const activeCall = this.activeLiveCallBySession.get(sessionId);
    if (!activeCall || activeCall.controller.isEnded()) {
      return;
    }
    void activeCall.controller.handleDurableEvent(envelope).catch(() => {});
  }

  closeRelays(call: ActiveLiveCallState, code: number, reason: string): void {
    for (const relay of [...call.relays]) {
      relay.close(code, reason);
    }
    call.relays.clear();
  }

  private trackLiveCallEnd(promise: Promise<void>): void {
    const tracked = promise
      .catch(() => {})
      .finally(() => {
        this.pendingLiveCallEnds.delete(tracked);
      });
    this.pendingLiveCallEnds.add(tracked);
  }

  private cleanupLiveCallState(callId: string, sessionId: string): void {
    const existing = this.activeLiveCalls.get(callId);
    if (existing) {
      this.closeRelays(existing, 1000, "call_ended");
      if (existing.callSpan && !existing.callSpan.isSettled()) {
        existing.callSpan.end();
      }
      this.activeLiveCalls.delete(callId);
    }
    const sessionCall = this.activeLiveCallBySession.get(sessionId);
    if (sessionCall?.callId === callId) {
      this.activeLiveCallBySession.delete(sessionId);
    }
    this.liveAudioTickets.revokeForCall(callId);
    this.liveCallRegistry.end(callId);
  }

  async stopAll(): Promise<void> {
    const callsToEnd = [...this.activeLiveCalls.values()];
    for (const call of callsToEnd) {
      this.closeRelays(call, 1001, "server_shutdown");
      this.liveAudioTickets.revokeForCall(call.callId);
      this.liveCallRegistry.end(call.callId);
    }
    await Promise.allSettled([
      ...this.pendingLiveCallEnds,
      ...callsToEnd.map((call) => call.controller.end("ended")),
    ]);
    this.activeLiveCalls.clear();
    this.activeLiveCallBySession.clear();
  }

  createWebSocketHandlers() {
    return {
      open: (ws: Bun.ServerWebSocket<LiveAudioSocketData>) => {
        const call = this.activeLiveCalls.get(ws.data.callId);
        if (
          !call ||
          call.sessionId !== ws.data.sessionId ||
          call.transport !== "websocket" ||
          !call.audioSink ||
          !call.audioStream
        ) {
          ws.close(1008, "call_not_found");
          return;
        }
        const relay = new LiveAudioRelay({
          socket: {
            sendText: (data) => {
              ws.sendText(data);
            },
            sendBinary: (data) => {
              ws.sendBinary(data);
            },
            close: (code, reason) => {
              ws.close(code, reason);
            },
          },
          ticketManager: this.liveAudioTickets,
          sessionId: call.sessionId,
          callId: call.callId,
          clientSampleRate: call.clientSampleRate ?? 24_000,
          providerSampleRate: call.providerSampleRate ?? 24_000,
          encoding: call.encoding ?? "pcm16",
          providerSession: call.providerSession,
          audioSink: call.audioSink,
          audioStream: call.audioStream,
          onMuteChange: (muted) => {
            void call.controller.setMuted(muted).catch(() => {});
          },
          onClose: () => {
            call.relays.delete(relay);
          },
        });
        ws.data.relay = relay;
        call.relays.add(relay);
        relay.start();
      },
      message: (ws: Bun.ServerWebSocket<LiveAudioSocketData>, message: string | Buffer) => {
        const relay = ws.data.relay;
        if (!relay) return;
        if (typeof message === "string") {
          void relay.handleMessage(message).catch(() => {});
        } else {
          const bytes =
            message instanceof Uint8Array
              ? new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
              : new Uint8Array(message);
          void relay.handleMessage(bytes).catch(() => {});
        }
      },
      close: (ws: Bun.ServerWebSocket<LiveAudioSocketData>, code: number, reason: string) => {
        ws.data.relay?.handleSocketClosed(code, reason);
        ws.data.relay = null;
      },
    };
  }

  async handleTranscribe(request: Request): Promise<Response> {
    const capability = this.getVoiceSttCapability();
    if (capability === false) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Voice transcription is not enabled on this backend",
      });
    }

    const model = new URL(request.url).searchParams.get("model") ?? undefined;
    if (model !== undefined) {
      const advertised = typeof capability === "object" ? capability.models : [];
      if (!advertised.some((m) => m.id === model)) {
        return problemResponse(400, "invalid_request", {
          detail: "Unknown or unavailable STT model",
        });
      }
    }

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > DEFAULT_MAX_AUDIO_BYTES) {
        return problemResponse(413, "payload_too_large", {
          detail: `Audio payload exceeds maximum size of ${DEFAULT_MAX_AUDIO_BYTES} bytes`,
        });
      }
    }

    const contentType = request.headers.get("content-type") ?? "";
    try {
      normalizeAudioMimeType(contentType);
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "Unsupported audio Content-Type header";
      return problemResponse(415, "invalid_request", {
        title: "Unsupported Media Type",
        detail,
      });
    }

    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength === 0) {
      return problemResponse(400, "invalid_request", { detail: "Empty audio payload" });
    }
    if (bytes.byteLength > DEFAULT_MAX_AUDIO_BYTES) {
      return problemResponse(413, "payload_too_large", {
        detail: `Audio payload exceeds maximum size of ${DEFAULT_MAX_AUDIO_BYTES} bytes`,
      });
    }

    try {
      const text = this.deps.transcribeBuffer
        ? await this.deps.transcribeBuffer({ bytes, contentType }, { model })
        : await transcribeAudioBuffer(
            { bytes, contentType },
            this.deps.voiceConfig as VoiceConfig,
            this.deps.voiceDeps,
            { model },
          );
      return jsonResponse({ text });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(
        `[unharness] /transcribe failed (${contentType}, ${bytes.byteLength} bytes): ${detail}`,
      );
      if (error instanceof VoiceTranscriptionError) {
        switch (error.code) {
          case "unsupported_media_type":
            return problemResponse(415, "invalid_request", {
              title: "Unsupported Media Type",
              detail: error.message,
            });
          case "empty_audio":
          case "invalid_model":
            return problemResponse(400, "invalid_request", { detail: error.message });
          case "payload_too_large":
          case "duration_exceeded":
            return problemResponse(413, "payload_too_large", { detail: error.message });
          case "provider_unavailable":
            return problemResponse(501, "capability_unsupported", { detail: error.message });
          case "transcription_failed":
            return problemResponse(502, "invalid_request", {
              title: "Transcription Failed",
              detail: error.message,
            });
        }
      }
      return problemResponse(500, "invalid_request", {
        title: "Transcription Failed",
        detail: error instanceof Error ? error.message : "Audio transcription failed",
      });
    }
  }

  handleAudioUpgrade(
    request: Request,
    server: Pick<ReturnType<typeof Bun.serve<LiveAudioSocketData>>, "upgrade">,
    sessionId: string,
    callId: string,
  ): Response {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceTransports.includes("websocket")) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice WebSocket transport is not enabled on this backend",
      });
    }

    const originCheck = validateWebSocketOrigin(request, this.deps.getAllowedOrigins());
    if (!originCheck.ok) {
      return problemResponse(403, "forbidden", {
        title: originCheck.problem.title,
        detail: originCheck.problem.detail,
      });
    }

    const call = this.activeLiveCalls.get(callId);
    if (!call || call.sessionId !== sessionId || call.transport !== "websocket") {
      return problemResponse(404, "not_found", {
        detail: `Active WebSocket Live Voice call "${callId}" not found for session "${sessionId}"`,
      });
    }

    const upgraded = server.upgrade(request, {
      data: {
        sessionId,
        callId,
        relay: null,
      },
    });
    if (!upgraded) {
      return problemResponse(400, "invalid_request", {
        detail: "WebSocket upgrade required",
      });
    }
    return undefined as unknown as Response;
  }

  async handleCreateCall(sessionId: string, request: Request, deviceId: string): Promise<Response> {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceConfig || !this.liveVoiceProvider) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice is not enabled or provider credentials are unavailable",
      });
    }

    const runtime = this.deps.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    if (runtime.log.isArchived()) {
      return problemResponse(409, "invalid_request", {
        detail: `Session "${sessionId}" is archived`,
      });
    }

    const body = await this.deps.readJsonBody(request, 256 * 1024);
    if (!body.ok) return body.response;

    const parsed = CreateLiveCallRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }
    const req = parsed.data;

    const lvConfig = this.liveVoiceConfig;
    let provider = this.liveVoiceProvider;
    let resolvedVoice: string | undefined = req.voice ?? lvConfig.voice;
    const catalog = this.liveVoiceCatalog;
    let selectedModel: ResolvedLiveVoiceModel | undefined;

    if (catalog) {
      const targetModelId = req.model ?? catalog.defaultModel.id;
      selectedModel = catalog.models.find((m) => m.id === targetModelId);
      if (!selectedModel) {
        return problemResponse(400, "invalid_request", {
          detail: `Unsupported Live Voice model "${targetModelId}"`,
        });
      }
      if (!selectedModel.transports.includes(req.transport)) {
        return problemResponse(501, "capability_unsupported", {
          detail: `Live Voice transport "${req.transport}" is not enabled for model "${selectedModel.id}"`,
        });
      }
      if (selectedModel.voices.length === 0) {
        resolvedVoice = undefined;
      } else {
        if (req.voice !== undefined && !selectedModel.voices.some((v) => v.id === req.voice)) {
          return problemResponse(400, "invalid_request", {
            detail: `Unsupported Live Voice voice "${req.voice}" for model "${selectedModel.id}"`,
          });
        }
        resolvedVoice =
          req.voice ??
          (selectedModel.id === catalog.defaultModel.id ? catalog.defaultVoice : undefined) ??
          selectedModel.defaultVoice ??
          selectedModel.voices[0]?.id;
      }
      provider = this.getProviderForCatalogModel(selectedModel);
    } else if (!this.liveVoiceTransports.includes(req.transport)) {
      return problemResponse(501, "capability_unsupported", {
        detail: `Live Voice transport "${req.transport}" is not enabled on this backend`,
      });
    }

    const dailyBudgetCheck = this.deps.checkLiveVoiceDailyBudget(
      this.deps.now(),
      lvConfig.daily_budget_minutes,
    );
    if (!dailyBudgetCheck.ok) {
      return problemResponse(429, "rate_limited", {
        detail: dailyBudgetCheck.trip.notice,
      });
    }

    let execution: Awaited<ReturnType<IdempotencyStore["execute"]>>;
    try {
      execution = await this.deps.idempotency.execute<CreateLiveCallResponse>(
        {
          deviceId,
          route: `POST /sessions/${sessionId}/live/calls`,
          idempotencyKey: req.idempotency_key,
        },
        req,
        async () => {
          let previousMemory: LiveCallMemorySnapshot | undefined;
          const existing = this.activeLiveCallBySession.get(sessionId);
          if (existing && !existing.controller.isEnded()) {
            previousMemory = existing.controller.exportMemory();
            this.closeRelays(existing, 1000, "transferred");
            this.liveAudioTickets.revokeForCall(existing.callId);
            await existing.controller.end("transferred");
          }

          const callId = `call_${randomBase64Url(12)}`;
          const voice = resolvedVoice;
          const baseInstructions = buildLiveVoiceInstructions(this.deps.soulPrompt, {
            allowSpokenQuestionAnswers: lvConfig.allow_spoken_question_answers,
          });
          const instructions = buildResumeInstructions(baseInstructions, previousMemory);

          let providerSession: LiveProviderSession;
          let responseBody: CreateLiveCallResponse;
          let audioSink: LiveAudioSink | undefined;
          let audioStream: AsyncIterable<Uint8Array> | undefined;
          let providerSampleRate: number | undefined;
          let clientSampleRate: number | undefined;
          let encoding: LiveVoiceAudioEncoding | undefined;

          if (req.transport === "webrtc") {
            if (!provider.startWebRtcCall) {
              throw new LiveVoiceProblemError(
                501,
                "capability_unsupported",
                "Configured Live Voice provider does not support WebRTC",
              );
            }
            const started = await provider.startWebRtcCall({
              sdpOffer: req.sdp_offer,
              instructions,
              voice,
              sessionId,
            });
            providerSession = started.session;
            const expiresAt = new Date(
              this.deps.now() + lvConfig.max_call_minutes * 60_000,
            ).toISOString();
            responseBody = {
              call_id: callId,
              transport: "webrtc",
              sdp_answer: started.sdpAnswer,
              expires_at: expiresAt,
            };
          } else {
            if (!provider.startWebSocketCall) {
              throw new LiveVoiceProblemError(
                501,
                "capability_unsupported",
                "Configured Live Voice provider does not support WebSocket audio",
              );
            }
            let started: Awaited<ReturnType<NonNullable<LiveVoiceProvider["startWebSocketCall"]>>>;
            try {
              started = await provider.startWebSocketCall({ instructions, voice, sessionId });
            } catch (error) {
              if (selectedModel?.provider !== "openrouter" || !catalog) throw error;
              const fallback = findDirectOpenAiFallback(catalog, selectedModel, "websocket");
              if (!fallback) {
                throw new LiveVoiceProblemError(
                  502,
                  "invalid_request",
                  describeOpenRouterHandshakeFailure(selectedModel, error),
                );
              }
              console.warn(
                `[unharness] OpenRouter Realtime handshake failed for ${selectedModel.id}; falling back to ${fallback.id}: ${error instanceof Error ? error.message : String(error)}`,
              );
              const fallbackProvider = this.getProviderForCatalogModel(fallback);
              if (!fallbackProvider.startWebSocketCall) throw error;
              started = await fallbackProvider.startWebSocketCall({
                instructions,
                voice,
                sessionId,
              });
              provider = fallbackProvider;
              selectedModel = fallback;
            }
            providerSession = started.session;
            audioSink = started.audioSink;
            audioStream = started.audioStream;
            providerSampleRate = started.sampleRate;
            clientSampleRate = lvConfig.sample_rate;
            encoding = started.encoding;

            const issued = await this.liveAudioTickets.issue({
              sessionId,
              callId,
              deviceId,
            });
            responseBody = {
              call_id: callId,
              transport: "websocket",
              audio_path: `${USP_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/live/calls/${encodeURIComponent(callId)}/audio`,
              audio_ticket: issued.ticket,
              sample_rate: clientSampleRate,
              encoding,
              expires_at: issued.expires_at,
            };
          }

          const contextPolicy = createAgentLiveContextPolicy({
            restrictedHosts: this.deps.restrictedHosts,
            allowRestrictedContext:
              lvConfig.provider === "self_hosted" && lvConfig.allow_restricted_context,
          });

          const pendingTurnRequestIds = new Map<string, { messageId: string; requestId: string }>();

          const traceSink: LiveCallTraceSink = {
            appendDelegatedTurn: async (turn) => {
              this.liveDelegationCounter += 1;
              const messageId = `msg_lv_${randomBase64Url(8)}`;
              const requestId = `live:${callId}:${this.liveDelegationCounter}`;
              pendingTurnRequestIds.set(`${turn.turnId}:${turn.task}`, {
                messageId,
                requestId,
              });
              this.deps.markEmittedRequestId(requestId);
              const busy = this.deps.isSessionBusy(runtime);
              const disposition = busy ? (turn.mode === "steer" ? "steered" : "queued") : "started";
              this.deps.emitDurableEvent(
                {
                  type: "message.created",
                  messageId,
                  role: "user",
                  origin: "user",
                  channel: LIVE_VOICE_CHANNEL,
                  disposition,
                  parts: [{ type: "text", text: turn.task }],
                },
                sessionId,
              );
            },
            appendCallSummary: async (summary) => {
              const markdownBytes = new TextEncoder().encode(summary.markdown);
              const artifact = await this.deps.putArtifact({
                sessionId,
                kind: "markdown",
                title: summary.title,
                mimeType: "text/markdown",
                data: markdownBytes,
                inlinePreview: summary.markdown.slice(0, 500),
              });
              const messageId = `msg_lv_end_${randomBase64Url(8)}`;
              this.deps.emitDurableEvent(
                {
                  type: "artifact.created",
                  artifactId: artifact.id,
                  messageId,
                  kind: "markdown",
                  title: summary.title,
                  mimeType: "text/markdown",
                  byteSize: markdownBytes.byteLength,
                  etag: artifact.etag,
                  inlinePreview: summary.markdown.slice(0, 500),
                },
                sessionId,
              );
              this.deps.emitDurableEvent(
                {
                  type: "message.created",
                  messageId,
                  role: "system",
                  origin: "user",
                  channel: LIVE_VOICE_CHANNEL,
                  parts: [{ type: "artifact", artifactId: artifact.id }],
                },
                sessionId,
              );
            },
          };

          const backend: LiveCallBackendBridge = {
            delegate: async (input) => {
              const turnKey = `${input.turnId}:${input.task}`;
              const tracked = pendingTurnRequestIds.get(turnKey);
              pendingTurnRequestIds.delete(turnKey);
              const messageId = tracked?.messageId ?? `msg_lv_${randomBase64Url(8)}`;
              const requestId =
                tracked?.requestId ?? `live:${callId}:${++this.liveDelegationCounter}`;
              if (!tracked) {
                this.deps.markEmittedRequestId(requestId);
              }

              await this.deps
                .acknowledgeEscalations("all", LIVE_VOICE_CHANNEL, sessionId)
                .catch(() => {});

              const textSections: string[] = [input.task];
              if (
                input.userTranscript.trim().length > 0 &&
                input.userTranscript.trim() !== input.task.trim()
              ) {
                textSections.push(
                  `[User verbatim transcript (provenance: user_stated)]\n${input.userTranscript.trim()}`,
                );
              }
              if (provider instanceof CascadedLiveVoiceProvider) {
                textSections.push(CASCADED_SPOKEN_REPLY_HINT);
              }
              const preparedAttachments: PreparedAttachment[] = [];
              for (const staged of input.stagedContext) {
                if (staged.text?.trim()) {
                  textSections.push(`[Staged note]\n${staged.text.trim()}`);
                }
                if (staged.attachments && staged.attachments.length > 0) {
                  for (const att of staged.attachments) {
                    const bytes = new Uint8Array(Buffer.from(att.data, "base64"));
                    const prepared = await prepareAttachment(
                      bytes,
                      {
                        filename: att.name,
                        mimeType: att.mime_type,
                        maxBytes: this.deps.maxAttachmentBytes,
                        acceptedTypes: ACCEPTED_ATTACHMENT_TYPES,
                      },
                      this.deps.mediaDeps,
                    );
                    preparedAttachments.push(prepared);
                  }
                }
              }

              const composedText = textSections.join("\n\n");
              const content: UserInput =
                preparedAttachments.length > 0
                  ? composeAttachmentUserInput(composedText, preparedAttachments)
                  : composedText;

              const busy = this.deps.isSessionBusy(runtime);
              const disposition = busy
                ? input.mode === "steer"
                  ? "steered"
                  : "queued"
                : "started";
              if (!busy) {
                runtime.pendingRunStart = true;
              }
              const delegateSpan = this.deps.openDelegateSpan(
                sanitizeSpanAttributes({
                  [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
                  [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
                  [AGENT_ATTRS.CALLER]: "live_voice",
                  [AGENT_ATTRS.SESSION_ID]: sessionId,
                  [AGENT_ATTRS.LIVE_VOICE_CALL_ID]: callId,
                  [AGENT_ATTRS.LIVE_VOICE_PROVIDER]: provider.id,
                  [AGENT_ATTRS.LIVE_VOICE_TRANSPORT]: req.transport,
                }),
              );
              this.deps.registerPendingSpanParent(sessionId, delegateSpan.asParentRef());
              const submitted = await this.deps.submitAndWait({
                requestId,
                content,
                whenBusy: input.mode === "steer" ? "steer" : "followUp",
                sessionId,
              });
              void submitted
                .wait()
                .catch(() => {
                  runtime.pendingRunStart = false;
                })
                .finally(() => {
                  delegateSpan.end();
                });
              return { messageId, disposition };
            },
            cancelCurrent: async () => {
              await this.deps.stopSession(false, sessionId);
            },
            cancelSubagent: async () => {
              await this.deps.stopSession(true, sessionId);
            },
            ...(lvConfig.allow_spoken_question_answers
              ? {
                  answerQuestion: async (input) => {
                    const messageId = `msg_lv_q_${randomBase64Url(8)}`;
                    const answerResult = this.deps.answerQuestion(input.questionId, {
                      sessionId,
                      text: input.answer,
                      optionIds: input.optionId ? [input.optionId] : undefined,
                      answerMessageId: messageId,
                      resolvedBy: deviceId,
                      now: this.deps.now(),
                    });
                    // The controller reports a throw to the voice model as not recorded.
                    if (!answerResult.ok) {
                      // The store just closed it, so no expiry sweep will clear open cards.
                      if (answerResult.error === "expired") {
                        this.deps.emitDurableEvent(
                          {
                            type: "question.resolved",
                            sessionId,
                            questionId: input.questionId,
                            status: "expired",
                          },
                          sessionId,
                        );
                      }
                      throw new Error("Spoken answer was not recorded");
                    }
                    const requestId = `live:${callId}:q:${++this.liveDelegationCounter}`;
                    this.deps.markEmittedRequestId(requestId);
                    const llmText = formatQuestionAnswer(
                      input.questionId,
                      answerResult.matchedOptions,
                      answerResult.answerText,
                    );
                    // The answer is stored, so a failed append must not throw: the controller
                    // would report it as not recorded.
                    const appendAnswerEvent = (event: DurableSessionEvent["data"]): void => {
                      try {
                        this.deps.emitDurableEvent(event, sessionId);
                      } catch {
                        console.warn(
                          `[unharness] spoken answer event not saved call=${callId} event=${event.type}`,
                        );
                      }
                    };
                    // Runs once, whether or not the turn starts, so open cards always close.
                    let answerShown = false;
                    const showAnswer = (): void => {
                      if (answerShown) return;
                      answerShown = true;
                      appendAnswerEvent({
                        type: "message.created",
                        messageId,
                        role: "user",
                        origin: "user",
                        channel: LIVE_VOICE_CHANNEL,
                        replyTo: input.questionId,
                        ...(answerResult.matchedOptions.length > 0
                          ? { optionIds: answerResult.matchedOptions.map((opt) => opt.id) }
                          : {}),
                        parts: [{ type: "text", text: answerResult.answerText }],
                      });
                      appendAnswerEvent({
                        type: "question.resolved",
                        sessionId,
                        questionId: input.questionId,
                        status: "answered",
                        answerMessageId: messageId,
                        resolvedBy: deviceId,
                      });
                    };
                    try {
                      const submitted = await this.deps.submitAndWait({
                        requestId,
                        content: llmText,
                        whenBusy: "followUp",
                        sessionId,
                        beforeSubmit: showAnswer,
                      });
                      void submitted.wait().catch(() => {});
                    } catch {
                      // Stored, so a throw here would wrongly report it as not recorded.
                      showAnswer();
                      console.warn(
                        `[unharness] spoken answer recorded but its turn did not start call=${callId}`,
                      );
                      return { followUpStarted: false };
                    }
                  },
                }
              : {}),
            getStatus: () => ({
              activeRun: this.deps.isSessionBusy(runtime),
              queuedCount: runtime.queuedMessages.length,
              activeSubagentCount: 0,
              pendingApprovals: this.deps.countPendingApprovals(this.deps.now(), sessionId),
            }),
          };

          const unsubProviderLog = providerSession.onEvent((ev) => {
            if (ev.type === "error") {
              console.error(
                `[unharness] live voice provider error call=${callId} provider=${provider.id} fatal=${String(ev.fatal)}${ev.code ? ` code=${ev.code}` : ""}: ${ev.message}`,
              );
            } else if (ev.type === "disconnected") {
              console.warn(
                `[unharness] live voice provider disconnected call=${callId} provider=${provider.id}${ev.reason ? ` reason=${ev.reason}` : ""}`,
              );
            }
          });

          const callSpan = this.deps.openCallSpan?.(
            sanitizeSpanAttributes({
              [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
              [GEN_AI_ATTRS.OPERATION_NAME]: "live_voice",
              [GEN_AI_ATTRS.SYSTEM]: provider.id,
              [GEN_AI_ATTRS.REQUEST_MODEL]: req.transport,
              [AGENT_ATTRS.CALLER]: "live_voice",
              [AGENT_ATTRS.SESSION_ID]: sessionId,
              [AGENT_ATTRS.LIVE_VOICE_CALL_ID]: callId,
              [AGENT_ATTRS.LIVE_VOICE_PROVIDER]: provider.id,
              [AGENT_ATTRS.LIVE_VOICE_TRANSPORT]: req.transport,
            }),
          );
          let callCostUsd = 0;

          const controller = new LiveCallController({
            callId,
            sessionId,
            deviceId,
            transport: req.transport,
            voice,
            providerSession,
            backend,
            contextPolicy,
            initialMemory: previousMemory,
            defaultBusyMode: this.deps.defaultBusyMode,
            idleTimeoutMs: lvConfig.idle_timeout_seconds * 1000,
            maxDurationMs: lvConfig.max_call_minutes * 60_000,
            disconnectTimeoutMs: lvConfig.disconnect_timeout_seconds * 1000,
            ...(this.liveMeteringIntervalMs !== undefined
              ? { meteringIntervalMs: this.liveMeteringIntervalMs }
              : {}),
            now: this.deps.now,
            events: {
              onStarted: (ev) => {
                runtime.log.emitLiveStarted(ev);
              },
              onStatus: (ev) => {
                this.liveCallRegistry.updateStatus(callId, ev);
                runtime.log.emitLiveStatus(ev);
              },
              onTranscript: (ev) => {
                runtime.log.emitLiveTranscript(ev);
              },
              onComposerPull: (ev) => {
                runtime.log.emitLiveComposerPull(ev);
              },
              onEnded: (ev) => {
                unsubProviderLog();
                if (ev.reason === "error" || ev.reason === "disconnected") {
                  console.warn(
                    `[unharness] live voice call ended call=${callId} provider=${provider.id} reason=${ev.reason} duration=${ev.duration_seconds}s${ev.detail ? ` detail=${ev.detail}` : ""}`,
                  );
                }
                if (callSpan && !callSpan.isSettled()) {
                  callSpan.end(
                    ev.reason === "error"
                      ? {
                          status: "error",
                          error: {
                            name: "LiveVoiceCallError",
                            message:
                              typeof ev.detail === "string" && ev.detail.trim()
                                ? ev.detail
                                : "Live Voice call ended with error",
                          },
                        }
                      : { status: "ok" },
                  );
                }
                runtime.log.emitLiveEnded(ev);
                this.cleanupLiveCallState(callId, sessionId);
              },
            },
            traceSink,
            onActionRejected: (record) => {
              console.warn(
                `[unharness] live voice action rejected call=${callId} kind=${record.action.kind} reason=${record.reason}`,
              );
            },
            onMeter: (sample) => {
              const deltaCostUsd = estimateLiveVoiceCostUsd(selectedModel, sample.deltaSeconds);
              callCostUsd += deltaCostUsd;
              if (callSpan && !callSpan.isSettled()) {
                callSpan.setAttributes(
                  sanitizeSpanAttributes({
                    [AGENT_ATTRS.COST_USD]: callCostUsd,
                    [AGENT_ATTRS.COST_SOURCE]: callCostUsd > 0 ? "estimate" : "none",
                  }),
                );
              }
              this.deps.recordLiveVoiceSeconds(
                provider.id,
                req.transport,
                sample.deltaSeconds,
                this.deps.now(),
                deltaCostUsd,
              );
              if (!sample.final) {
                const meterCheck = this.deps.checkLiveVoiceDailyBudget(
                  this.deps.now(),
                  lvConfig.daily_budget_minutes,
                );
                if (!meterCheck.ok) {
                  this.trackLiveCallEnd(controller.end("max_duration", meterCheck.trip.notice));
                }
              }
            },
          });

          const activeState: ActiveLiveCallState = {
            callId,
            sessionId,
            deviceId,
            transport: req.transport,
            providerId: provider.id,
            controller,
            contextPolicy,
            providerSession,
            relays: new Set(),
            audioSink,
            audioStream,
            providerSampleRate,
            clientSampleRate,
            encoding,
            ...(callSpan ? { callSpan } : {}),
          };

          this.liveCallRegistry.startOrTransfer({
            callId,
            sessionId,
            deviceId,
            transport: req.transport,
            voice,
          });
          this.activeLiveCalls.set(callId, activeState);
          this.activeLiveCallBySession.set(sessionId, activeState);
          this.deps.recordLiveVoiceCallStart(provider.id, req.transport, this.deps.now());

          controller.start();
          return responseBody;
        },
      );
    } catch (error) {
      if (error instanceof LiveVoiceProblemError) {
        return problemResponse(error.status, error.code, { detail: error.detail });
      }
      return problemResponse(502, "invalid_request", {
        title: "Live Voice Provider Error",
        detail: error instanceof Error ? error.message : "Failed to start Live Voice call",
      });
    }

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }

    return jsonResponse(execution.value, 201);
  }

  async handleStageContext(
    sessionId: string,
    callId: string,
    request: Request,
    deviceId: string,
  ): Promise<Response> {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceConfig?.context_staging) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice context staging is not enabled on this backend",
      });
    }

    const runtime = this.deps.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }

    const maxBodyBytes = Math.max(
      256 * 1024,
      Math.ceil(this.deps.maxAttachmentBytes * 1.5) + 65_536,
    );
    const body = await this.deps.readJsonBody(request, maxBodyBytes);
    if (!body.ok) return body.response;

    const parsed = StageLiveCallContextRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }
    const req = parsed.data;

    const activeCall = this.activeLiveCalls.get(callId);
    if (!activeCall || activeCall.sessionId !== sessionId || activeCall.controller.isEnded()) {
      return problemResponse(404, "not_found", {
        detail: `Active Live Voice call "${callId}" not found`,
      });
    }

    if (req.attachments && req.attachments.length > 0) {
      for (const att of req.attachments) {
        const bytes = new Uint8Array(Buffer.from(att.data, "base64"));
        try {
          await prepareAttachment(
            bytes,
            {
              filename: att.name,
              mimeType: att.mime_type,
              maxBytes: this.deps.maxAttachmentBytes,
              acceptedTypes: ACCEPTED_ATTACHMENT_TYPES,
            },
            this.deps.mediaDeps,
          );
        } catch (error) {
          if (error instanceof AttachmentError) {
            if (error.code === "too_large") {
              return problemResponse(413, "payload_too_large", { detail: error.message });
            }
            if (error.code === "unsupported_media_type") {
              return problemResponse(415, "unsupported_media_type", { detail: error.message });
            }
            return problemResponse(400, "invalid_request", { detail: error.message });
          }
          return problemResponse(400, "invalid_request", {
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const execution = await this.deps.idempotency.execute<StageLiveCallContextResponse>(
      {
        deviceId,
        route: `POST /sessions/${sessionId}/live/calls/${callId}/context`,
        idempotencyKey: req.idempotency_key,
      },
      req,
      async () => {
        if (req.empty === true && req.pull_id !== undefined) {
          activeCall.controller.resolveEmptyComposerPull(req.pull_id);
          return {
            call_id: callId,
            empty: true,
          };
        }
        const staged = await activeCall.controller.stageContext({
          text: req.text,
          attachments: req.attachments,
          pullId: req.pull_id,
        });
        return {
          staged_id: staged.stagedId,
          call_id: callId,
        };
      },
    );

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }

    return jsonResponse(execution.value, 202);
  }

  async handleUnstageContext(
    sessionId: string,
    callId: string,
    stagedId: string,
  ): Promise<Response> {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceConfig?.context_staging) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice context staging is not enabled on this backend",
      });
    }

    if (!this.deps.getSessionRuntime(sessionId)) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }

    const activeCall = this.activeLiveCalls.get(callId);
    if (!activeCall || activeCall.sessionId !== sessionId || activeCall.controller.isEnded()) {
      return problemResponse(404, "not_found", {
        detail: `Active Live Voice call "${callId}" not found`,
      });
    }

    activeCall.controller.unstageContext(stagedId);
    return new Response(null, { status: 204 });
  }

  async handleUpdateComposerPresence(
    sessionId: string,
    callId: string,
    request: Request,
  ): Promise<Response> {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceConfig?.context_staging) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice context staging is not enabled on this backend",
      });
    }

    if (!this.deps.getSessionRuntime(sessionId)) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }

    const activeCall = this.activeLiveCalls.get(callId);
    if (!activeCall || activeCall.sessionId !== sessionId || activeCall.controller.isEnded()) {
      return problemResponse(404, "not_found", {
        detail: `Active Live Voice call "${callId}" not found`,
      });
    }

    const body = await this.deps.readJsonBody(request, 64 * 1024);
    if (!body.ok) return body.response;

    const parsed = LiveComposerPresenceSchema.safeParse(body.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    await activeCall.controller.updateComposerPresence(parsed.data);
    return new Response(null, { status: 204 });
  }

  async handleEndCall(sessionId: string, callId: string): Promise<Response> {
    if (!this.isLiveVoiceEnabled()) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice is not enabled on this backend",
      });
    }

    if (!this.deps.getSessionRuntime(sessionId)) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }

    const activeCall = this.activeLiveCalls.get(callId);
    if (!activeCall || activeCall.sessionId !== sessionId) {
      return new Response(null, { status: 204 });
    }

    this.closeRelays(activeCall, 1000, "ended");
    this.liveAudioTickets.revokeForCall(callId);
    await activeCall.controller.end("ended");
    return new Response(null, { status: 204 });
  }
}
