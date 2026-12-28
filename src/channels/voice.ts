import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { SttConfig } from "../config.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";

export type VoiceConfig = SttConfig;

export type VoiceTranscriptionErrorCode =
  | "unsupported_media_type"
  | "empty_audio"
  | "payload_too_large"
  | "duration_exceeded"
  | "provider_unavailable"
  | "invalid_model"
  | "transcription_failed";

export class VoiceTranscriptionError extends Error {
  readonly code: VoiceTranscriptionErrorCode;

  constructor(code: VoiceTranscriptionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VoiceTranscriptionError";
    this.code = code;
  }
}

export type SupportedAudioMimeType = "audio/ogg" | "audio/webm" | "audio/mp4" | "audio/m4a";
export type SupportedAudioExtension = ".ogg" | ".webm" | ".mp4" | ".m4a";

export interface NormalizedAudioFormat {
  mimeType: SupportedAudioMimeType;
  extension: SupportedAudioExtension;
}

export const SUPPORTED_AUDIO_MIME_TYPES: readonly SupportedAudioMimeType[] = [
  "audio/ogg",
  "audio/webm",
  "audio/mp4",
  "audio/m4a",
];

export const DEFAULT_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_AUDIO_DURATION_SECONDS = 300;

export interface SttUsageRecord {
  readonly provider: SttProviderKind;
  readonly model: string;
  readonly durationSeconds: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd: number;
  readonly costSource: "provider" | "estimate" | "local";
}

export interface VoiceTranscriberDeps {
  runner?: CommandRunner;
  which?: (bin: string) => string | null;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  openRouterApiKey?: string;
  openAiApiKey?: string;
  deepgramApiKey?: string;
  elevenLabsApiKey?: string;
  /** Environment for provider API keys not passed explicitly (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  tempRoot?: string;
  /** Per-attempt cloud transcription timeout (defaults to `CLOUD_STT_TIMEOUT_MS`). */
  cloudTimeoutMs?: number;
  /** Optional hook invoked after a successful transcription with duration/cost usage. */
  onUsage?: (usage: SttUsageRecord) => void;
}

export interface AudioTranscriptionOptions {
  maxBytes?: number;
  maxDurationSeconds?: number;
  durationSeconds?: number;
  /** Explicit STT catalog model id (`resolveAvailableSttCatalog`); no fallback when set. */
  model?: string;
}

export interface AudioBufferInput {
  bytes: Uint8Array;
  contentType: string;
  durationSeconds?: number;
}

const MIME_ESSENCE_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;

const MIME_TO_FORMAT: Record<string, NormalizedAudioFormat> = {
  "audio/ogg": { mimeType: "audio/ogg", extension: ".ogg" },
  "audio/webm": { mimeType: "audio/webm", extension: ".webm" },
  "audio/mp4": { mimeType: "audio/mp4", extension: ".mp4" },
  "audio/m4a": { mimeType: "audio/m4a", extension: ".m4a" },
  "audio/x-m4a": { mimeType: "audio/m4a", extension: ".m4a" },
};

const EXTENSION_TO_FORMAT: Record<string, NormalizedAudioFormat> = {
  ".ogg": { mimeType: "audio/ogg", extension: ".ogg" },
  ".oga": { mimeType: "audio/ogg", extension: ".ogg" },
  ".webm": { mimeType: "audio/webm", extension: ".webm" },
  ".mp4": { mimeType: "audio/mp4", extension: ".mp4" },
  ".m4a": { mimeType: "audio/m4a", extension: ".m4a" },
};

/**
 * Validates and normalizes an audio `Content-Type` header (stripping parameters
 * such as `;codecs=opus`) into a canonical MIME type and safe file extension.
 */
export function normalizeAudioMimeType(contentType: string): NormalizedAudioFormat {
  const trimmed = contentType.trim();
  if (!trimmed) {
    throw new VoiceTranscriptionError("unsupported_media_type", "Missing audio MIME type");
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new VoiceTranscriptionError("unsupported_media_type", "Invalid audio MIME type");
  }
  const essence = (trimmed.split(";", 1)[0] ?? "").trim().toLowerCase();
  if (!MIME_ESSENCE_RE.test(essence)) {
    throw new VoiceTranscriptionError(
      "unsupported_media_type",
      `Invalid audio MIME type: ${trimmed}`,
    );
  }
  const format = MIME_TO_FORMAT[essence];
  if (!format) {
    throw new VoiceTranscriptionError(
      "unsupported_media_type",
      `Unsupported audio MIME type: ${essence}`,
    );
  }
  return format;
}

function formatForAudioPath(audioPath: string): NormalizedAudioFormat {
  const ext = extname(audioPath).toLowerCase();
  const format = EXTENSION_TO_FORMAT[ext];
  if (!format) {
    throw new VoiceTranscriptionError(
      "unsupported_media_type",
      `Unsupported audio file extension: ${ext || "(none)"}`,
    );
  }
  return format;
}

function assertByteSizeWithinBounds(byteLength: number, maxBytes: number): void {
  if (byteLength === 0) {
    throw new VoiceTranscriptionError("empty_audio", "Audio payload is empty");
  }
  if (byteLength > maxBytes) {
    throw new VoiceTranscriptionError(
      "payload_too_large",
      `Audio payload (${byteLength} bytes) exceeds maximum allowed size of ${maxBytes} bytes`,
    );
  }
}

function assertDurationWithinBounds(
  durationSeconds: number | undefined,
  maxDurationSeconds: number,
): void {
  if (
    typeof durationSeconds === "number" &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > maxDurationSeconds
  ) {
    throw new VoiceTranscriptionError(
      "duration_exceeded",
      `Audio duration (${durationSeconds.toFixed(1)}s) exceeds maximum allowed duration of ${maxDurationSeconds}s`,
    );
  }
}

async function probeAudioDuration(
  audioPath: string,
  ffprobeBin: string,
  runner: CommandRunner,
): Promise<number | null> {
  const res = await runner.exec(
    [
      ffprobeBin,
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      audioPath,
    ],
    { timeoutMs: 10_000 },
  );
  if (res.exitCode !== 0) return null;
  const parsed = Number.parseFloat(res.stdout.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

const DEFAULT_WHISPER_CPP_MODELS = [
  join(homedir(), ".local/share/whisper-cpp/ggml-base.en.bin"),
  join(homedir(), ".local/share/whisper-cpp/ggml-small.en.bin"),
  "/opt/homebrew/share/whisper-cpp/ggml-base.en.bin",
];

function findWhisperCppModel(configured?: string): string | null {
  if (configured?.trim()) {
    const resolved = configured.startsWith("~/")
      ? join(homedir(), configured.slice(2))
      : configured;
    return existsSync(resolved) ? resolved : null;
  }
  for (const candidate of DEFAULT_WHISPER_CPP_MODELS) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const TRANSIENT_NETWORK_RE =
  /\b(ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|ECONNREFUSED|FailedToOpenSocket)\b|socket connection was closed unexpectedly/i;

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && TRANSIENT_NETWORK_RE.test(code)) return true;
  return TRANSIENT_NETWORK_RE.test(error.message);
}

const DEFAULT_OPENROUTER_STT_MODEL = "openai/whisper-large-v3-turbo";
const DEFAULT_DEEPGRAM_STT_MODEL = "nova-3";
const DEFAULT_ELEVENLABS_STT_MODEL = "scribe_v2";

/** Per-attempt bound for cloud transcription requests (upload + response). */
export const CLOUD_STT_TIMEOUT_MS = 120_000;

export type CloudSttProvider = "openrouter" | "openai" | "deepgram" | "elevenlabs";
export type SttProviderKind = "mlx_whisper" | "whisper_cpp" | CloudSttProvider;

/** Cloud providers in automatic fallback order. */
const CLOUD_STT_PROVIDERS: readonly CloudSttProvider[] = [
  "openrouter",
  "openai",
  "deepgram",
  "elevenlabs",
];

const CLOUD_STT_LABELS: Record<CloudSttProvider, string> = {
  openrouter: "OpenRouter",
  openai: "OpenAI",
  deepgram: "Deepgram",
  elevenlabs: "ElevenLabs",
};

const CLOUD_STT_KEY_ENV: Record<CloudSttProvider, string> = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  deepgram: "DEEPGRAM_API_KEY",
  elevenlabs: "ELEVENLABS_API_KEY",
};

const KNOWN_STT_MODEL_LABELS: Record<string, string> = {
  "openrouter:openai/whisper-large-v3-turbo": "Whisper Large v3 Turbo (OpenRouter)",
  "openai:gpt-4o-mini-transcribe": "OpenAI GPT-4o Mini Transcribe",
  "openai:gpt-4o-transcribe": "OpenAI GPT-4o Transcribe",
  "deepgram:nova-3": "Deepgram Nova-3",
  "elevenlabs:scribe_v2": "ElevenLabs Scribe v2",
};

function isCloudSttProvider(provider: string): provider is CloudSttProvider {
  return (CLOUD_STT_PROVIDERS as readonly string[]).includes(provider);
}

function cloudSttModel(provider: CloudSttProvider, config: VoiceConfig): string {
  switch (provider) {
    case "openrouter":
      return config.openrouter_model ?? DEFAULT_OPENROUTER_STT_MODEL;
    case "openai":
      return config.openai_model;
    case "deepgram":
      return config.deepgram_model ?? DEFAULT_DEEPGRAM_STT_MODEL;
    case "elevenlabs":
      return config.elevenlabs_model ?? DEFAULT_ELEVENLABS_STT_MODEL;
  }
}

function cloudSttApiKey(provider: CloudSttProvider, deps: VoiceTranscriberDeps): string | null {
  const explicit = {
    openrouter: deps.openRouterApiKey,
    openai: deps.openAiApiKey,
    deepgram: deps.deepgramApiKey,
    elevenlabs: deps.elevenLabsApiKey,
  }[provider];
  const key = explicit ?? (deps.env ?? process.env)[CLOUD_STT_KEY_ENV[provider]];
  return key?.trim() || null;
}

export interface SttCatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly provider: SttProviderKind;
  readonly upstreamModel: string;
}

/** Mirrors the planned `usp/1` `capabilities.voice_stt` object form. */
export interface VoiceSttCapability {
  models: Array<{ id: string; label: string }>;
  default_model?: string;
}

export interface ResolvedSttCatalog {
  readonly capability: VoiceSttCapability;
  readonly entries: readonly SttCatalogEntry[];
  readonly defaultModel?: string;
}

/**
 * Resolves selectable STT models from local Whisper binaries on PATH and present
 * provider API keys. Cloud models are listed only when cloud STT is permitted
 * (`allow_cloud_fallback: true` or a cloud `provider`). Returns `null`
 * fail-closed when STT is disabled or nothing is available.
 */
export function resolveAvailableSttCatalog(
  config: VoiceConfig,
  deps: VoiceTranscriberDeps = {},
): ResolvedSttCatalog | null {
  if (!config.enabled) return null;
  const which = deps.which ?? ((bin: string) => Bun.which(bin));

  const entries: SttCatalogEntry[] = [];
  if (which("mlx_whisper")) {
    entries.push({
      id: "local:mlx_whisper",
      label: "Local Whisper (MLX)",
      provider: "mlx_whisper",
      upstreamModel: config.mlx_model,
    });
  }
  if (
    (which("whisper-cli") ?? which("whisper-cpp")) &&
    which("ffmpeg") &&
    findWhisperCppModel(config.whisper_cpp_model)
  ) {
    entries.push({
      id: "local:whisper_cpp",
      label: "Local Whisper (whisper.cpp)",
      provider: "whisper_cpp",
      upstreamModel: config.whisper_cpp_model ?? "",
    });
  }
  if (config.allow_cloud_fallback || isCloudSttProvider(config.provider)) {
    for (const provider of CLOUD_STT_PROVIDERS) {
      if (!cloudSttApiKey(provider, deps)) continue;
      const upstreamModel = cloudSttModel(provider, config);
      const id = `${provider}:${upstreamModel}`;
      entries.push({
        id,
        label: KNOWN_STT_MODEL_LABELS[id] ?? `${CLOUD_STT_LABELS[provider]} ${upstreamModel}`,
        provider,
        upstreamModel,
      });
    }
  }
  if (entries.length === 0) return null;

  const defaultEntry =
    config.provider === "auto"
      ? (entries.find((e) => !isCloudSttProvider(e.provider)) ??
        (config.allow_cloud_fallback ? entries[0] : undefined))
      : entries.find((e) => e.provider === config.provider);

  return {
    capability: {
      models: entries.map((e) => ({ id: e.id, label: e.label })),
      ...(defaultEntry ? { default_model: defaultEntry.id } : {}),
    },
    entries,
    ...(defaultEntry ? { defaultModel: defaultEntry.id } : {}),
  };
}

async function extractCloudErrorDetail(response: Response): Promise<string> {
  try {
    const raw = (await response.text()).trim();
    if (!raw) return "";
    let detail = raw;
    try {
      const parsed = JSON.parse(raw) as {
        error?: { message?: unknown } | string;
        message?: unknown;
        detail?: unknown;
      };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        detail = parsed.error.trim();
      } else if (
        parsed.error &&
        typeof parsed.error === "object" &&
        typeof parsed.error.message === "string" &&
        parsed.error.message.trim()
      ) {
        detail = parsed.error.message.trim();
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        detail = parsed.message.trim();
      } else if (
        parsed.detail &&
        typeof parsed.detail === "object" &&
        typeof (parsed.detail as { message?: unknown }).message === "string"
      ) {
        detail = String((parsed.detail as { message: string }).message).trim();
      }
    } catch {
      // Non-JSON error body; keep trimmed raw text.
    }
    const compact = detail.replace(/\s+/g, " ").trim();
    return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
  } catch {
    return "";
  }
}

function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

export interface CloudTranscriptionRequest {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  apiKey: string;
  model: string;
  fileName?: string;
}

export interface CloudTranscriptionOptions {
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  maxBytes?: number;
  durationSeconds?: number;
  onUsage?: (usage: SttUsageRecord) => void;
}

/**
 * Fallback USD/minute estimates for cloud STT providers when the provider response
 * does not report an explicit USD cost.
 */
export function estimateCloudSttCostUsd(
  provider: CloudSttProvider,
  model: string,
  durationSeconds: number,
): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  const modelLower = model.toLowerCase();
  let usdPerMinute: number;
  switch (provider) {
    case "openai":
      usdPerMinute = modelLower.includes("mini") ? 0.003 : 0.006;
      break;
    case "openrouter":
      usdPerMinute = modelLower.includes("mini") ? 0.003 : 0.006;
      break;
    case "deepgram":
      usdPerMinute = 0.0043;
      break;
    case "elevenlabs":
      usdPerMinute = 0.0067;
      break;
  }
  return (durationSeconds / 60) * usdPerMinute;
}

function buildCloudRequest(
  provider: CloudSttProvider,
  req: CloudTranscriptionRequest,
  uploadMimeType: string,
  fileName: string,
): { url: string; init: RequestInit } {
  switch (provider) {
    case "openrouter":
    case "openai": {
      const form = new FormData();
      form.append("file", new Blob([req.bytes], { type: uploadMimeType }), fileName);
      form.append("model", req.model);
      return {
        url:
          provider === "openrouter"
            ? "https://openrouter.ai/api/v1/audio/transcriptions"
            : "https://api.openai.com/v1/audio/transcriptions",
        init: { headers: { Authorization: `Bearer ${req.apiKey}` }, body: form },
      };
    }
    case "deepgram": {
      const query = new URLSearchParams({ model: req.model, smart_format: "true" });
      return {
        url: `https://api.deepgram.com/v1/listen?${query}`,
        init: {
          headers: { Authorization: `Token ${req.apiKey}`, "Content-Type": uploadMimeType },
          body: req.bytes,
        },
      };
    }
    case "elevenlabs": {
      const form = new FormData();
      form.append("file", new Blob([req.bytes], { type: uploadMimeType }), fileName);
      form.append("model_id", req.model);
      return {
        url: "https://api.elevenlabs.io/v1/speech-to-text",
        init: { headers: { "xi-api-key": req.apiKey }, body: form },
      };
    }
  }
}

interface ParsedCloudTranscription {
  readonly text: string;
  readonly durationSeconds?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
}

function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseCloudTranscriptionResult(
  provider: CloudSttProvider,
  json: unknown,
): ParsedCloudTranscription {
  if (provider === "deepgram") {
    const body = json as {
      metadata?: { duration?: unknown };
      results?: { channels?: Array<{ alternatives?: Array<{ transcript?: unknown }> }> };
    };
    const transcript = body?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
    const durationSeconds = readPositiveNumber(body?.metadata?.duration);
    return {
      text: typeof transcript === "string" ? transcript.trim() : "",
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    };
  }
  const body = json as {
    text?: unknown;
    duration?: unknown;
    words?: Array<{ end?: unknown }>;
    usage?: {
      seconds?: unknown;
      input_tokens?: unknown;
      output_tokens?: unknown;
      cost?: unknown;
    };
  };
  let durationSeconds =
    readPositiveNumber(body?.usage?.seconds) ?? readPositiveNumber(body?.duration);
  if (durationSeconds === undefined && Array.isArray(body?.words)) {
    for (let i = body.words.length - 1; i >= 0; i -= 1) {
      const end = readPositiveNumber(body.words[i]?.end);
      if (end !== undefined) {
        durationSeconds = end;
        break;
      }
    }
  }
  const inputTokens = readPositiveNumber(body?.usage?.input_tokens);
  const outputTokens = readPositiveNumber(body?.usage?.output_tokens);
  const costUsd = readPositiveNumber(body?.usage?.cost);
  return {
    text: typeof body?.text === "string" ? body.text.trim() : "",
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(inputTokens !== undefined ? { inputTokens: Math.trunc(inputTokens) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: Math.trunc(outputTokens) } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/**
 * Direct HTTP transcription against OpenRouter, OpenAI, Deepgram, or ElevenLabs.
 * Validates MIME type and byte size before any network call, bounds each attempt
 * with a timeout, retries only transient socket errors, and never includes the
 * API key in thrown errors.
 */
export async function transcribeWithCloudProvider(
  provider: CloudSttProvider,
  req: CloudTranscriptionRequest,
  options: CloudTranscriptionOptions = {},
): Promise<string> {
  const format = normalizeAudioMimeType(req.contentType);
  assertByteSizeWithinBounds(req.bytes.byteLength, options.maxBytes ?? DEFAULT_MAX_AUDIO_BYTES);
  const uploadMimeType = format.mimeType === "audio/m4a" ? "audio/mp4" : format.mimeType;
  const fileName = req.fileName ?? `audio${format.extension}`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? CLOUD_STT_TIMEOUT_MS;
  const label = CLOUD_STT_LABELS[provider];

  for (let attempt = 1; ; attempt += 1) {
    try {
      const { url, init } = buildCloudRequest(provider, req, uploadMimeType, fileName);
      const response = await fetchImpl(url, {
        ...init,
        method: "POST",
        keepalive: false,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        const detail = redactSecret(await extractCloudErrorDetail(response), req.apiKey);
        throw new VoiceTranscriptionError(
          "transcription_failed",
          `${label} transcription failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
        );
      }
      const parsed = parseCloudTranscriptionResult(provider, await response.json());
      const durationSeconds =
        parsed.durationSeconds ??
        (typeof options.durationSeconds === "number" &&
        Number.isFinite(options.durationSeconds) &&
        options.durationSeconds > 0
          ? options.durationSeconds
          : 0);
      const hasProviderCost = parsed.costUsd !== undefined && parsed.costUsd > 0;
      const costUsd = hasProviderCost
        ? (parsed.costUsd as number)
        : estimateCloudSttCostUsd(provider, req.model, durationSeconds);
      options.onUsage?.({
        provider,
        model: req.model,
        durationSeconds,
        ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
        ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
        costUsd,
        costSource: hasProviderCost ? "provider" : "estimate",
      });
      return parsed.text;
    } catch (error) {
      if (error instanceof VoiceTranscriptionError) throw error;
      if (isTimeoutError(error)) {
        throw new VoiceTranscriptionError(
          "transcription_failed",
          `${label} transcription timed out after ${Math.ceil(timeoutMs / 1000)}s`,
        );
      }
      if (attempt < 3 && isTransientNetworkError(error)) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 150 * attempt));
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new VoiceTranscriptionError(
        "transcription_failed",
        `${label} transcription request failed: ${redactSecret(message, req.apiKey)}`,
      );
    }
  }
}

/**
 * Channel-neutral audio buffer transcription for HTTP browser uploads
 * (`audio/webm;codecs=opus`, `audio/mp4`, `audio/m4a`, `audio/ogg`) and
 * downloaded voice notes. Validates MIME type, byte cap, and duration bounds
 * before writing a mode-0600 temp file that is always removed in `finally`.
 */
export async function transcribeAudioBuffer(
  input: AudioBufferInput,
  config: VoiceConfig,
  deps: VoiceTranscriberDeps = {},
  options: AudioTranscriptionOptions = {},
): Promise<string> {
  const format = normalizeAudioMimeType(input.contentType);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_AUDIO_BYTES;
  const maxDurationSeconds = options.maxDurationSeconds ?? DEFAULT_MAX_AUDIO_DURATION_SECONDS;
  const durationSeconds = input.durationSeconds ?? options.durationSeconds;

  assertByteSizeWithinBounds(input.bytes.byteLength, maxBytes);
  assertDurationWithinBounds(durationSeconds, maxDurationSeconds);

  const tempRoot = deps.tempRoot ?? tmpdir();
  const workDir = await mkdtemp(join(tempRoot, "agent-audio-"));
  try {
    const localPath = join(workDir, `audio${format.extension}`);
    await writeFile(localPath, input.bytes, { mode: 0o600 });
    return await transcribeAudioFile(localPath, config, deps, {
      ...options,
      maxBytes,
      maxDurationSeconds,
      durationSeconds,
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Transcribes a local audio file (`.ogg`/`.oga`, `.webm`, `.m4a`, `.mp4`) using
 * Apple Silicon local Whisper (`mlx_whisper` or `whisper-cli` via argv-only
 * `ffmpeg` transcoding) or a cloud provider. `options.model` selects one
 * advertised catalog entry with no fallback; otherwise `config.provider` applies
 * (`auto`: local first, then opt-in cloud fallback).
 */
export async function transcribeAudioFile(
  audioPath: string,
  config: VoiceConfig,
  deps: VoiceTranscriberDeps = {},
  options: AudioTranscriptionOptions = {},
): Promise<string> {
  const format = formatForAudioPath(audioPath);
  const resolvedPath = resolve(audioPath);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_AUDIO_BYTES;
  const maxDurationSeconds = options.maxDurationSeconds ?? DEFAULT_MAX_AUDIO_DURATION_SECONDS;

  let selected: SttCatalogEntry | undefined;
  if (options.model !== undefined) {
    selected = resolveAvailableSttCatalog(config, deps)?.entries.find(
      (e) => e.id === options.model,
    );
    if (!selected) {
      throw new VoiceTranscriptionError(
        "invalid_model",
        `Unknown or unavailable STT model: ${options.model}`,
      );
    }
  }

  const fileStat = await stat(resolvedPath);
  assertByteSizeWithinBounds(fileStat.size, maxBytes);
  assertDurationWithinBounds(options.durationSeconds, maxDurationSeconds);

  const runner = deps.runner ?? bunCommandRunner;
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  const tempRoot = deps.tempRoot ?? tmpdir();

  let resolvedDurationSeconds =
    typeof options.durationSeconds === "number" &&
    Number.isFinite(options.durationSeconds) &&
    options.durationSeconds > 0
      ? options.durationSeconds
      : 0;

  const ffprobe = which("ffprobe");
  if (ffprobe) {
    const probedDuration = await probeAudioDuration(resolvedPath, ffprobe, runner);
    if (probedDuration !== null) {
      assertDurationWithinBounds(probedDuration, maxDurationSeconds);
      resolvedDurationSeconds = probedDuration;
    }
  }

  const tryMlx = async (): Promise<string | null> => {
    const bin = which("mlx_whisper");
    if (!bin) return null;
    const outDir = await mkdtemp(join(tempRoot, "agent-mlx-"));
    try {
      const res = await runner.exec(
        [
          bin,
          resolvedPath,
          "--model",
          config.mlx_model,
          "--output-format",
          "txt",
          "--output-dir",
          outDir,
        ],
        { timeoutMs: 120_000 },
      );
      if (res.exitCode !== 0) {
        throw new VoiceTranscriptionError(
          "transcription_failed",
          `mlx_whisper failed (${res.exitCode}): ${res.stderr.trim()}`,
        );
      }
      const stem = basename(resolvedPath, extname(resolvedPath));
      const txtPath = join(outDir, `${stem}.txt`);
      const text = existsSync(txtPath) ? await readFile(txtPath, "utf8") : res.stdout;
      deps.onUsage?.({
        provider: "mlx_whisper",
        model: config.mlx_model,
        durationSeconds: resolvedDurationSeconds,
        costUsd: 0,
        costSource: "local",
      });
      return text.trim();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  };

  const tryWhisperCpp = async (): Promise<string | null> => {
    const bin = which("whisper-cli") ?? which("whisper-cpp");
    if (!bin) return null;
    const modelPath = findWhisperCppModel(config.whisper_cpp_model);
    if (!modelPath) {
      throw new VoiceTranscriptionError(
        "provider_unavailable",
        "whisper-cli found, but no ggml model file found. Set voice.stt.whisper_cpp_model.",
      );
    }
    const ffmpeg = which("ffmpeg");
    if (!ffmpeg) {
      throw new VoiceTranscriptionError(
        "provider_unavailable",
        "ffmpeg is required to convert voice notes for whisper-cli",
      );
    }

    const workDir = await mkdtemp(join(tempRoot, "agent-wcpp-"));
    try {
      const wavPath = join(workDir, "audio.wav");
      const conv = await runner.exec(
        [
          ffmpeg,
          "-y",
          "-loglevel",
          "error",
          "-i",
          resolvedPath,
          "-ar",
          "16000",
          "-ac",
          "1",
          wavPath,
        ],
        { timeoutMs: 30_000 },
      );
      if (conv.exitCode !== 0) {
        throw new VoiceTranscriptionError(
          "transcription_failed",
          `ffmpeg audio conversion failed: ${conv.stderr.trim()}`,
        );
      }
      if (existsSync(wavPath)) {
        const wavStat = await stat(wavPath);
        const decodedDurationSeconds = Math.max(0, (wavStat.size - 44) / 32_000);
        assertDurationWithinBounds(decodedDurationSeconds, maxDurationSeconds);
        if (decodedDurationSeconds > 0 && resolvedDurationSeconds === 0) {
          resolvedDurationSeconds = decodedDurationSeconds;
        }
      }
      const res = await runner.exec([bin, "-m", modelPath, "-f", wavPath, "-nt", "--no-prints"], {
        timeoutMs: 120_000,
      });
      if (res.exitCode !== 0) {
        throw new VoiceTranscriptionError(
          "transcription_failed",
          `whisper-cli failed (${res.exitCode}): ${res.stderr.trim()}`,
        );
      }
      deps.onUsage?.({
        provider: "whisper_cpp",
        model: basename(modelPath),
        durationSeconds: resolvedDurationSeconds,
        costUsd: 0,
        costSource: "local",
      });
      return res.stdout.trim();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  };

  const tryCloud = async (provider: CloudSttProvider, model: string): Promise<string | null> => {
    const apiKey = cloudSttApiKey(provider, deps);
    if (!apiKey) return null;
    return transcribeWithCloudProvider(
      provider,
      {
        bytes: await readFile(resolvedPath),
        contentType: format.mimeType,
        apiKey,
        model,
        fileName: basename(resolvedPath),
      },
      {
        fetchImpl: deps.fetchImpl,
        timeoutMs: deps.cloudTimeoutMs,
        maxBytes,
        durationSeconds: resolvedDurationSeconds,
        onUsage: deps.onUsage,
      },
    );
  };

  const tryProvider = (provider: SttProviderKind, model?: string): Promise<string | null> => {
    if (provider === "mlx_whisper") return tryMlx();
    if (provider === "whisper_cpp") return tryWhisperCpp();
    return tryCloud(provider, model ?? cloudSttModel(provider, config));
  };

  if (selected) {
    const text = await tryProvider(selected.provider, selected.upstreamModel);
    if (text === null) {
      throw new VoiceTranscriptionError(
        "provider_unavailable",
        `STT model ${selected.id} is no longer available`,
      );
    }
    return text;
  }

  if (config.provider !== "auto") {
    const text = await tryProvider(config.provider);
    if (text === null) {
      throw new VoiceTranscriptionError(
        "provider_unavailable",
        isCloudSttProvider(config.provider)
          ? `${CLOUD_STT_KEY_ENV[config.provider]} is required for ${config.provider} voice provider`
          : `${config.provider === "mlx_whisper" ? "mlx_whisper" : "whisper-cli"} not found on PATH`,
      );
    }
    return text;
  }

  const mlx = await tryMlx();
  if (mlx !== null) return mlx;
  const wcpp = await tryWhisperCpp();
  if (wcpp !== null) return wcpp;
  if (config.allow_cloud_fallback) {
    let firstError: unknown;
    for (const provider of CLOUD_STT_PROVIDERS) {
      try {
        const text = await tryCloud(provider, cloudSttModel(provider, config));
        if (text === null) continue;
        if (firstError) {
          console.warn(
            `[voice] Earlier cloud transcription failed; fell back to ${CLOUD_STT_LABELS[provider]}:`,
            firstError instanceof Error ? firstError.message : String(firstError),
          );
        }
        return text;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  }
  throw new VoiceTranscriptionError(
    "provider_unavailable",
    "No local Whisper CLI found (`mlx_whisper` or `whisper-cli`). Install via `uv tool install mlx-whisper` or `brew install whisper-cpp`, or set `voice.stt.allow_cloud_fallback: true` (or `AGENT_VOICE_ALLOW_CLOUD_FALLBACK=true`) with `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `DEEPGRAM_API_KEY`, or `ELEVENLABS_API_KEY`.",
  );
}
