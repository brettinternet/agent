import type { VoiceTtsCapability, VoiceTtsModel, VoiceTtsVoice } from "@unharness/protocol";
import type { UnharnessTtsConfig } from "../config.ts";

export type TtsProviderKind = "openrouter" | "openai";

export type SpeechSynthesisErrorCode =
  | "provider_unavailable"
  | "invalid_request"
  | "no_speakable_text"
  | "synthesis_failed";

export class SpeechSynthesisError extends Error {
  readonly code: SpeechSynthesisErrorCode;

  constructor(code: SpeechSynthesisErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SpeechSynthesisError";
    this.code = code;
  }
}

export interface TtsCatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly provider: TtsProviderKind;
  readonly upstreamModel: string;
  readonly maxChunkChars: number;
  readonly supportsSpeed: boolean;
  readonly defaultVoice: string;
  readonly voices: readonly VoiceTtsVoice[];
}

export interface ResolvedTtsCatalog {
  readonly capability: VoiceTtsCapability;
  readonly entries: readonly TtsCatalogEntry[];
  readonly defaultModel: string;
  readonly defaultVoice: string;
}

export interface TtsUsageRecord {
  readonly provider: TtsProviderKind;
  readonly model: string;
  readonly voice: string;
  readonly characters: number;
  readonly chunks: number;
  readonly costUsd: number;
  readonly costSource: "estimate";
}

export interface SpeechSynthesizerDeps {
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  env?: NodeJS.ProcessEnv;
  /** Optional hook invoked after a successful synthesis with character/cost usage. */
  onUsage?: (usage: TtsUsageRecord) => void;
}

export interface SynthesizeSpeechInput {
  text: string;
  model?: string;
  voice?: string;
  signal?: AbortSignal;
}

export interface SynthesizedSpeech {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly model: string;
  readonly voice: string;
  readonly usage?: TtsUsageRecord;
}

/**
 * Estimated USD for Read Aloud TTS synthesis based on cleaned character count.
 * Rates are per 1M characters.
 */
export function estimateTtsCostUsd(
  provider: TtsProviderKind,
  upstreamModel: string,
  characters: number,
): number {
  if (!Number.isFinite(characters) || characters <= 0) return 0;
  const modelLower = upstreamModel.toLowerCase();
  let usdPerMillionChars: number;
  if (provider === "openai") {
    usdPerMillionChars = modelLower.includes("hd") ? 30 : 15;
  } else if (modelLower.includes("eleven-v4") || modelLower.includes("eleven-multilingual")) {
    usdPerMillionChars = 100;
  } else if (modelLower.includes("eleven")) {
    usdPerMillionChars = 50;
  } else if (modelLower.includes("deepgram/")) {
    usdPerMillionChars = 30;
  } else if (modelLower.includes("inworld/")) {
    usdPerMillionChars = 5;
  } else if (modelLower.includes("kokoro")) {
    usdPerMillionChars = 0.7;
  } else {
    usdPerMillionChars = 30;
  }
  return (characters / 1_000_000) * usdPerMillionChars;
}

const ELEVENLABS_VOICES: readonly VoiceTtsVoice[] = [
  { id: "george", label: "George" },
  { id: "sarah", label: "Sarah" },
  { id: "river", label: "River" },
  { id: "alice", label: "Alice" },
  { id: "liam", label: "Liam" },
  { id: "bella", label: "Bella" },
  { id: "chris", label: "Chris" },
  { id: "matilda", label: "Matilda" },
  { id: "adam", label: "Adam" },
  { id: "jessica", label: "Jessica" },
];

const OPENROUTER_BUILT_IN_MODELS: readonly TtsCatalogEntry[] = [
  {
    id: "elevenlabs/eleven-v4-turbo",
    label: "ElevenLabs v4 Turbo",
    provider: "openrouter",
    upstreamModel: "elevenlabs/eleven-v4-turbo",
    maxChunkChars: 40_000,
    supportsSpeed: false,
    defaultVoice: "george",
    voices: ELEVENLABS_VOICES,
  },
  {
    id: "elevenlabs/eleven-flash-v2.5",
    label: "ElevenLabs Flash v2.5",
    provider: "openrouter",
    upstreamModel: "elevenlabs/eleven-flash-v2.5",
    maxChunkChars: 35_000,
    supportsSpeed: true,
    defaultVoice: "george",
    voices: ELEVENLABS_VOICES,
  },
  {
    id: "deepgram/aura-2",
    label: "Deepgram Aura-2",
    provider: "openrouter",
    upstreamModel: "deepgram/aura-2",
    maxChunkChars: 1_800,
    supportsSpeed: true,
    defaultVoice: "aura-2-thalia-en",
    voices: [
      { id: "aura-2-thalia-en", label: "Thalia" },
      { id: "aura-2-apollo-en", label: "Apollo" },
      { id: "aura-2-orion-en", label: "Orion" },
      { id: "aura-2-luna-en", label: "Luna" },
      { id: "aura-2-athena-en", label: "Athena" },
      { id: "aura-2-arcas-en", label: "Arcas" },
      { id: "aura-2-aurora-en", label: "Aurora" },
      { id: "aura-2-orpheus-en", label: "Orpheus" },
    ],
  },
  {
    id: "deepgram/flux-tts",
    label: "Deepgram Flux",
    provider: "openrouter",
    upstreamModel: "deepgram/flux-tts",
    maxChunkChars: 1_800,
    supportsSpeed: false,
    defaultVoice: "flux-aisha-en",
    voices: [
      { id: "flux-aisha-en", label: "Aisha" },
      { id: "flux-alexis-en", label: "Alexis" },
      { id: "flux-claire-en", label: "Claire" },
      { id: "flux-clark-en", label: "Clark" },
      { id: "flux-cole-en", label: "Cole" },
      { id: "flux-brooke-en", label: "Brooke" },
      { id: "flux-bruce-en", label: "Bruce" },
      { id: "flux-alma-en", label: "Alma" },
    ],
  },
  {
    id: "inworld/inworld-tts-2-flash",
    label: "Inworld TTS-2 Flash",
    provider: "openrouter",
    upstreamModel: "inworld/inworld-tts-2-flash",
    maxChunkChars: 3_600,
    supportsSpeed: false,
    defaultVoice: "Alex",
    voices: [
      { id: "Alex", label: "Alex" },
      { id: "Abby", label: "Abby" },
      { id: "Ada", label: "Ada" },
      { id: "Alistair", label: "Alistair" },
      { id: "Amara", label: "Amara" },
      { id: "Adriana", label: "Adriana" },
    ],
  },
  {
    id: "hexgrad/kokoro-82m",
    label: "Kokoro 82M",
    provider: "openrouter",
    upstreamModel: "hexgrad/kokoro-82m",
    maxChunkChars: 3_600,
    supportsSpeed: false,
    defaultVoice: "af_bella",
    voices: [
      { id: "af_bella", label: "Bella" },
      { id: "af_aoede", label: "Aoede" },
      { id: "af_alloy", label: "Alloy" },
      { id: "af_heart", label: "Heart" },
      { id: "af_nova", label: "Nova" },
      { id: "af_river", label: "River" },
      { id: "am_adam", label: "Adam" },
      { id: "am_liam", label: "Liam" },
    ],
  },
];

const OPENAI_BUILT_IN_MODELS: readonly TtsCatalogEntry[] = [
  {
    id: "openai:gpt-4o-mini-tts",
    label: "OpenAI GPT-4o Mini TTS",
    provider: "openai",
    upstreamModel: "gpt-4o-mini-tts",
    maxChunkChars: 3_800,
    supportsSpeed: true,
    defaultVoice: "marin",
    voices: [
      { id: "marin", label: "Marin" },
      { id: "cedar", label: "Cedar" },
      { id: "alloy", label: "Alloy" },
      { id: "ash", label: "Ash" },
      { id: "coral", label: "Coral" },
      { id: "echo", label: "Echo" },
      { id: "sage", label: "Sage" },
      { id: "shimmer", label: "Shimmer" },
      { id: "verse", label: "Verse" },
      { id: "ballad", label: "Ballad" },
    ],
  },
];

/**
 * Resolve available Read Aloud TTS models and voices dynamically based on which
 * provider API keys are available in `env`. Returns `null` fail-closed when TTS
 * is disabled or no eligible provider key is present.
 */
export function resolveAvailableTtsCatalog(
  config: UnharnessTtsConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTtsCatalog | null {
  if (!config.enabled) return null;

  const hasOpenRouter = Boolean(env.OPENROUTER_API_KEY?.trim());
  const hasOpenAi = Boolean(env.OPENAI_API_KEY?.trim());
  if (!hasOpenRouter && !hasOpenAi) return null;

  const entries: TtsCatalogEntry[] = [];
  if (hasOpenRouter) {
    entries.push(...OPENROUTER_BUILT_IN_MODELS);
  }
  if (hasOpenAi) {
    entries.push(...OPENAI_BUILT_IN_MODELS);
  }

  const configuredModel = config.model.trim();
  const configuredVoice = config.voice.trim();

  // If operator configured a custom model ID or custom voice in config, include it
  // when its provider key is present so local overrides work without editing code.
  const existingIdx = entries.findIndex((e) => e.id === configuredModel);
  if (existingIdx >= 0) {
    const existing = entries[existingIdx];
    if (existing && configuredVoice && !existing.voices.some((v) => v.id === configuredVoice)) {
      entries[existingIdx] = {
        ...existing,
        defaultVoice: configuredVoice,
        voices: [{ id: configuredVoice, label: configuredVoice }, ...existing.voices],
      };
    }
  } else if (configuredModel.startsWith("openai:") && hasOpenAi) {
    const upstream = configuredModel.slice("openai:".length).trim();
    if (upstream) {
      const voice = configuredVoice || "marin";
      entries.unshift({
        id: configuredModel,
        label: `OpenAI ${upstream}`,
        provider: "openai",
        upstreamModel: upstream,
        maxChunkChars: 3_800,
        supportsSpeed: true,
        defaultVoice: voice,
        voices: [{ id: voice, label: voice }],
      });
    }
  } else if (configuredModel.includes("/") && hasOpenRouter) {
    const voice = configuredVoice || "default";
    entries.unshift({
      id: configuredModel,
      label: configuredModel,
      provider: "openrouter",
      upstreamModel: configuredModel,
      maxChunkChars: 1_800,
      supportsSpeed: false,
      defaultVoice: voice,
      voices: [{ id: voice, label: voice }],
    });
  }

  if (entries.length === 0) return null;

  const defaultEntry = entries.find((e) => e.id === configuredModel) ?? entries[0];
  if (!defaultEntry) return null;
  const defaultVoice =
    defaultEntry.voices.find((v) => v.id === configuredVoice)?.id ?? defaultEntry.defaultVoice;

  const protocolModels: VoiceTtsModel[] = entries.map((e) => ({
    id: e.id,
    label: e.label,
    default_voice: e.id === defaultEntry.id ? defaultVoice : e.defaultVoice,
    voices: e.voices.map((v) => ({ id: v.id, label: v.label })),
  }));

  return {
    capability: {
      models: protocolModels,
      default_model: defaultEntry.id,
      default_voice: defaultVoice,
    },
    entries,
    defaultModel: defaultEntry.id,
    defaultVoice,
  };
}

/**
 * Strip Markdown syntax, raw code blocks, and noisy URLs into clean natural prose
 * suitable for speech synthesis, bounded cleanly at `maxChars`.
 */
export function cleanMarkdownForSpeech(raw: string, maxChars = 12_000): string {
  if (!raw.trim()) return "";

  let text = raw
    // Remove fenced code blocks (not useful to read syntax aloud verbatim).
    .replace(/```[\s\S]*?```/g, " ")
    // Replace Markdown images with alt text when present.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    // Convert Markdown links [label](url) to label.
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Replace bare URLs with just their hostname so long query strings aren't spelled out.
    .replace(/https?:\/\/([^\s/]+)[^\s)]*/gi, (_match, host: string) => host.replace(/^www\./i, ""))
    // Strip inline code backticks while keeping the identifier text.
    .replace(/`([^`]+)`/g, "$1")
    // Remove HTML tags if any.
    .replace(/<[^>]+>/g, " ")
    // Remove table separator rows and convert pipe delimiters into pauses.
    .replace(/^\s*\|?[\s:-]+\|[\s|:-]*$/gm, " ")
    .replace(/\|/g, ", ")
    // Remove horizontal rules.
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, " ")
    // Remove heading markers, blockquote markers, and list bullets.
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    // Strip emphasis/strikethrough markers.
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])(\*|_)([^*\n_]+)\2(?=[\s).,!?:;]|$)/g, "$1$3");

  // Normalize blank lines to sentence breaks and collapse excess whitespace.
  text = text
    .replace(/\r\n/g, "\n")
    .replace(/\n{2,}/g, "\n\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim();

  if (text.length <= maxChars) return text;

  const slice = text.slice(0, maxChars);
  const lastSentence = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
    slice.lastIndexOf("\n\n"),
  );
  if (lastSentence >= Math.floor(maxChars * 0.6)) {
    return slice.slice(0, lastSentence + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(" ");
  return (lastSpace > 0 ? slice.slice(0, lastSpace) : slice).trim();
}

/**
 * Split speech text into bounded chunks along paragraph, sentence, or word boundaries.
 */
export function splitTextForTts(text: string, maxChunkChars: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChunkChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxChunkChars) {
    const window = remaining.slice(0, maxChunkChars);
    let cut = Math.max(
      window.lastIndexOf("\n\n"),
      window.lastIndexOf(". "),
      window.lastIndexOf("! "),
      window.lastIndexOf("? "),
      window.lastIndexOf("\n"),
    );
    if (cut >= Math.floor(maxChunkChars * 0.4)) {
      cut += 1;
    } else {
      const spaceIdx = window.lastIndexOf(" ");
      cut = spaceIdx > 0 ? spaceIdx : maxChunkChars;
    }
    const piece = remaining.slice(0, cut).trim();
    if (piece.length > 0) chunks.push(piece);
    remaining = remaining.slice(cut).trim();
  }

  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

const TRANSIENT_NETWORK_RE =
  /\b(ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|ECONNREFUSED|FailedToOpenSocket)\b|socket connection was closed unexpectedly/i;

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  const errRec = error as unknown as { code?: unknown; cause?: { code?: unknown } };
  const code =
    typeof errRec.code === "string"
      ? errRec.code
      : typeof errRec.cause?.code === "string"
        ? errRec.cause.code
        : "";
  return TRANSIENT_NETWORK_RE.test(`${code} ${error.message}`);
}

async function fetchSpeechChunk(
  endpoint: string,
  providerLabel: string,
  apiKey: string,
  payload: Record<string, unknown>,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  let res: Response | undefined;
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify(payload),
        signal,
      });
      if (res.status >= 500 && res.status < 600 && attempt < 2) {
        await Bun.sleep(300);
        continue;
      }
      break;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      if (attempt < 2 && isTransientNetworkError(error)) {
        await Bun.sleep(300);
        continue;
      }
      throw new SpeechSynthesisError(
        "synthesis_failed",
        `${providerLabel} speech request failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  if (!res) {
    throw new SpeechSynthesisError(
      "synthesis_failed",
      `${providerLabel} speech request failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      { cause: lastError },
    );
  }

  if (!res.ok) {
    const errBody = (await res.text().catch(() => "")).slice(0, 300);
    throw new SpeechSynthesisError(
      "synthesis_failed",
      `${providerLabel} speech synthesis failed (${res.status}): ${errBody || res.statusText}`,
    );
  }

  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new SpeechSynthesisError(
      "synthesis_failed",
      `${providerLabel} returned an empty audio payload`,
    );
  }
  return bytes;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Synthesize spoken MP3 audio for an assistant reply using the backend's
 * resolved OpenRouter/OpenAI TTS catalog. Strictly validates requested
 * `model` and `voice` against the available catalog (fail-closed).
 */
export async function synthesizeSpeech(
  input: SynthesizeSpeechInput,
  config: UnharnessTtsConfig,
  deps: SpeechSynthesizerDeps = {},
): Promise<SynthesizedSpeech> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;

  const catalog = resolveAvailableTtsCatalog(config, env);
  if (!catalog) {
    throw new SpeechSynthesisError(
      "provider_unavailable",
      "Read Aloud TTS is disabled or missing OPENROUTER_API_KEY / OPENAI_API_KEY",
    );
  }

  const modelId = input.model?.trim() || catalog.defaultModel;
  const entry = catalog.entries.find((e) => e.id === modelId);
  if (!entry) {
    throw new SpeechSynthesisError("invalid_request", `Unsupported TTS model "${modelId}"`);
  }

  const voiceId =
    input.voice?.trim() ||
    (entry.id === catalog.defaultModel ? catalog.defaultVoice : entry.defaultVoice);
  if (!entry.voices.some((v) => v.id === voiceId)) {
    throw new SpeechSynthesisError(
      "invalid_request",
      `Unsupported voice "${voiceId}" for model "${entry.id}"`,
    );
  }

  const cleaned = cleanMarkdownForSpeech(input.text, config.max_chars);
  if (!cleaned) {
    throw new SpeechSynthesisError("no_speakable_text", "Message has no speakable text");
  }

  const apiKey =
    entry.provider === "openrouter" ? env.OPENROUTER_API_KEY?.trim() : env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new SpeechSynthesisError(
      "provider_unavailable",
      `Missing credentials for TTS provider "${entry.provider}"`,
    );
  }

  const endpoint =
    entry.provider === "openrouter"
      ? "https://openrouter.ai/api/v1/audio/speech"
      : "https://api.openai.com/v1/audio/speech";
  const providerLabel = entry.provider === "openrouter" ? "OpenRouter" : "OpenAI";

  const chunks = splitTextForTts(cleaned, entry.maxChunkChars);
  const audioChunks: Uint8Array[] = [];
  for (const chunk of chunks) {
    const payload: Record<string, unknown> = {
      model: entry.upstreamModel,
      input: chunk,
      voice: voiceId,
      response_format: "mp3",
      ...(config.speed !== undefined && entry.supportsSpeed ? { speed: config.speed } : {}),
    };
    const bytes = await fetchSpeechChunk(
      endpoint,
      providerLabel,
      apiKey,
      payload,
      fetchImpl,
      input.signal,
    );
    audioChunks.push(bytes);
  }

  const usage: TtsUsageRecord = {
    provider: entry.provider,
    model: entry.upstreamModel,
    voice: voiceId,
    characters: cleaned.length,
    chunks: chunks.length,
    costUsd: estimateTtsCostUsd(entry.provider, entry.upstreamModel, cleaned.length),
    costSource: "estimate",
  };
  deps.onUsage?.(usage);

  return {
    bytes: concatBytes(audioChunks),
    contentType: "audio/mpeg",
    model: entry.id,
    voice: voiceId,
    usage,
  };
}
