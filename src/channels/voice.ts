import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { TelegramVoiceConfig } from "../config.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";

export interface VoiceTranscriberDeps {
  runner?: CommandRunner;
  which?: (bin: string) => string | null;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  openAiApiKey?: string;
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

async function transcribeWithOpenAi(
  audioPath: string,
  apiKey: string,
  model: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<string> {
  const bytes = await readFile(audioPath);
  const fileName = basename(audioPath);

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const form = new FormData();
      form.append("file", new Blob([bytes]), fileName);
      form.append("model", model);

      const response = await fetchImpl("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        keepalive: false,
      });
      if (!response.ok) {
        throw new Error(`OpenAI transcription failed (HTTP ${response.status})`);
      }
      const json = (await response.json()) as { text?: string };
      return (json.text ?? "").trim();
    } catch (error) {
      lastError = error;
      if (attempt >= 3 || !isTransientNetworkError(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
  throw lastError;
}

/**
 * Transcribes a local audio file (e.g. Telegram OGG Opus voice note) using
 * Apple Silicon local Whisper (`mlx_whisper`, `whisper-cli`, or `whisper`),
 * with optional opt-in OpenAI cloud fallback.
 */
export async function transcribeAudioFile(
  audioPath: string,
  config: TelegramVoiceConfig,
  deps: VoiceTranscriberDeps = {},
): Promise<string> {
  const runner = deps.runner ?? bunCommandRunner;
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  const fetchImpl = deps.fetchImpl ?? fetch;

  const tryMlx = async (): Promise<string | null> => {
    const bin = which("mlx_whisper");
    if (!bin) return null;
    const outDir = await mkdtemp(join(tmpdir(), "agent-mlx-"));
    try {
      const res = await runner.exec(
        [
          bin,
          audioPath,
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
        throw new Error(`mlx_whisper failed (${res.exitCode}): ${res.stderr.trim()}`);
      }
      const stem = basename(audioPath, extname(audioPath));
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
      throw new Error(
        "whisper-cli found, but no ggml model file found. Set channels.telegram.voice.whisper_cpp_model.",
      );
    }
    const ffmpeg = which("ffmpeg");
    if (!ffmpeg) throw new Error("ffmpeg is required to convert voice notes for whisper-cli");

    const workDir = await mkdtemp(join(tmpdir(), "agent-wcpp-"));
    try {
      const wavPath = join(workDir, "audio.wav");
      const conv = await runner.exec(
        [ffmpeg, "-y", "-loglevel", "error", "-i", audioPath, "-ar", "16000", "-ac", "1", wavPath],
        { timeoutMs: 30_000 },
      );
      if (conv.exitCode !== 0) {
        throw new Error(`ffmpeg audio conversion failed: ${conv.stderr.trim()}`);
      }
      const res = await runner.exec([bin, "-m", modelPath, "-f", wavPath, "-nt", "--no-prints"], {
        timeoutMs: 120_000,
      });
      if (res.exitCode !== 0) {
        throw new Error(`whisper-cli failed (${res.exitCode}): ${res.stderr.trim()}`);
      }
      return res.stdout.trim();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  };

  const tryOpenAi = async (): Promise<string | null> => {
    const key = deps.openAiApiKey ?? process.env.OPENAI_API_KEY?.trim();
    if (!key) return null;
    return transcribeWithOpenAi(audioPath, key, config.openai_model, fetchImpl);
  };

  switch (config.provider) {
    case "mlx_whisper": {
      const text = await tryMlx();
      if (text === null) throw new Error("mlx_whisper not found on PATH");
      return text;
    }
    case "whisper_cpp": {
      const text = await tryWhisperCpp();
      if (text === null) throw new Error("whisper-cli not found on PATH");
      return text;
    }
    case "openai": {
      const text = await tryOpenAi();
      if (text === null) throw new Error("OPENAI_API_KEY is required for openai voice provider");
      return text;
    }
    case "auto": {
      const mlx = await tryMlx();
      if (mlx !== null) return mlx;
      const wcpp = await tryWhisperCpp();
      if (wcpp !== null) return wcpp;
      if (config.allow_cloud_fallback) {
        const cloud = await tryOpenAi();
        if (cloud !== null) return cloud;
      }
      throw new Error(
        "No local Whisper CLI found (`mlx_whisper` or `whisper-cli`). Install via `uv tool install mlx-whisper` or `brew install whisper-cpp`, or set `channels.telegram.voice.allow_cloud_fallback: true`.",
      );
    }
  }
}
