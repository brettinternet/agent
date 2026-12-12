import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramChannel } from "./telegram.ts";
import { transcribeAudioFile } from "./voice.ts";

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
