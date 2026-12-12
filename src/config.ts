import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { SUPPORTED_PROVIDERS } from "./models.ts";

const ThinkingSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const AgentConfigSchema = z.object({
  model: z
    .object({
      provider: z.enum(SUPPORTED_PROVIDERS).default("faux"),
      id: z.string().min(1).optional(),
      thinking: ThinkingSchema.optional(),
    })
    .default({ provider: "faux" }),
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
    })
    .default({
      local_path: "",
      ingest_enabled: false,
      ingest_bind: "127.0.0.1",
      ingest_port: 8765,
      retention_days: 14,
    }),
  channels: z
    .object({
      telegram: z
        .object({
          enabled: z.boolean().default(false),
          poll_timeout_seconds: z.number().int().min(1).max(60).default(30),
        })
        .default({ enabled: false, poll_timeout_seconds: 30 }),
      tell: z
        .object({
          enabled: z.boolean().default(true),
          default_level: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
        })
        .default({ enabled: true, default_level: "normal" }),
    })
    .default({
      telegram: { enabled: false, poll_timeout_seconds: 30 },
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
