import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { TelegramVoiceConfig } from "../config.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";

export type VoiceConfig = TelegramVoiceConfig;

export type VoiceTranscriptionErrorCode =
  | "unsupported_media_type"
  | "empty_audio"
  | "payload_too_large"
  | "duration_exceeded"
  | "provider_unavailable"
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

export interface VoiceTranscriberDeps {
  runner?: CommandRunner;
  which?: (bin: string) => string | null;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  openRouterApiKey?: string;
  openAiApiKey?: string;
  tempRoot?: string;
}

export interface AudioTranscriptionOptions {
  maxBytes?: number;
  maxDurationSeconds?: number;
  durationSeconds?: number;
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

async function extractCloudErrorDetail(response: Response): Promise<string> {
  try {
    const raw = (await response.text()).trim();
    if (!raw) return "";
    let detail = raw;
    try {
      const parsed = JSON.parse(raw) as {
        error?: { message?: unknown } | string;
        message?: unknown;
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

async function transcribeWithCloudEndpoint(
  endpoint: string,
  providerLabel: string,
  audioPath: string,
  mimeType: SupportedAudioMimeType,
  apiKey: string,
  model: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<string> {
  const bytes = await readFile(audioPath);
  const fileName = basename(audioPath);
  const uploadMimeType = mimeType === "audio/m4a" ? "audio/mp4" : mimeType;

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: uploadMimeType }), fileName);
      form.append("model", model);

      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        keepalive: false,
      });
      if (!response.ok) {
        const detail = await extractCloudErrorDetail(response);
        const suffix = detail ? `: ${detail}` : "";
        throw new VoiceTranscriptionError(
          "transcription_failed",
          `${providerLabel} transcription failed (HTTP ${response.status})${suffix}`,
        );
      }
      const json = (await response.json()) as { text?: string };
      return (json.text ?? "").trim();
    } catch (error) {
      lastError = error;
      if (attempt >= 3 || !isTransientNetworkError(error)) {
        throw error;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 150 * attempt));
    }
  }
  throw lastError;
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
 * `ffmpeg` transcoding), with optional opt-in OpenAI cloud fallback.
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

  const fileStat = await stat(resolvedPath);
  assertByteSizeWithinBounds(fileStat.size, maxBytes);
  assertDurationWithinBounds(options.durationSeconds, maxDurationSeconds);

  const runner = deps.runner ?? bunCommandRunner;
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const tempRoot = deps.tempRoot ?? tmpdir();

  const ffprobe = which("ffprobe");
  if (ffprobe) {
    const probedDuration = await probeAudioDuration(resolvedPath, ffprobe, runner);
    if (probedDuration !== null) {
      assertDurationWithinBounds(probedDuration, maxDurationSeconds);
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
        "whisper-cli found, but no ggml model file found. Set channels.telegram.voice.whisper_cpp_model.",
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
      return res.stdout.trim();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  };

  const tryOpenRouter = async (): Promise<string | null> => {
    const key = deps.openRouterApiKey ?? process.env.OPENROUTER_API_KEY?.trim();
    if (!key) return null;
    return transcribeWithCloudEndpoint(
      "https://openrouter.ai/api/v1/audio/transcriptions",
      "OpenRouter",
      resolvedPath,
      format.mimeType,
      key,
      config.openrouter_model ?? DEFAULT_OPENROUTER_STT_MODEL,
      fetchImpl,
    );
  };

  const tryOpenAi = async (): Promise<string | null> => {
    const key = deps.openAiApiKey ?? process.env.OPENAI_API_KEY?.trim();
    if (!key) return null;
    return transcribeWithCloudEndpoint(
      "https://api.openai.com/v1/audio/transcriptions",
      "OpenAI",
      resolvedPath,
      format.mimeType,
      key,
      config.openai_model,
      fetchImpl,
    );
  };

  switch (config.provider) {
    case "mlx_whisper": {
      const text = await tryMlx();
      if (text === null) {
        throw new VoiceTranscriptionError("provider_unavailable", "mlx_whisper not found on PATH");
      }
      return text;
    }
    case "whisper_cpp": {
      const text = await tryWhisperCpp();
      if (text === null) {
        throw new VoiceTranscriptionError("provider_unavailable", "whisper-cli not found on PATH");
      }
      return text;
    }
    case "openrouter": {
      const text = await tryOpenRouter();
      if (text === null) {
        throw new VoiceTranscriptionError(
          "provider_unavailable",
          "OPENROUTER_API_KEY is required for openrouter voice provider",
        );
      }
      return text;
    }
    case "openai": {
      const text = await tryOpenAi();
      if (text === null) {
        throw new VoiceTranscriptionError(
          "provider_unavailable",
          "OPENAI_API_KEY is required for openai voice provider",
        );
      }
      return text;
    }
    case "auto": {
      const mlx = await tryMlx();
      if (mlx !== null) return mlx;
      const wcpp = await tryWhisperCpp();
      if (wcpp !== null) return wcpp;
      if (config.allow_cloud_fallback) {
        let openRouterError: unknown;
        try {
          const openRouter = await tryOpenRouter();
          if (openRouter !== null) return openRouter;
        } catch (error) {
          openRouterError = error;
        }
        const openAi = await tryOpenAi();
        if (openAi !== null) {
          if (openRouterError) {
            console.warn(
              "[voice] OpenRouter transcription failed; fell back to OpenAI:",
              openRouterError instanceof Error ? openRouterError.message : String(openRouterError),
            );
          }
          return openAi;
        }
        if (openRouterError) throw openRouterError;
      }
      throw new VoiceTranscriptionError(
        "provider_unavailable",
        "No local Whisper CLI found (`mlx_whisper` or `whisper-cli`). Install via `uv tool install mlx-whisper` or `brew install whisper-cpp`, or set `channels.telegram.voice.allow_cloud_fallback: true` (or `AGENT_VOICE_ALLOW_CLOUD_FALLBACK=true`) with `OPENROUTER_API_KEY` or `OPENAI_API_KEY`.",
      );
    }
  }
}
