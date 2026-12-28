import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramChannel } from "./telegram.ts";
import {
  normalizeAudioMimeType,
  resolveAvailableSttCatalog,
  transcribeAudioBuffer,
  transcribeAudioFile,
  transcribeWithCloudProvider,
  VoiceTranscriptionError,
} from "./voice.ts";

describe("Telegram voice note transcription", () => {
  it("transcribes with whisper-cli via ffmpeg conversion and enforces cloud fallback opt-in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-voice-"));
    const audioPath = join(dir, "note.ogg");
    const modelPath = join(dir, "ggml-base.en.bin");
    await writeFile(audioPath, "synthetic-ogg");
    await writeFile(modelPath, "synthetic-model");

    try {
      const calls: string[][] = [];
      const text = await transcribeAudioFile(
        audioPath,
        {
          enabled: true,
          provider: "auto",
          mlx_model: "mlx-community/whisper-small.en-mlx",
          whisper_cpp_model: modelPath,
          openai_model: "gpt-4o-mini-transcribe",
          allow_cloud_fallback: false,
        },
        {
          which: (bin) => (bin === "whisper-cli" || bin === "ffmpeg" ? `/usr/bin/${bin}` : null),
          runner: {
            exec: async (argv) => {
              calls.push([...argv]);
              if (argv[0]?.endsWith("whisper-cli")) {
                return { exitCode: 0, stdout: "  Buy milk tomorrow morning \n", stderr: "" };
              }
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          },
        },
      );
      expect(text).toBe("Buy milk tomorrow morning");
      expect(calls.length).toBe(2);
      expect(calls[0]?.[0]).toContain("ffmpeg");
      expect(calls[1]?.[0]).toContain("whisper-cli");

      // Without local tools and allow_cloud_fallback=false, fails closed (never leaks audio to cloud).
      await expect(
        transcribeAudioFile(
          audioPath,
          {
            enabled: true,
            provider: "auto",
            mlx_model: "mlx-community/whisper-small.en-mlx",
            openai_model: "gpt-4o-mini-transcribe",
            allow_cloud_fallback: false,
          },
          { which: () => null, openAiApiKey: "synthetic-key" },
        ),
      ).rejects.toThrow(/No local Whisper CLI found/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("downloads authorized Telegram voice note, transcribes it, and forwards to onMessage", async () => {
    const db = new Database(":memory:");
    const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
    let receivedText = "";

    const channel = new TelegramChannel({
      token: "123:synthetic",
      allowedUsers: ["42"],
      db,
      transcribeVoice: async () => "check my calendar for Friday",
      fetchImpl: async (url, init) => {
        if (url.includes("/file/bot")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        }
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sent.push({ method, body });
        if (method === "getFile") {
          return new Response(
            JSON.stringify({ ok: true, result: { file_id: "f1", file_path: "voice/v1.oga" } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      },
    });

    await channel.handleUpdate(
      {
        update_id: 10,
        message: {
          message_id: 77,
          from: { id: 42 },
          chat: { id: 999, type: "private" },
          date: 1700000000,
          voice: { file_id: "f1", duration: 4, file_size: 1024 },
        },
      },
      {
        onMessage: async (msg) => {
          receivedText = msg.text;
          return "You are free Friday afternoon.";
        },
        onApprovalDecision: async () => "ok",
      },
    );

    expect(receivedText).toBe("[Voice note] check my calendar for Friday");
    expect(sent.some((s) => s.method === "getFile")).toBe(true);
    expect(
      sent.some(
        (s) => s.method === "sendMessage" && s.body.text === "You are free Friday afternoon.",
      ),
    ).toBe(true);
    db.close();
  });

  it("disables keepalive and retries transient ECONNRESET on Telegram voice download", async () => {
    const db = new Database(":memory:");
    let getFileCalls = 0;
    let downloadCalls = 0;
    let receivedText = "";
    const keepaliveFlags: Array<boolean | undefined> = [];

    const channel = new TelegramChannel({
      token: "123:synthetic",
      allowedUsers: ["42"],
      db,
      transcribeVoice: async () => "retry succeeded",
      fetchImpl: async (url, init) => {
        keepaliveFlags.push(init?.keepalive);
        if (url.includes("/file/bot")) {
          downloadCalls += 1;
          if (downloadCalls === 1) {
            throw new Error(
              "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass verbose: true in the second argument to fetch()",
            );
          }
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        }
        const method = url.split("/").pop() ?? "";
        if (method === "getFile") {
          getFileCalls += 1;
          if (getFileCalls === 1) {
            throw new Error("ECONNRESET: The socket connection was closed unexpectedly.");
          }
          return new Response(
            JSON.stringify({ ok: true, result: { file_id: "f1", file_path: "voice/v1.oga" } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      },
    });

    try {
      await channel.handleUpdate(
        {
          update_id: 11,
          message: {
            message_id: 78,
            from: { id: 42 },
            chat: { id: 999, type: "private" },
            date: 1700000001,
            voice: { file_id: "f1", duration: 3, file_size: 512 },
          },
        },
        {
          onMessage: async (msg) => {
            receivedText = msg.text;
            return "Got it.";
          },
          onApprovalDecision: async () => "ok",
        },
      );

      expect(getFileCalls).toBe(2);
      expect(downloadCalls).toBe(2);
      expect(receivedText).toBe("[Voice note] retry succeeded");
      expect(keepaliveFlags.length).toBeGreaterThan(0);
      expect(keepaliveFlags.every((flag) => flag === false)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("Channel-neutral audio buffer transcription", () => {
  const baseConfig = {
    enabled: true,
    provider: "auto" as const,
    mlx_model: "mlx-community/whisper-small.en-mlx",
    openai_model: "gpt-4o-mini-transcribe",
    allow_cloud_fallback: false,
  };

  it("normalizes supported browser and Telegram MIME types and rejects unsupported ones", () => {
    expect(normalizeAudioMimeType("audio/webm;codecs=opus")).toEqual({
      mimeType: "audio/webm",
      extension: ".webm",
    });
    expect(normalizeAudioMimeType("Audio/WebM; codecs=opus")).toEqual({
      mimeType: "audio/webm",
      extension: ".webm",
    });
    expect(normalizeAudioMimeType('audio/mp4; codecs="mp4a.40.2"')).toEqual({
      mimeType: "audio/mp4",
      extension: ".mp4",
    });
    expect(normalizeAudioMimeType("audio/m4a")).toEqual({
      mimeType: "audio/m4a",
      extension: ".m4a",
    });
    expect(normalizeAudioMimeType("audio/x-m4a")).toEqual({
      mimeType: "audio/m4a",
      extension: ".m4a",
    });
    expect(normalizeAudioMimeType("audio/ogg; codecs=opus")).toEqual({
      mimeType: "audio/ogg",
      extension: ".ogg",
    });

    for (const bad of ["", "text/plain", "audio/mpeg", "video/mp4", "audio/webm\r\n;x=1"]) {
      let caught: unknown;
      try {
        normalizeAudioMimeType(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(VoiceTranscriptionError);
      expect((caught as VoiceTranscriptionError).code).toBe("unsupported_media_type");
    }
  });

  it("passes through browser Opus to mlx_whisper and transcodes iOS Safari AAC via ffmpeg + whisper-cli", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "agent-voice-buf-"));
    const modelDir = await mkdtemp(join(tmpdir(), "agent-voice-model-"));
    const modelPath = join(modelDir, "ggml-base.en.bin");
    await writeFile(modelPath, "synthetic-model");

    try {
      const mlxCalls: string[][] = [];
      const opusText = await transcribeAudioBuffer(
        {
          bytes: new Uint8Array([1, 2, 3, 4]),
          contentType: "audio/webm;codecs=opus",
        },
        baseConfig,
        {
          tempRoot,
          which: (bin) => (bin === "mlx_whisper" ? "/usr/local/bin/mlx_whisper" : null),
          runner: {
            exec: async (argv) => {
              mlxCalls.push([...argv]);
              return { exitCode: 0, stdout: "browser opus transcript\n", stderr: "" };
            },
          },
        },
      );
      expect(opusText).toBe("browser opus transcript");
      expect(mlxCalls.length).toBe(1);
      expect(mlxCalls[0]?.[0]).toBe("/usr/local/bin/mlx_whisper");
      expect(mlxCalls[0]?.[1]).toMatch(/\.webm$/);
      expect(await readdir(tempRoot)).toEqual([]);

      const wcppCalls: string[][] = [];
      const aacText = await transcribeAudioBuffer(
        {
          bytes: new Uint8Array([5, 6, 7, 8]),
          contentType: "audio/mp4",
        },
        { ...baseConfig, whisper_cpp_model: modelPath },
        {
          tempRoot,
          which: (bin) => (bin === "whisper-cli" || bin === "ffmpeg" ? `/usr/bin/${bin}` : null),
          runner: {
            exec: async (argv) => {
              wcppCalls.push([...argv]);
              if (argv[0]?.endsWith("whisper-cli")) {
                return { exitCode: 0, stdout: "safari aac transcript\n", stderr: "" };
              }
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          },
        },
      );
      expect(aacText).toBe("safari aac transcript");
      expect(wcppCalls.length).toBe(2);
      expect(wcppCalls[0]?.[0]).toBe("/usr/bin/ffmpeg");
      expect(wcppCalls[0]?.[5]).toMatch(/\.mp4$/);
      expect(wcppCalls[1]?.[0]).toBe("/usr/bin/whisper-cli");
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(modelDir, { recursive: true, force: true });
    }
  });

  it("rejects empty payloads, byte-cap overflows, and duration overflows before spawning transcription", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "agent-voice-bounds-"));
    let execCalled = false;

    try {
      const runner = {
        exec: async () => {
          execCalled = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      };

      const expectErrorCode = async (
        fn: () => Promise<unknown>,
        code: VoiceTranscriptionError["code"],
      ) => {
        let caught: unknown;
        try {
          await fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(VoiceTranscriptionError);
        expect((caught as VoiceTranscriptionError).code).toBe(code);
      };

      await expectErrorCode(
        () =>
          transcribeAudioBuffer(
            { bytes: new Uint8Array(0), contentType: "audio/ogg" },
            baseConfig,
            { tempRoot, runner },
          ),
        "empty_audio",
      );

      await expectErrorCode(
        () =>
          transcribeAudioBuffer(
            { bytes: new Uint8Array(1025), contentType: "audio/webm;codecs=opus" },
            baseConfig,
            { tempRoot, runner },
            { maxBytes: 1024 },
          ),
        "payload_too_large",
      );

      await expectErrorCode(
        () =>
          transcribeAudioBuffer(
            { bytes: new Uint8Array(16), contentType: "audio/mp4", durationSeconds: 301 },
            baseConfig,
            { tempRoot, runner },
            { maxDurationSeconds: 300 },
          ),
        "duration_exceeded",
      );

      expect(execCalled).toBe(false);
      expect(await readdir(tempRoot)).toEqual([]);

      // Duration probed via ffprobe also enforces maxDurationSeconds and cleans up temp files.
      await expectErrorCode(
        () =>
          transcribeAudioBuffer(
            { bytes: new Uint8Array(16), contentType: "audio/m4a" },
            baseConfig,
            {
              tempRoot,
              which: (bin) =>
                bin === "ffprobe" || bin === "mlx_whisper" ? `/usr/bin/${bin}` : null,
              runner: {
                exec: async (argv) => {
                  if (argv[0]?.endsWith("ffprobe")) {
                    return { exitCode: 0, stdout: "420.5\n", stderr: "" };
                  }
                  throw new Error("mlx_whisper should not run when duration exceeds limit");
                },
              },
            },
            { maxDurationSeconds: 300 },
          ),
        "duration_exceeded",
      );
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("guarantees temp-file cleanup when ffmpeg or transcriber subprocesses fail", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "agent-voice-cleanup-"));
    const modelDir = await mkdtemp(join(tmpdir(), "agent-voice-cleanup-model-"));
    const modelPath = join(modelDir, "ggml-base.en.bin");
    await writeFile(modelPath, "synthetic-model");

    try {
      await expect(
        transcribeAudioBuffer(
          { bytes: new Uint8Array([9, 8, 7]), contentType: "audio/webm;codecs=opus" },
          { ...baseConfig, whisper_cpp_model: modelPath },
          {
            tempRoot,
            which: (bin) => (bin === "whisper-cli" || bin === "ffmpeg" ? `/usr/bin/${bin}` : null),
            runner: {
              exec: async () => ({ exitCode: 1, stdout: "", stderr: "corrupt stream" }),
            },
          },
        ),
      ).rejects.toThrow(/ffmpeg audio conversion failed/);
      expect(await readdir(tempRoot)).toEqual([]);

      await expect(
        transcribeAudioBuffer(
          { bytes: new Uint8Array([9, 8, 7]), contentType: "audio/ogg" },
          { ...baseConfig, provider: "mlx_whisper" },
          {
            tempRoot,
            which: (bin) => (bin === "mlx_whisper" ? "/usr/local/bin/mlx_whisper" : null),
            runner: {
              exec: async () => {
                throw new Error("subprocess crashed");
              },
            },
          },
        ),
      ).rejects.toThrow(/subprocess crashed/);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(modelDir, { recursive: true, force: true });
    }
  });

  it("prioritizes OpenRouter over OpenAI for cloud STT fallback when both keys are present", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "agent-voice-cloud-"));
    const endpoints: string[] = [];
    const fetchImpl = async (url: string) => {
      endpoints.push(url);
      return new Response(JSON.stringify({ text: `from:${url}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const viaOpenRouter = await transcribeAudioBuffer(
        { bytes: new Uint8Array([1, 2, 3]), contentType: "audio/mp4" },
        { ...baseConfig, allow_cloud_fallback: true },
        {
          tempRoot,
          which: () => null,
          openRouterApiKey: "sk-or-test-key",
          openAiApiKey: "sk-openai-test-key",
          fetchImpl,
        },
      );
      expect(viaOpenRouter).toBe("from:https://openrouter.ai/api/v1/audio/transcriptions");

      const viaOpenAi = await transcribeAudioBuffer(
        { bytes: new Uint8Array([1, 2, 3]), contentType: "audio/mp4" },
        { ...baseConfig, allow_cloud_fallback: true },
        {
          tempRoot,
          which: () => null,
          openRouterApiKey: "",
          openAiApiKey: "sk-openai-test-key",
          fetchImpl,
        },
      );
      expect(viaOpenAi).toBe("from:https://api.openai.com/v1/audio/transcriptions");
      expect(endpoints).toEqual([
        "https://openrouter.ai/api/v1/audio/transcriptions",
        "https://api.openai.com/v1/audio/transcriptions",
      ]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("falls back to OpenAI when OpenRouter fails in auto mode and surfaces error detail otherwise", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "agent-voice-fallback-"));
    const fetchImpl = async (url: string) => {
      if (url.includes("openrouter.ai")) {
        return new Response(
          JSON.stringify({
            error: { message: "0 endpoints available: ZDR violation (account settings)" },
          }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ text: "openai fallback ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const recovered = await transcribeAudioBuffer(
        { bytes: new Uint8Array([1, 2, 3]), contentType: "audio/webm" },
        { ...baseConfig, allow_cloud_fallback: true },
        {
          tempRoot,
          which: () => null,
          openRouterApiKey: "sk-or-test-key",
          openAiApiKey: "sk-openai-test-key",
          fetchImpl,
        },
      );
      expect(recovered).toBe("openai fallback ok");

      await expect(
        transcribeAudioBuffer(
          { bytes: new Uint8Array([1, 2, 3]), contentType: "audio/webm" },
          { ...baseConfig, allow_cloud_fallback: true },
          {
            tempRoot,
            which: () => null,
            openRouterApiKey: "sk-or-test-key",
            openAiApiKey: "",
            fetchImpl,
          },
        ),
      ).rejects.toThrow(
        /OpenRouter transcription failed \(HTTP 404\): 0 endpoints available: ZDR violation/,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("STT model catalog and direct cloud adapters", () => {
  const baseConfig = {
    enabled: true,
    provider: "auto" as const,
    mlx_model: "mlx-community/whisper-small.en-mlx",
    openai_model: "gpt-4o-mini-transcribe",
    allow_cloud_fallback: false,
  };
  const allKeys = {
    OPENROUTER_API_KEY: "sk-or-synthetic",
    OPENAI_API_KEY: "sk-openai-synthetic",
    DEEPGRAM_API_KEY: "dg-synthetic",
    ELEVENLABS_API_KEY: "el-synthetic",
  };
  const ids = (catalog: ReturnType<typeof resolveAvailableSttCatalog>) =>
    catalog?.capability.models.map((m) => m.id);

  it("resolves models from local binaries and present keys, gates cloud, and fails closed", () => {
    const none = { which: () => null, env: {} };
    expect(resolveAvailableSttCatalog(baseConfig, none)).toBeNull();
    // Keys alone never expose cloud STT without an explicit cloud opt-in.
    expect(resolveAvailableSttCatalog(baseConfig, { which: () => null, env: allKeys })).toBeNull();

    const cloud = resolveAvailableSttCatalog(
      { ...baseConfig, allow_cloud_fallback: true },
      { which: () => null, env: allKeys },
    );
    expect(ids(cloud)).toEqual([
      "openrouter:openai/whisper-large-v3-turbo",
      "openai:gpt-4o-mini-transcribe",
      "deepgram:nova-3",
      "elevenlabs:scribe_v2",
    ]);
    expect(cloud?.capability.default_model).toBe("openrouter:openai/whisper-large-v3-turbo");

    const local = resolveAvailableSttCatalog(
      { ...baseConfig, allow_cloud_fallback: true },
      {
        which: (bin) => (bin === "mlx_whisper" ? "/usr/bin/mlx_whisper" : null),
        env: { DEEPGRAM_API_KEY: "dg-synthetic" },
      },
    );
    expect(ids(local)).toEqual(["local:mlx_whisper", "deepgram:nova-3"]);
    expect(local?.capability.default_model).toBe("local:mlx_whisper");

    // A cloud provider is an explicit opt-in: keyed cloud models list, provider is default.
    const deepgram = resolveAvailableSttCatalog(
      { ...baseConfig, provider: "deepgram" },
      { which: () => null, env: { DEEPGRAM_API_KEY: "dg", ELEVENLABS_API_KEY: "el" } },
    );
    expect(ids(deepgram)).toEqual(["deepgram:nova-3", "elevenlabs:scribe_v2"]);
    expect(deepgram?.capability.default_model).toBe("deepgram:nova-3");

    expect(
      resolveAvailableSttCatalog(
        { ...baseConfig, enabled: false, allow_cloud_fallback: true },
        { which: () => null, env: allKeys },
      ),
    ).toBeNull();
  });

  it("routes explicit Deepgram and ElevenLabs selections with bounded, secret-free requests", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "agent-voice-direct-"));
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes("deepgram")) {
        return Response.json({
          metadata: { duration: 30 },
          results: { channels: [{ alternatives: [{ transcript: " deepgram text " }] }] },
        });
      }
      if (url.includes("openrouter.ai")) {
        return Response.json({
          text: "openrouter text",
          usage: { seconds: 15, input_tokens: 120, output_tokens: 24, cost: 0.0042 },
        });
      }
      return Response.json({
        text: "elevenlabs text",
        words: [{ end: 12 }],
      });
    };
    const recordedUsage: Array<{
      provider: string;
      model: string;
      durationSeconds: number;
      costUsd: number;
      costSource: string;
      inputTokens?: number;
      outputTokens?: number;
    }> = [];
    const deps = {
      tempRoot,
      which: () => null,
      env: allKeys,
      fetchImpl,
      onUsage: (u: (typeof recordedUsage)[number]) => recordedUsage.push(u),
    };
    const config = { ...baseConfig, allow_cloud_fallback: true };
    const audio = { bytes: new Uint8Array([1, 2, 3]), contentType: "audio/x-m4a" };

    try {
      expect(await transcribeAudioBuffer(audio, config, deps, { model: "deepgram:nova-3" })).toBe(
        "deepgram text",
      );
      const dg = calls[0] as { url: string; init: RequestInit };
      expect(dg.url).toBe("https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true");
      const dgHeaders = dg.init.headers as Record<string, string>;
      expect(dgHeaders.Authorization).toBe("Token dg-synthetic");
      expect(dgHeaders["Content-Type"]).toBe("audio/mp4");
      expect(dg.init.signal).toBeInstanceOf(AbortSignal);

      expect(
        await transcribeAudioBuffer(audio, config, deps, { model: "elevenlabs:scribe_v2" }),
      ).toBe("elevenlabs text");
      const el = calls[1] as { url: string; init: RequestInit };
      expect(el.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
      expect((el.init.headers as Record<string, string>)["xi-api-key"]).toBe("el-synthetic");
      expect((el.init.body as FormData).get("model_id")).toBe("scribe_v2");
      expect(el.init.signal).toBeInstanceOf(AbortSignal);

      expect(
        await transcribeAudioBuffer(audio, config, deps, {
          model: "openrouter:openai/whisper-large-v3-turbo",
        }),
      ).toBe("openrouter text");
      expect(calls.length).toBe(3);

      expect(recordedUsage).toEqual([
        {
          provider: "deepgram",
          model: "nova-3",
          durationSeconds: 30,
          costUsd: (30 / 60) * 0.0043,
          costSource: "estimate",
        },
        {
          provider: "elevenlabs",
          model: "scribe_v2",
          durationSeconds: 12,
          costUsd: (12 / 60) * 0.0067,
          costSource: "estimate",
        },
        {
          provider: "openrouter",
          model: "openai/whisper-large-v3-turbo",
          durationSeconds: 15,
          inputTokens: 120,
          outputTokens: 24,
          costUsd: 0.0042,
          costSource: "provider",
        },
      ]);

      // Unknown or cloud-gated models fail closed before any request.
      await expect(
        transcribeAudioBuffer(audio, config, deps, { model: "deepgram:nova-9" }),
      ).rejects.toMatchObject({ code: "invalid_model" });
      await expect(
        transcribeAudioBuffer(audio, baseConfig, deps, { model: "deepgram:nova-3" }),
      ).rejects.toMatchObject({ code: "invalid_model" });
      expect(calls.length).toBe(3);
      expect(await readdir(tempRoot)).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("validates input before upload and keeps timeouts and errors free of API keys", async () => {
    let fetched = 0;
    const neverFetch = async () => {
      fetched += 1;
      return Response.json({ text: "" });
    };
    const req = { bytes: new Uint8Array([1, 2]), apiKey: "dg-secret-key", model: "nova-3" };

    await expect(
      transcribeWithCloudProvider(
        "deepgram",
        { ...req, contentType: "text/plain" },
        { fetchImpl: neverFetch },
      ),
    ).rejects.toMatchObject({ code: "unsupported_media_type" });
    await expect(
      transcribeWithCloudProvider(
        "elevenlabs",
        { ...req, bytes: new Uint8Array(2048), contentType: "audio/webm" },
        { fetchImpl: neverFetch, maxBytes: 1024 },
      ),
    ).rejects.toMatchObject({ code: "payload_too_large" });
    expect(fetched).toBe(0);

    const echoKey = async () =>
      Response.json(
        { err_msg: "bad", message: "Invalid credentials dg-secret-key" },
        { status: 401 },
      );
    const rejected = transcribeWithCloudProvider(
      "deepgram",
      { ...req, contentType: "audio/ogg" },
      { fetchImpl: echoKey },
    );
    await expect(rejected).rejects.toThrow(
      "Deepgram transcription failed (HTTP 401): Invalid credentials [redacted]",
    );

    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const timedOut = await transcribeWithCloudProvider(
      "elevenlabs",
      { ...req, apiKey: "el-secret-key", contentType: "audio/mp4" },
      { fetchImpl: hang, timeoutMs: 20 },
    ).catch((error: unknown) => error);
    expect(timedOut).toBeInstanceOf(VoiceTranscriptionError);
    expect((timedOut as Error).message).toBe("ElevenLabs transcription timed out after 1s");
  });
});
