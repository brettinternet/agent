import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { SUPPORTED_PROVIDERS } from "./models.ts";

const ThinkingSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const TelegramVoiceConfigSchema = z.object({
  enabled: z.boolean().default(true),
  provider: z.enum(["auto", "mlx_whisper", "whisper_cpp", "openai"]).default("auto"),
  mlx_model: z.string().min(1).default("mlx-community/whisper-small.en-mlx"),
  whisper_cpp_model: z.string().min(1).optional(),
  openai_model: z.string().min(1).default("gpt-4o-mini-transcribe"),
  allow_cloud_fallback: z.boolean().default(false),
});

export type TelegramVoiceConfig = z.infer<typeof TelegramVoiceConfigSchema>;

export const TelegramMediaConfigSchema = z.object({
  enabled: z.boolean().default(true),
  max_download_mb: z.number().int().min(1).max(20).default(20),
  max_images_per_message: z.number().int().min(1).max(10).default(8),
});

export type TelegramMediaConfig = z.infer<typeof TelegramMediaConfigSchema>;

export const WebConfigSchema = z.object({
  search_enabled: z.boolean().default(true),
  fetch_enabled: z.boolean().default(true),
  search_model: z.string().min(1).default("openai/gpt-4o-mini"),
});

export type WebConfig = z.infer<typeof WebConfigSchema>;

export const McpServerConfigSchema = z.object({
  enabled: z.boolean().default(false),
  command: z.array(z.string().min(1)).min(1),
  cwd: z.string().min(1).optional(),
  allow_tools: z.array(z.string().min(1)).default([]),
  require_approval: z.array(z.string().min(1)).default([]),
  timeout_ms: z.number().int().min(1000).max(120_000).default(20_000),
  env_passthrough: z.array(z.string().min(1)).default([]),
});

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const InboxConfigSchema = z.object({
  enabled: z.boolean().default(false),
  bind: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(8766),
  rate_limit_per_minute: z.number().int().min(1).max(120).default(10),
  retention_days: z.number().int().min(1).max(365).default(30),
});

export type InboxConfig = z.infer<typeof InboxConfigSchema>;

const LAUNCHD_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export const SystemConfigSchema = z.object({
  enabled: z.boolean().default(true),
  outdated_packages: z.boolean().default(false),
  allow_actions: z.boolean().default(false),
  allowed_launchd_labels: z
    .array(z.string().regex(LAUNCHD_LABEL_RE, "invalid launchd label"))
    .max(32)
    .default(["com.local.agent"]),
  disk_paths: z
    .array(
      z
        .string()
        .min(1)
        .max(256)
        .regex(/^\/[^\0]*$/, "disk path must be an absolute path")
        .refine((p) => !p.includes(".."), "disk path must not contain '..'"),
    )
    .max(16)
    .default(["/"]),
});

export type SystemConfig = z.infer<typeof SystemConfigSchema>;

export const ReposConfigSchema = z.object({
  enabled: z.boolean().default(false),
  allowed_roots: z.array(z.string().min(1).max(256)).max(32).default([]),
});

export type ReposConfig = z.infer<typeof ReposConfigSchema>;

export const AgentConfigSchema = z.object({
  model: z
    .object({
      provider: z.enum(SUPPORTED_PROVIDERS).default("faux"),
      id: z.string().min(1).optional(),
      thinking: ThinkingSchema.optional(),
      deep: z
        .object({
          provider: z.enum(SUPPORTED_PROVIDERS).optional(),
          id: z.string().min(1).optional(),
          thinking: ThinkingSchema.optional(),
        })
        .optional(),
    })
    .default({ provider: "faux" }),
  tools: z
    .object({
      lazy_loading: z.boolean().default(false),
    })
    .default({ lazy_loading: false }),
  context: z
    .object({
      max_tokens: z.number().int().min(0).max(500_000).default(60_000),
      keep_recent_tokens: z.number().int().min(1000).max(200_000).default(12_000),
      idle_reset_hours: z.number().min(0).max(168).default(8),
    })
    .default({
      max_tokens: 60_000,
      keep_recent_tokens: 12_000,
      idle_reset_hours: 8,
    }),
  memory: z
    .object({
      core_files: z
        .array(z.string().regex(/^[a-zA-Z0-9._-]+\.md$/))
        .default(["profile.md", "preferences.md", "projects.md", "people.md"]),
      max_core_chars: z.number().int().positive().max(32_000).default(4000),
    })
    .default({
      core_files: ["profile.md", "preferences.md", "projects.md", "people.md"],
      max_core_chars: 4000,
    }),
  policy: z
    .object({
      deny: z.array(z.string().min(1)).default([]),
      approve: z
        .array(z.string().min(1))
        .default([
          "imessage_send",
          "calendar_create",
          "notes_append",
          "reminders_add",
          "reminders_complete",
          "herdr_agent_start",
          "herdr_agent_prompt",
          "herdr_pane_close",
          "system_action",
        ]),
      allow_reminder_lists: z.array(z.string().min(1)).default(["Agent", "Watch"]),
      allow_note_folders: z.array(z.string().min(1)).default([]),
    })
    .default({
      deny: [],
      approve: [
        "imessage_send",
        "calendar_create",
        "notes_append",
        "reminders_add",
        "reminders_complete",
        "herdr_agent_start",
        "herdr_agent_prompt",
        "herdr_pane_close",
        "system_action",
      ],
      allow_reminder_lists: ["Agent", "Watch"],
      allow_note_folders: [],
    }),
  watch: z
    .object({
      local_path: z.string().default(""),
      ingest_enabled: z.boolean().default(false),
      ingest_bind: z.string().min(1).default("127.0.0.1"),
      ingest_port: z.number().int().min(1).max(65535).default(8765),
      retention_days: z.number().int().min(1).max(365).default(14),
      pull_sources: z
        .array(
          z.object({
            host: z
              .string()
              .min(1)
              .max(64)
              .regex(/^[a-zA-Z0-9._-]+$/),
            ssh: z
              .string()
              .min(1)
              .max(128)
              .regex(/^[a-zA-Z0-9][a-zA-Z0-9@._-]*$/),
            path: z
              .string()
              .min(1)
              .max(256)
              .regex(/^(?:~\/|\/)[a-zA-Z0-9/._-]+$/)
              .refine((p) => !p.includes(".."), "path must not contain '..'"),
          }),
        )
        .default([]),
    })
    .default({
      local_path: "",
      ingest_enabled: false,
      ingest_bind: "127.0.0.1",
      ingest_port: 8765,
      retention_days: 14,
      pull_sources: [],
    }),
  channels: z
    .object({
      telegram: z
        .object({
          enabled: z.boolean().default(false),
          poll_timeout_seconds: z.number().int().min(1).max(60).default(30),
          debounce_ms: z.number().int().min(0).max(10_000).default(1200),
          adaptive_debounce: z.boolean().default(false),
          when_busy: z.enum(["steer", "followUp"]).default("steer"),
          voice: TelegramVoiceConfigSchema.default({
            enabled: true,
            provider: "auto",
            mlx_model: "mlx-community/whisper-small.en-mlx",
            openai_model: "gpt-4o-mini-transcribe",
            allow_cloud_fallback: false,
          }),
          media: TelegramMediaConfigSchema.default({
            enabled: true,
            max_download_mb: 20,
            max_images_per_message: 8,
          }),
        })
        .default({
          enabled: false,
          poll_timeout_seconds: 30,
          debounce_ms: 1200,
          adaptive_debounce: false,
          when_busy: "steer",
          voice: {
            enabled: true,
            provider: "auto",
            mlx_model: "mlx-community/whisper-small.en-mlx",
            openai_model: "gpt-4o-mini-transcribe",
            allow_cloud_fallback: false,
          },
          media: {
            enabled: true,
            max_download_mb: 20,
            max_images_per_message: 8,
          },
        }),
      tell: z
        .object({
          enabled: z.boolean().default(true),
          default_level: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
        })
        .default({ enabled: true, default_level: "normal" }),
    })
    .default({
      telegram: {
        enabled: false,
        poll_timeout_seconds: 30,
        debounce_ms: 1200,
        adaptive_debounce: false,
        when_busy: "steer",
        voice: {
          enabled: true,
          provider: "auto",
          mlx_model: "mlx-community/whisper-small.en-mlx",
          openai_model: "gpt-4o-mini-transcribe",
          allow_cloud_fallback: false,
        },
        media: {
          enabled: true,
          max_download_mb: 20,
          max_images_per_message: 8,
        },
      },
      tell: { enabled: true, default_level: "normal" },
    }),
  macos: z
    .object({
      calendar: z.boolean().default(true),
      reminders: z.boolean().default(true),
      contacts: z.boolean().default(true),
      notes: z.boolean().default(true),
      mail: z.boolean().default(false),
      imessage_read: z.boolean().default(false),
      imessage_send: z.boolean().default(false),
      notes_vault_dir: z.string().default(""),
    })
    .default({
      calendar: true,
      reminders: true,
      contacts: true,
      notes: true,
      mail: false,
      imessage_read: false,
      imessage_send: false,
      notes_vault_dir: "",
    }),
  herdr: z
    .object({
      enabled: z.boolean().default(false),
      session: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-zA-Z0-9._-]+$/)
        .default("default"),
      allowed_machines: z.array(z.string().min(1).max(64)).default([]),
      allowed_roots: z.array(z.string().min(1)).default([]),
      allowed_kinds: z.array(z.enum(["pi", "claude", "codex"])).default(["pi", "claude", "codex"]),
      default_kind: z.enum(["pi", "claude", "codex"]).default("pi"),
      default_worktree: z.boolean().default(true),
      ignore_focused: z.boolean().default(true),
    })
    .default({
      enabled: false,
      session: "default",
      allowed_machines: [],
      allowed_roots: [],
      allowed_kinds: ["pi", "claude", "codex"],
      default_kind: "pi",
      default_worktree: true,
      ignore_focused: true,
    }),
  web: WebConfigSchema.default({
    search_enabled: true,
    fetch_enabled: true,
    search_model: "openai/gpt-4o-mini",
  }),
  mcp: z
    .object({
      servers: z
        .record(z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/), McpServerConfigSchema)
        .default({}),
    })
    .default({ servers: {} }),
  inbox: InboxConfigSchema.default({
    enabled: false,
    bind: "127.0.0.1",
    port: 8766,
    rate_limit_per_minute: 10,
    retention_days: 30,
  }),
  system: SystemConfigSchema.default({
    enabled: true,
    outdated_packages: false,
    allow_actions: false,
    allowed_launchd_labels: ["com.local.agent"],
    disk_paths: ["/"],
  }),
  repos: ReposConfigSchema.default({
    enabled: false,
    allowed_roots: [],
  }),
});

export type AgentConfig = z.infer<typeof AgentConfigSchema>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep-merges objects while replacing arrays and primitives (matches ../watch). */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = key in result ? deepMerge(result[key], value) : value;
  }
  return result;
}

function parseYamlFile(path: string): unknown {
  const raw = readFileSync(path, "utf8");
  const parsed = Bun.YAML.parse(raw);
  return parsed ?? {};
}

export function loadConfig(
  rootDir: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): AgentConfig {
  const basePath = join(rootDir, "agent.yaml");
  const localPath = join(rootDir, "agent.local.yaml");

  const base = existsSync(basePath) ? parseYamlFile(basePath) : {};
  const local = existsSync(localPath) ? parseYamlFile(localPath) : {};
  const merged = deepMerge(base, local);
  const parsed = AgentConfigSchema.parse(merged);

  // Environment variables override bind/port safely without placing secrets in YAML.
  if (env.WATCH_INGEST_BIND) parsed.watch.ingest_bind = env.WATCH_INGEST_BIND;
  if (env.WATCH_INGEST_PORT) {
    const port = Number(env.WATCH_INGEST_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid WATCH_INGEST_PORT");
    }
    parsed.watch.ingest_port = port;
  }
  if (env.AGENT_INBOX_BIND) parsed.inbox.bind = env.AGENT_INBOX_BIND;
  if (env.AGENT_INBOX_PORT) {
    const port = Number(env.AGENT_INBOX_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid AGENT_INBOX_PORT");
    }
    parsed.inbox.port = port;
  }

  return parsed;
}

export function resolveLocalPath(rootDir: string, configured: string): string | null {
  const trimmed = configured.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("~/")) {
    const home = process.env.HOME;
    if (!home) throw new Error("HOME is not set");
    return resolve(home, trimmed.slice(2));
  }
  return resolve(rootDir, trimmed);
}

export function loadSoulPrompt(rootDir: string = process.cwd()): string {
  const basePath = join(rootDir, "SOUL.md");
  const localPath = join(rootDir, "SOUL.local.md");
  const parts: string[] = [];
  if (existsSync(basePath)) parts.push(readFileSync(basePath, "utf8").trim());
  if (existsSync(localPath)) parts.push(readFileSync(localPath, "utf8").trim());
  return parts.join("\n\n");
}
