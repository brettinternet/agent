import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { HA_DOMAIN_RE, HA_ENTITY_ID_RE, HA_SERVICE_REF_RE } from "./home-assistant/tools.ts";
import { validateHomelabStatusFilePath } from "./homelab/tools.ts";
import { validateHomelabEndpointUrl } from "./integrations/http.ts";
import { SUPPORTED_PROVIDERS } from "./models.ts";
import {
  isValidTimezone,
  parseScheduleInput,
  type ScheduleSpec,
  validateScheduleSpec,
} from "./schedules/cron.ts";

const ThinkingSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const TelegramVoiceConfigSchema = z.object({
  enabled: z.boolean().default(true),
  provider: z.enum(["auto", "mlx_whisper", "whisper_cpp", "openrouter", "openai"]).default("auto"),
  mlx_model: z.string().min(1).default("mlx-community/whisper-small.en-mlx"),
  whisper_cpp_model: z.string().min(1).optional(),
  openrouter_model: z.string().min(1).optional(),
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

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MCP_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HTTP_HEADER_NAME_RE = /^[A-Za-z0-9-]{1,128}$/;
const FORBIDDEN_MCP_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "mcp-session-id",
  "mcp-protocol-version",
]);

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function validateHttpUrl(
  rawUrl: string,
  allowInsecureLocal: boolean,
  label: string,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `${label} must be a valid URL`;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return `${label} must use https:// or http://`;
  }
  if (parsed.username || parsed.password) {
    return `${label} must not contain embedded credentials`;
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureLocal) {
    return `${label} using http:// requires a loopback host or allow_insecure_local: true`;
  }
  return null;
}

export function validateMealieBaseUrl(rawUrl: string, allowInsecureLocal: boolean): string | null {
  const err = validateHttpUrl(rawUrl, allowInsecureLocal, "Mealie base_url");
  if (err) return err;
  const parsed = new URL(rawUrl);
  if (parsed.search || parsed.hash) {
    return "Mealie base_url must not contain query parameters or fragments";
  }
  return null;
}

export function validateSparkyFitnessBaseUrl(
  rawUrl: string,
  allowInsecureLocal: boolean,
): string | null {
  const err = validateHttpUrl(rawUrl, allowInsecureLocal, "SparkyFitness base_url");
  if (err) return err;
  const parsed = new URL(rawUrl);
  if (parsed.search || parsed.hash) {
    return "SparkyFitness base_url must not contain query parameters or fragments";
  }
  return null;
}

const GITHUB_OWNER_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const GITHUB_REPO_NAME_RE = /^[a-zA-Z0-9._-]{1,100}$/;

export function validateGithubOwner(rawOwner: string): string | null {
  const trimmed = rawOwner.trim();
  if (!trimmed || !GITHUB_OWNER_RE.test(trimmed)) {
    return `Invalid GitHub owner "${rawOwner}"`;
  }
  return null;
}

export function validateGithubRepoRef(rawRepo: string): string | null {
  const trimmed = rawRepo.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2) {
    return `Invalid GitHub repo "${rawRepo}" (expected "owner/repo")`;
  }
  const [owner, name] = parts;
  if (!owner || !GITHUB_OWNER_RE.test(owner)) {
    return `Invalid GitHub repo owner in "${rawRepo}"`;
  }
  if (!name || !GITHUB_REPO_NAME_RE.test(name) || name === "." || name === "..") {
    return `Invalid GitHub repo name in "${rawRepo}"`;
  }
  return null;
}

export function validateGithubApiBaseUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `GitHub api_base_url is not a valid URL: "${rawUrl}"`;
  }
  if (parsed.protocol !== "https:") {
    return `GitHub api_base_url must use https:// (got ${parsed.protocol})`;
  }
  if (parsed.username || parsed.password) {
    return "GitHub api_base_url must not contain embedded credentials";
  }
  if (parsed.search || parsed.hash) {
    return "GitHub api_base_url must not contain query parameters or fragments";
  }
  return null;
}

export const GithubConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    api_base_url: z.string().max(2048).default("https://api.github.com"),
    allowed_owners: z.array(z.string().min(1).max(100)).max(64).default([]),
    allowed_repos: z.array(z.string().min(3).max(200)).max(256).default([]),
    allow_mutations: z.boolean().default(false),
    token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("GITHUB_TOKEN"),
    timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
    max_output_chars: z.number().int().min(500).max(24_000).default(12_000),
  })
  .superRefine((val, ctx) => {
    const trimmedUrl = val.api_base_url.trim();
    const urlErr = validateGithubApiBaseUrl(trimmedUrl);
    if (urlErr) {
      ctx.addIssue({ code: "custom", path: ["api_base_url"], message: urlErr });
    }
    for (let i = 0; i < val.allowed_owners.length; i++) {
      const err = validateGithubOwner(val.allowed_owners[i] ?? "");
      if (err) {
        ctx.addIssue({ code: "custom", path: ["allowed_owners", i], message: err });
      }
    }
    for (let i = 0; i < val.allowed_repos.length; i++) {
      const err = validateGithubRepoRef(val.allowed_repos[i] ?? "");
      if (err) {
        ctx.addIssue({ code: "custom", path: ["allowed_repos", i], message: err });
      }
    }
    if (val.enabled && val.allowed_owners.length === 0 && val.allowed_repos.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowed_owners"],
        message:
          "github.enabled requires at least one entry in github.allowed_owners or github.allowed_repos (fail-closed)",
      });
    }
  });

export type GithubConfig = z.infer<typeof GithubConfigSchema>;

export const MealieConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    base_url: z.string().max(2048).default(""),
    allow_insecure_local: z.boolean().default(false),
    allow_mutations: z.boolean().default(false),
    token_env: z
      .string()
      .regex(ENV_NAME_RE, "invalid env variable name")
      .default("MEALIE_API_TOKEN"),
    timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
    max_output_chars: z.number().int().min(500).max(24_000).default(12_000),
  })
  .superRefine((val, ctx) => {
    const trimmed = val.base_url.trim();
    if (!trimmed) return;
    const err = validateMealieBaseUrl(trimmed, val.allow_insecure_local);
    if (err) {
      ctx.addIssue({ code: "custom", path: ["base_url"], message: err });
    }
  });

export type MealieConfig = z.infer<typeof MealieConfigSchema>;

export const SparkyFitnessConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    base_url: z.string().max(2048).default(""),
    allow_insecure_local: z.boolean().default(false),
    allow_mutations: z.boolean().default(false),
    api_key_env: z
      .string()
      .regex(ENV_NAME_RE, "invalid env variable name")
      .default("SPARKYFITNESS_API_KEY"),
    timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
    max_output_chars: z.number().int().min(500).max(24_000).default(12_000),
  })
  .superRefine((val, ctx) => {
    const trimmed = val.base_url.trim();
    if (!trimmed) return;
    const err = validateSparkyFitnessBaseUrl(trimmed, val.allow_insecure_local);
    if (err) {
      ctx.addIssue({ code: "custom", path: ["base_url"], message: err });
    }
  });

export type SparkyFitnessConfig = z.infer<typeof SparkyFitnessConfigSchema>;

export const McpAuthConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("none"),
  }),
  z.object({
    type: z.literal("bearer"),
    token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").optional(),
  }),
  z.object({
    type: z.literal("headers"),
    header_envs: z
      .record(
        z
          .string()
          .regex(HTTP_HEADER_NAME_RE, "invalid HTTP header name")
          .refine((h) => !FORBIDDEN_MCP_HEADERS.has(h.toLowerCase()), "forbidden HTTP header name"),
        z.string().regex(ENV_NAME_RE, "invalid env variable name"),
      )
      .default({}),
  }),
  z.object({
    type: z.literal("oauth"),
    client_id: z.string().min(1).max(256).optional(),
    client_id_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").optional(),
    client_secret_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").optional(),
    scopes: z.array(z.string().min(1).max(128)).max(32).default([]),
    authorization_url: z.string().min(1).max(2048).optional(),
    token_url: z.string().min(1).max(2048).optional(),
    registration_url: z.string().min(1).max(2048).optional(),
    callback_port: z.number().int().min(1024).max(65535).optional(),
  }),
]);

export type McpAuthConfig = z.infer<typeof McpAuthConfigSchema>;

export const TRUST_PROFILES = ["standard", "restricted"] as const;
export type TrustProfile = (typeof TRUST_PROFILES)[number];
export const TrustProfileSchema = z.enum(TRUST_PROFILES);

export const HostConfigSchema = z.object({
  trust_profile: TrustProfileSchema.default("standard"),
});
export type HostConfig = z.infer<typeof HostConfigSchema>;

export const MCP_DELEGATION_RUNGS = ["observe", "prepare", "approve", "bounded_auto"] as const;
export type McpDelegationRung = (typeof MCP_DELEGATION_RUNGS)[number];

const DELEGATION_NUMBER_MAP: Record<0 | 1 | 2 | 3, McpDelegationRung> = {
  0: "observe",
  1: "prepare",
  2: "approve",
  3: "bounded_auto",
};

export const McpDelegationRungSchema = z
  .union([z.enum(MCP_DELEGATION_RUNGS), z.literal(0), z.literal(1), z.literal(2), z.literal(3)])
  .transform(
    (val): McpDelegationRung => (typeof val === "number" ? DELEGATION_NUMBER_MAP[val] : val),
  );

export const McpServerConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    host: z.string().regex(MCP_HOST_RE, "invalid MCP host label").optional(),
    trust_profile: TrustProfileSchema.optional(),
    delegation: McpDelegationRungSchema.optional(),
    macos_bridge: z.boolean().default(false),
    lazy: z.boolean().default(false),
    transport: z.enum(["stdio", "http"]).optional(),
    command: z.array(z.string().min(1)).min(1).optional(),
    cwd: z.string().min(1).optional(),
    url: z.string().min(1).max(2048).optional(),
    allow_insecure_local: z.boolean().default(false),
    auth: McpAuthConfigSchema.default({ type: "none" }),
    allow_tools: z.array(z.string().min(1)).default([]),
    approve_tools: z.array(z.string().min(1)).default([]),
    auto_allow_tools: z.array(z.string().min(1)).default([]),
    require_approval: z.array(z.string().min(1)).default([]),
    timeout_ms: z.number().int().min(1000).max(120_000).default(20_000),
    env_passthrough: z
      .array(z.string().regex(ENV_NAME_RE, "invalid env variable name"))
      .default([]),
    env_map: z
      .record(
        z.string().regex(ENV_NAME_RE, "invalid env variable name"),
        z.string().regex(ENV_NAME_RE, "invalid env variable name"),
      )
      .default({}),
  })
  .superRefine((val, ctx) => {
    const allowSet = new Set(val.allow_tools);
    const approveSet = new Set([...val.approve_tools, ...val.require_approval]);
    for (let i = 0; i < val.approve_tools.length; i++) {
      const tool = val.approve_tools[i];
      if (tool && !allowSet.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["approve_tools", i],
          message: `approve_tools entry "${tool}" must also be listed in allow_tools`,
        });
      }
    }
    if (val.delegation === "observe" && val.auto_allow_tools.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["auto_allow_tools"],
        message: 'delegation "observe" (Rung 0) is read-only and cannot set auto_allow_tools',
      });
    }
    if (val.trust_profile === "restricted" && val.auto_allow_tools.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["auto_allow_tools"],
        message:
          'trust_profile "restricted" disallows Tier-1 auto_allow_tools; use approve_tools instead',
      });
    }
    for (let i = 0; i < val.auto_allow_tools.length; i++) {
      const tool = val.auto_allow_tools[i];
      if (!tool) continue;
      if (!allowSet.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["auto_allow_tools", i],
          message: `auto_allow_tools entry "${tool}" must also be listed in allow_tools`,
        });
      }
      if (approveSet.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["auto_allow_tools", i],
          message: `auto_allow_tools entry "${tool}" conflicts with approve_tools/require_approval`,
        });
      }
    }
    const transport = val.transport ?? (val.url && !val.command ? "http" : "stdio");
    if (transport === "stdio") {
      if (!val.command || val.command.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["command"],
          message: "stdio MCP server requires command",
        });
      }
      if (val.url) {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "stdio MCP server cannot set url",
        });
      }
      if (val.auth.type !== "none") {
        ctx.addIssue({
          code: "custom",
          path: ["auth"],
          message:
            "stdio MCP server auth must be 'none' (use env_passthrough, env_map, or stored env secrets)",
        });
      }
    } else {
      if (!val.url) {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "http MCP server requires url",
        });
      } else {
        const err = validateHttpUrl(val.url, val.allow_insecure_local, "MCP url");
        if (err) {
          ctx.addIssue({ code: "custom", path: ["url"], message: err });
        }
      }
      if (val.command) {
        ctx.addIssue({
          code: "custom",
          path: ["command"],
          message: "http MCP server cannot set command",
        });
      }
      if (val.auth.type === "oauth") {
        for (const [field, endpoint] of [
          ["authorization_url", val.auth.authorization_url],
          ["token_url", val.auth.token_url],
          ["registration_url", val.auth.registration_url],
        ] as const) {
          if (!endpoint) continue;
          const err = validateHttpUrl(endpoint, val.allow_insecure_local, `OAuth ${field}`);
          if (err) {
            ctx.addIssue({ code: "custom", path: ["auth", field], message: err });
          }
        }
      }
    }
  })
  .transform((val) => ({
    ...val,
    transport: val.transport ?? (val.url && !val.command ? ("http" as const) : ("stdio" as const)),
  }));

export type McpServerConfig = z.output<typeof McpServerConfigSchema>;
export type McpServerConfigInput = z.input<typeof McpServerConfigSchema>;

const HH_MM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const INBOX_CLIENT_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export const InboxQuietHoursSchema = z
  .object({
    start: z.string().regex(HH_MM_RE, 'quiet_hours.start must be "HH:MM" (00:00-23:59)'),
    end: z.string().regex(HH_MM_RE, 'quiet_hours.end must be "HH:MM" (00:00-23:59)'),
    timezone: z
      .string()
      .min(1)
      .max(64)
      .refine((tz) => isValidTimezone(tz), "invalid IANA timezone")
      .optional(),
  })
  .strict();

export type InboxQuietHoursConfig = z.infer<typeof InboxQuietHoursSchema>;

export const InboxSourceModeSchema = z.enum(["immediate", "batch", "digest", "drop"]);
export type InboxSourceMode = z.infer<typeof InboxSourceModeSchema>;

export const InboxSourceUrgencySchema = z.enum(["low", "normal", "high"]);
export type InboxSourceUrgency = z.infer<typeof InboxSourceUrgencySchema>;

export const InboxSourceConfigSchema = z
  .object({
    mode: InboxSourceModeSchema.default("immediate"),
    min_urgency: InboxSourceUrgencySchema.default("low"),
    cooldown_seconds: z.number().int().min(0).max(86_400).default(0),
    flap_debounce_seconds: z.number().int().min(0).max(3_600).default(0),
    batch_window_seconds: z.number().int().min(1).max(3_600).default(60),
    quiet_hours: InboxQuietHoursSchema.optional(),
    trust_profile: TrustProfileSchema.optional(),
  })
  .strict();

export type InboxSourceConfig = z.infer<typeof InboxSourceConfigSchema>;

export const InboxBudgetConfigSchema = z
  .object({
    max_per_source_per_hour: z.number().int().min(0).max(1_000).default(6),
    max_total_per_day: z.number().int().min(0).max(10_000).default(30),
    fail_open_high_urgency: z.boolean().default(true),
  })
  .strict();

export type InboxBudgetConfig = z.infer<typeof InboxBudgetConfigSchema>;

export function parseInboxDigestSchedule(schedule: string, timezone?: string): ScheduleSpec {
  const trimmed = schedule.trim();
  const everyMatch = /^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.exec(
    trimmed,
  );
  if (everyMatch) {
    const amount = Number(everyMatch[1]);
    const unit = everyMatch[2]?.toLowerCase() ?? "m";
    const everyMinutes = unit.startsWith("h") ? amount * 60 : amount;
    return parseScheduleInput({ every_minutes: everyMinutes });
  }
  return parseScheduleInput({ cron: trimmed, timezone });
}

export const InboxDigestConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    schedule: z.string().min(1).max(128).default("0 8,20 * * *"),
    timezone: z
      .string()
      .min(1)
      .max(64)
      .refine((tz) => isValidTimezone(tz), "invalid IANA timezone")
      .optional(),
    max_events_per_digest: z.number().int().min(1).max(200).default(50),
    include_self_resolved: z.boolean().default(true),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!val.enabled) return;
    try {
      const spec = parseInboxDigestSchedule(val.schedule, val.timezone);
      validateScheduleSpec(spec);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        path: ["schedule"],
        message: err instanceof Error ? err.message : "invalid digest schedule",
      });
    }
  });

export type InboxDigestConfig = z.infer<typeof InboxDigestConfigSchema>;

export const InboxTriageConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().min(1_000).max(120_000).default(15_000),
    max_recent_events: z.number().int().min(0).max(50).default(5),
    max_prefs_chars: z.number().int().min(200).max(32_000).default(4_000),
  })
  .strict();

export type InboxTriageConfig = z.infer<typeof InboxTriageConfigSchema>;

export const InboxAdaptersConfigSchema = z
  .object({
    gotify: z.boolean().default(false),
    ntfy: z.boolean().default(false),
    pushover: z.boolean().default(false),
  })
  .strict();

export type InboxAdaptersConfig = z.infer<typeof InboxAdaptersConfigSchema>;

export const InboxConfigSchema = z.object({
  enabled: z.boolean().default(false),
  bind: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(8766),
  rate_limit_per_minute: z.number().int().min(1).max(120).default(10),
  retention_days: z.number().int().min(1).max(365).default(30),
  adapters: InboxAdaptersConfigSchema.default({
    gotify: false,
    ntfy: false,
    pushover: false,
  }),
  allow_query_token: z.boolean().default(false),
  sources: z
    .record(z.string().regex(INBOX_CLIENT_RE, "invalid inbox client name"), InboxSourceConfigSchema)
    .default({}),
  budget: InboxBudgetConfigSchema.default({
    max_per_source_per_hour: 6,
    max_total_per_day: 30,
    fail_open_high_urgency: true,
  }),
  digest: InboxDigestConfigSchema.default({
    enabled: false,
    schedule: "0 8,20 * * *",
    max_events_per_digest: 50,
    include_self_resolved: true,
  }),
  triage: InboxTriageConfigSchema.default({
    enabled: false,
    timeout_ms: 15_000,
    max_recent_events: 5,
    max_prefs_chars: 4_000,
  }),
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

const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const SkillsConfigSchema = z.object({
  dirs: z.array(z.string().min(1).max(256)).max(16).default([]),
  allow: z
    .array(
      z
        .string()
        .regex(SKILL_NAME_RE, "invalid skill name")
        .refine((name) => !name.includes(".."), "skill name must not contain '..'"),
    )
    .max(64)
    .default([]),
  max_chars: z.number().int().min(500).max(50_000).default(12_000),
});

export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;

export const HomeAssistantConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    base_url: z.string().max(2048).default(""),
    allow_insecure_local: z.boolean().default(false),
    token_env: z
      .string()
      .regex(ENV_NAME_RE, "invalid env variable name")
      .default("HOME_ASSISTANT_TOKEN"),
    timeout_ms: z.number().int().min(1000).max(60_000).default(10_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(8_000),
    allowed_domains: z
      .array(z.string().regex(HA_DOMAIN_RE, "invalid Home Assistant domain"))
      .max(64)
      .default([]),
    allow_services: z
      .array(z.string().regex(HA_SERVICE_REF_RE, "must be domain.service"))
      .max(128)
      .default([]),
    allow_entities: z
      .array(z.string().regex(HA_ENTITY_ID_RE, "must be domain.object_id"))
      .max(256)
      .default([]),
  })
  .superRefine((val, ctx) => {
    const trimmedUrl = val.base_url.trim();
    if (val.enabled && !trimmedUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["base_url"],
        message: "home_assistant.base_url is required when home_assistant.enabled is true",
      });
      return;
    }
    if (trimmedUrl) {
      const err = validateHomelabEndpointUrl(
        trimmedUrl,
        val.allow_insecure_local,
        "home_assistant.base_url",
      );
      if (err) {
        ctx.addIssue({ code: "custom", path: ["base_url"], message: err });
      }
    }
  });

export type HomeAssistantConfig = z.infer<typeof HomeAssistantConfigSchema>;

const OptionalEnvNameSchema = z
  .string()
  .refine((v) => v === "" || ENV_NAME_RE.test(v), "invalid env variable name")
  .default("");

const HomelabHttpEndpointSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: OptionalEnvNameSchema,
});

export const HomelabResticConfigSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: OptionalEnvNameSchema,
  status_file: z.string().max(512).default(""),
  max_age_hours: z.number().positive().max(720).default(36),
});

export const HomelabAdguardConfigSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: OptionalEnvNameSchema,
  username_env: OptionalEnvNameSchema.default("ADGUARD_USERNAME"),
  password_env: OptionalEnvNameSchema.default("ADGUARD_PASSWORD"),
});

export const HomelabConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().min(1000).max(60_000).default(8_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(8_000),
    docker: HomelabHttpEndpointSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
    }),
    scrutiny: HomelabHttpEndpointSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
    }),
    restic: HomelabResticConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
      status_file: "",
      max_age_hours: 36,
    }),
    adguard: HomelabAdguardConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
      username_env: "ADGUARD_USERNAME",
      password_env: "ADGUARD_PASSWORD",
    }),
  })
  .superRefine((val, ctx) => {
    for (const key of ["docker", "scrutiny", "adguard"] as const) {
      const sub = val[key];
      const trimmedUrl = sub.base_url.trim();
      if (sub.enabled && !trimmedUrl) {
        ctx.addIssue({
          code: "custom",
          path: [key, "base_url"],
          message: `homelab.${key}.base_url is required when homelab.${key}.enabled is true`,
        });
      } else if (trimmedUrl) {
        const err = validateHomelabEndpointUrl(
          trimmedUrl,
          sub.allow_insecure_local,
          `homelab.${key}.base_url`,
        );
        if (err) {
          ctx.addIssue({ code: "custom", path: [key, "base_url"], message: err });
        }
      }
    }

    const resticUrl = val.restic.base_url.trim();
    const resticFile = val.restic.status_file.trim();
    if (val.restic.enabled && !resticUrl && !resticFile) {
      ctx.addIssue({
        code: "custom",
        path: ["restic", "base_url"],
        message: "homelab.restic requires either base_url or status_file when enabled",
      });
    }
    if (resticUrl && resticFile) {
      ctx.addIssue({
        code: "custom",
        path: ["restic", "status_file"],
        message: "homelab.restic cannot set both base_url and status_file",
      });
    }
    if (resticUrl) {
      const err = validateHomelabEndpointUrl(
        resticUrl,
        val.restic.allow_insecure_local,
        "homelab.restic.base_url",
      );
      if (err) {
        ctx.addIssue({ code: "custom", path: ["restic", "base_url"], message: err });
      }
    }
    if (resticFile) {
      const err = validateHomelabStatusFilePath(resticFile);
      if (err) {
        ctx.addIssue({ code: "custom", path: ["restic", "status_file"], message: err });
      }
    }
  });

export type HomelabConfig = z.infer<typeof HomelabConfigSchema>;

function createReadingServiceConfigSchema(label: string, defaultTokenEnv: string) {
  return z
    .object({
      enabled: z.boolean().default(false),
      base_url: z.string().max(2048).default(""),
      allow_insecure_local: z.boolean().default(false),
      token_env: z
        .string()
        .regex(ENV_NAME_RE, "invalid env variable name")
        .default(defaultTokenEnv),
      timeout_ms: z.number().int().min(1000).max(60_000).default(10_000),
      max_output_chars: z.number().int().min(500).max(32_000).default(10_000),
    })
    .superRefine((val, ctx) => {
      const trimmedUrl = val.base_url.trim();
      if (val.enabled && !trimmedUrl) {
        ctx.addIssue({
          code: "custom",
          path: ["base_url"],
          message: `${label}.base_url is required when ${label}.enabled is true`,
        });
        return;
      }
      if (trimmedUrl) {
        const err = validateHomelabEndpointUrl(
          trimmedUrl,
          val.allow_insecure_local,
          `${label}.base_url`,
        );
        if (err) {
          ctx.addIssue({ code: "custom", path: ["base_url"], message: err });
        }
      }
    });
}

export const MinifluxConfigSchema = createReadingServiceConfigSchema(
  "miniflux",
  "MINIFLUX_API_TOKEN",
);
export type MinifluxConfig = z.infer<typeof MinifluxConfigSchema>;

export const LinkdingConfigSchema = createReadingServiceConfigSchema(
  "linkding",
  "LINKDING_API_TOKEN",
);
export type LinkdingConfig = z.infer<typeof LinkdingConfigSchema>;

const MediaHttpEndpointSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name"),
});

export const MediaSeerrConfigSchema = MediaHttpEndpointSchema.extend({
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("SEERR_API_KEY"),
  allow_mutations: z.boolean().default(false),
});

export const MediaConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().min(1000).max(60_000).default(10_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(12_000),
    plex: MediaHttpEndpointSchema.extend({
      token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("PLEX_TOKEN"),
    }).default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "PLEX_TOKEN",
    }),
    tautulli: MediaHttpEndpointSchema.extend({
      token_env: z
        .string()
        .regex(ENV_NAME_RE, "invalid env variable name")
        .default("TAUTULLI_API_KEY"),
    }).default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "TAUTULLI_API_KEY",
    }),
    seerr: MediaSeerrConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "SEERR_API_KEY",
      allow_mutations: false,
    }),
  })
  .superRefine((val, ctx) => {
    for (const key of ["plex", "tautulli", "seerr"] as const) {
      const sub = val[key];
      const trimmedUrl = sub.base_url.trim();
      if (sub.enabled && !trimmedUrl) {
        ctx.addIssue({
          code: "custom",
          path: [key, "base_url"],
          message: `media.${key}.base_url is required when media.${key}.enabled is true`,
        });
      } else if (trimmedUrl) {
        const err = validateHomelabEndpointUrl(
          trimmedUrl,
          sub.allow_insecure_local,
          `media.${key}.base_url`,
        );
        if (err) {
          ctx.addIssue({ code: "custom", path: [key, "base_url"], message: err });
        }
      }
    }
  });

export type MediaConfig = z.infer<typeof MediaConfigSchema>;

export const WatchPullSourceSchema = z.object({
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
  lease_ttl_seconds: z.number().int().min(0).max(86_400).default(0),
  passthrough_priority: z.enum(["none", "low", "normal", "high", "emergency"]).default("emergency"),
  bun_bin: z
    .string()
    .min(1)
    .max(256)
    .regex(/^(?:~\/|\/)?[a-zA-Z0-9][a-zA-Z0-9/._-]*$/, "invalid bun_bin path")
    .refine((p) => !p.includes(".."), "bun_bin must not contain '..'")
    .optional(),
  kex_algorithms: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._@+,-]{0,255}$/, "invalid SSH KexAlgorithms value")
    .optional(),
  trust_profile: TrustProfileSchema.optional(),
});

export type WatchPullSourceConfig = z.infer<typeof WatchPullSourceSchema>;

export const TellEscalationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  high_delay_minutes: z.number().positive().max(1440).default(15),
  emergency_delay_minutes: z.number().positive().max(1440).default(5),
});

export type TellEscalationConfig = z.infer<typeof TellEscalationConfigSchema>;

export const UnharnessChannelConfigSchema = z.object({
  enabled: z.boolean().default(false),
  bind: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(4174),
  backend_id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "invalid backend_id")
    .default("personal-agent"),
  display_name: z.string().min(1).max(80).default("Personal Assistant"),
  public_origin: z.string().max(256).default(""),
  allowed_origins: z.array(z.string().min(1).max(256)).max(16).default([]),
  vapid_subject: z.string().max(256).default(""),
  static_dir: z.string().max(512).default(""),
  when_busy: z.enum(["steer", "follow_up"]).default("steer"),
  max_attachment_mb: z.number().int().min(1).max(20).default(10),
});

export type UnharnessChannelConfig = z.infer<typeof UnharnessChannelConfigSchema>;

export const AgentConfigSchema = z
  .object({
    hosts: z
      .record(z.string().regex(MCP_HOST_RE, "invalid host label"), HostConfigSchema)
      .default({}),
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
        triage: z
          .object({
            provider: z.enum(SUPPORTED_PROVIDERS).optional(),
            id: z.string().min(1).optional(),
            thinking: ThinkingSchema.optional(),
          })
          .optional(),
        compaction: z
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
        max_tokens: z.number().int().min(0).max(500_000).default(100_000),
        keep_recent_tokens: z.number().int().min(1000).max(200_000).default(12_000),
        idle_reset_hours: z.number().min(0).max(168).default(8),
      })
      .default({
        max_tokens: 100_000,
        keep_recent_tokens: 12_000,
        idle_reset_hours: 8,
      }),
    memory: z
      .object({
        core_files: z
          .array(z.string().regex(/^[a-zA-Z0-9._-]+\.md$/))
          .default([
            "profile.md",
            "preferences.md",
            "projects.md",
            "people.md",
            "notifications.md",
          ]),
        max_core_chars: z.number().int().positive().max(32_000).default(4000),
      })
      .default({
        core_files: [
          "profile.md",
          "preferences.md",
          "projects.md",
          "people.md",
          "notifications.md",
        ],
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
            "calendar_update",
            "calendar_delete",
            "notes_append",
            "reminders_add",
            "reminders_complete",
            "herdr_agent_start",
            "herdr_agent_prompt",
            "herdr_pane_close",
            "system_action",
            "ha_call_service",
            "schedule_create",
            "schedule_update",
            "mealie_mealplan_add",
            "mealie_shopping_item_add",
            "sparkyfitness_log_entry",
            "sparkyfitness_log_workout",
            "github_comment_create",
            "github_issue_create",
            "github_issue_edit",
            "github_pr_create",
            "github_pr_edit",
            "github_labels_add",
            "github_reaction_add",
            "seerr_request_create",
            "seerr_request_modify",
          ]),
        allow_reminder_lists: z.array(z.string().min(1)).default(["Agent", "Watch"]),
        allow_note_folders: z.array(z.string().min(1)).default([]),
        allow_calendars: z.array(z.string().min(1)).default([]),
      })
      .default({
        deny: [],
        approve: [
          "imessage_send",
          "calendar_create",
          "calendar_update",
          "calendar_delete",
          "notes_append",
          "reminders_add",
          "reminders_complete",
          "herdr_agent_start",
          "herdr_agent_prompt",
          "herdr_pane_close",
          "system_action",
          "ha_call_service",
          "schedule_create",
          "schedule_update",
          "mealie_mealplan_add",
          "mealie_shopping_item_add",
          "sparkyfitness_log_entry",
          "sparkyfitness_log_workout",
          "github_comment_create",
          "github_issue_create",
          "github_issue_edit",
          "github_pr_create",
          "github_pr_edit",
          "github_labels_add",
          "github_reaction_add",
          "seerr_request_create",
          "seerr_request_modify",
        ],
        allow_reminder_lists: ["Agent", "Watch"],
        allow_note_folders: [],
        allow_calendars: [],
      }),
    watch: z
      .object({
        local_path: z.string().default(""),
        ingest_enabled: z.boolean().default(false),
        ingest_bind: z.string().min(1).default("127.0.0.1"),
        ingest_port: z.number().int().min(1).max(65535).default(8765),
        retention_days: z.number().int().min(1).max(365).default(14),
        restricted_retention_days: z.number().int().min(1).max(365).default(2),
        proactive_triage: z.boolean().default(false),
        proactive_min_priority: z
          .enum(["none", "low", "normal", "high", "emergency"])
          .default("normal"),
        pull_interval_seconds: z.number().int().min(0).max(86_400).default(0),
        pull_sources: z.array(WatchPullSourceSchema).default([]),
      })
      .default({
        local_path: "",
        ingest_enabled: false,
        ingest_bind: "127.0.0.1",
        ingest_port: 8765,
        retention_days: 14,
        restricted_retention_days: 2,
        proactive_triage: false,
        proactive_min_priority: "normal",
        pull_interval_seconds: 0,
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
              openrouter_model: "openai/whisper-large-v3-turbo",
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
              openrouter_model: "openai/whisper-large-v3-turbo",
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
            default_level: z
              .enum(["low", "normal", "high", "critical", "urgent"])
              .transform((level): "low" | "normal" | "high" | "critical" =>
                level === "urgent" ? "critical" : level,
              )
              .default("normal"),
            escalation: TellEscalationConfigSchema.default({
              enabled: false,
              high_delay_minutes: 15,
              emergency_delay_minutes: 5,
            }),
          })
          .default({
            enabled: true,
            default_level: "normal",
            escalation: {
              enabled: false,
              high_delay_minutes: 15,
              emergency_delay_minutes: 5,
            },
          }),
        unharness: UnharnessChannelConfigSchema.default({
          enabled: false,
          bind: "127.0.0.1",
          port: 4174,
          backend_id: "personal-agent",
          display_name: "Personal Assistant",
          public_origin: "",
          allowed_origins: [],
          vapid_subject: "",
          static_dir: "",
          when_busy: "steer",
          max_attachment_mb: 10,
        }),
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
        tell: {
          enabled: true,
          default_level: "normal",
          escalation: {
            enabled: false,
            high_delay_minutes: 15,
            emergency_delay_minutes: 5,
          },
        },
        unharness: {
          enabled: false,
          bind: "127.0.0.1",
          port: 4174,
          backend_id: "personal-agent",
          display_name: "Personal Assistant",
          public_origin: "",
          allowed_origins: [],
          vapid_subject: "",
          static_dir: "",
          when_busy: "steer",
          max_attachment_mb: 10,
        },
      }),
    notes: z
      .object({
        vault_dir: z.string().default(""),
      })
      .default({
        vault_dir: "",
      }),
    macos: z
      .object({
        app_name: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/, "invalid macOS app name")
          .refine((name) => !name.includes(".."), "app_name must not contain '..'")
          .default("Personal Agent"),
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
        app_name: "Personal Agent",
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
        machine_trust_profiles: z
          .record(z.string().regex(MCP_HOST_RE, "invalid Herdr machine label"), TrustProfileSchema)
          .default({}),
        restricted_read_roots: z
          .record(
            z.string().regex(MCP_HOST_RE, "invalid Herdr machine label"),
            z
              .array(
                z
                  .string()
                  .min(1)
                  .max(256)
                  .regex(
                    /^(?:~\/|\/)[^\0]*$/,
                    "restricted_read_roots entry must be an absolute or ~/ path",
                  )
                  .refine(
                    (p) => !p.includes(".."),
                    "restricted_read_roots entry must not contain '..'",
                  ),
              )
              .max(32),
          )
          .default({}),
        allowed_roots: z.array(z.string().min(1)).default([]),
        allowed_kinds: z
          .array(z.enum(["pi", "claude", "codex"]))
          .default(["pi", "claude", "codex"]),
        default_kind: z.enum(["pi", "claude", "codex"]).default("pi"),
        default_worktree: z.boolean().default(true),
        ignore_focused: z.boolean().default(true),
      })
      .default({
        enabled: false,
        session: "default",
        allowed_machines: [],
        machine_trust_profiles: {},
        restricted_read_roots: {},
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
    mealie: MealieConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      allow_mutations: false,
      token_env: "MEALIE_API_TOKEN",
      timeout_ms: 15_000,
      max_output_chars: 12_000,
    }),
    sparkyfitness: SparkyFitnessConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      allow_mutations: false,
      api_key_env: "SPARKYFITNESS_API_KEY",
      timeout_ms: 15_000,
      max_output_chars: 12_000,
    }),
    github: GithubConfigSchema.default({
      enabled: false,
      api_base_url: "https://api.github.com",
      allowed_owners: [],
      allowed_repos: [],
      allow_mutations: false,
      token_env: "GITHUB_TOKEN",
      timeout_ms: 15_000,
      max_output_chars: 12_000,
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
      adapters: {
        gotify: false,
        ntfy: false,
        pushover: false,
      },
      allow_query_token: false,
      sources: {},
      budget: {
        max_per_source_per_hour: 6,
        max_total_per_day: 30,
        fail_open_high_urgency: true,
      },
      digest: {
        enabled: false,
        schedule: "0 8,20 * * *",
        max_events_per_digest: 50,
        include_self_resolved: true,
      },
      triage: {
        enabled: false,
        timeout_ms: 15_000,
        max_recent_events: 5,
        max_prefs_chars: 4_000,
      },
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
    skills: SkillsConfigSchema.default({
      dirs: [],
      allow: [],
      max_chars: 12_000,
    }),
    home_assistant: HomeAssistantConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "HOME_ASSISTANT_TOKEN",
      timeout_ms: 10_000,
      max_output_chars: 8_000,
      allowed_domains: [],
      allow_services: [],
      allow_entities: [],
    }),
    homelab: HomelabConfigSchema.default({
      enabled: false,
      timeout_ms: 8_000,
      max_output_chars: 8_000,
      docker: {
        enabled: false,
        base_url: "",
        allow_insecure_local: false,
        token_env: "",
      },
      scrutiny: {
        enabled: false,
        base_url: "",
        allow_insecure_local: false,
        token_env: "",
      },
      restic: {
        enabled: false,
        base_url: "",
        allow_insecure_local: false,
        token_env: "",
        status_file: "",
        max_age_hours: 36,
      },
      adguard: {
        enabled: false,
        base_url: "",
        allow_insecure_local: false,
        token_env: "",
        username_env: "ADGUARD_USERNAME",
        password_env: "ADGUARD_PASSWORD",
      },
    }),
    miniflux: MinifluxConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "MINIFLUX_API_TOKEN",
      timeout_ms: 10_000,
      max_output_chars: 10_000,
    }),
    linkding: LinkdingConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "LINKDING_API_TOKEN",
      timeout_ms: 10_000,
      max_output_chars: 10_000,
    }),
    media: MediaConfigSchema.default({
      enabled: false,
      timeout_ms: 10_000,
      max_output_chars: 12_000,
      plex: {
        enabled: false,
        base_url: "",
        allow_insecure_local: false,
        token_env: "PLEX_TOKEN",
      },
      tautulli: {
        enabled: false,
        base_url: "",
        allow_insecure_local: false,
        token_env: "TAUTULLI_API_KEY",
      },
      seerr: {
        enabled: false,
        base_url: "",
        allow_insecure_local: false,
        token_env: "SEERR_API_KEY",
        allow_mutations: false,
      },
    }),
  })
  .superRefine((val, ctx) => {
    const profiles = collectHostTrustProfiles(val);
    for (const [serverName, srv] of Object.entries(val.mcp.servers)) {
      const hostKey = (srv.host ?? serverName).trim().toLowerCase();
      if (profiles.get(hostKey) === "restricted" && srv.auto_allow_tools.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["mcp", "servers", serverName, "auto_allow_tools"],
          message: `host "${srv.host ?? serverName}" has trust_profile "restricted" and cannot set auto_allow_tools`,
        });
      }
    }
  });

export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export interface ResolvedHostTrustProfile {
  host: string;
  trustProfile: TrustProfile;
  sources: string[];
}

type HostTrustConfigSlice = Pick<AgentConfig, "hosts" | "watch" | "mcp" | "herdr"> & {
  inbox?: Pick<InboxConfig, "sources">;
};

/**
 * Resolves effective per-host trust profiles across `hosts`, `watch.pull_sources`,
 * `mcp.servers`, `herdr` machines, and `inbox.sources` using strictest-wins (fail-closed)
 * semantics: any `"restricted"` declaration for a host label wins over `"standard"`.
 */
export function listHostTrustProfiles(config: HostTrustConfigSlice): ResolvedHostTrustProfile[] {
  const entries = new Map<
    string,
    { host: string; trustProfile: TrustProfile; sources: Set<string> }
  >();

  const record = (rawHost: string, profile: TrustProfile | undefined, source: string) => {
    const trimmed = rawHost.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    const effective: TrustProfile = profile === "restricted" ? "restricted" : "standard";
    const existing = entries.get(key);
    if (!existing) {
      entries.set(key, {
        host: trimmed,
        trustProfile: effective,
        sources: new Set([source]),
      });
      return;
    }
    if (effective === "restricted") {
      existing.trustProfile = "restricted";
    }
    existing.sources.add(source);
  };

  for (const [host, cfg] of Object.entries(config.hosts)) {
    record(host, cfg.trust_profile, "hosts");
  }
  for (const src of config.watch.pull_sources) {
    record(src.host, src.trust_profile, "watch:pull");
  }
  for (const [serverName, srv] of Object.entries(config.mcp.servers)) {
    if (!srv.enabled && srv.trust_profile !== "restricted") continue;
    record(srv.host ?? serverName, srv.trust_profile, `mcp:${serverName}`);
  }
  for (const machine of config.herdr.allowed_machines) {
    record(machine, config.herdr.machine_trust_profiles[machine], "herdr");
  }
  for (const [machine, profile] of Object.entries(config.herdr.machine_trust_profiles)) {
    record(machine, profile, "herdr");
  }
  if (config.inbox?.sources) {
    for (const [client, src] of Object.entries(config.inbox.sources)) {
      if (src.trust_profile !== undefined) {
        record(client, src.trust_profile, `inbox:${client}`);
      }
    }
  }

  return [...entries.values()]
    .map((entry) => ({
      host: entry.host,
      trustProfile: entry.trustProfile,
      sources: [...entry.sources].sort(),
    }))
    .sort((a, b) => a.host.localeCompare(b.host));
}

export function collectHostTrustProfiles(config: HostTrustConfigSlice): Map<string, TrustProfile> {
  const map = new Map<string, TrustProfile>();
  for (const entry of listHostTrustProfiles(config)) {
    map.set(entry.host.toLowerCase(), entry.trustProfile);
  }
  return map;
}

export function collectRestrictedHosts(config: HostTrustConfigSlice): Set<string> {
  const set = new Set<string>();
  for (const [host, profile] of collectHostTrustProfiles(config)) {
    if (profile === "restricted") set.add(host);
  }
  return set;
}

export function resolveHostTrustProfile(
  config: HostTrustConfigSlice,
  host: string | undefined,
): TrustProfile {
  const key = host?.trim().toLowerCase();
  if (!key) return "standard";
  return collectHostTrustProfiles(config).get(key) ?? "standard";
}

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

export interface LoadConfigOptions {
  platform?: NodeJS.Platform;
}

function normalizeHttpOrigin(raw: string, envName: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${envName}: must be a valid http(s) origin`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Invalid ${envName}: protocol must be http: or https:`);
  }
  if (url.username || url.password) {
    throw new Error(`Invalid ${envName}: must not contain embedded credentials`);
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new Error(`Invalid ${envName}: must be an origin without path, query, or fragment`);
  }
  return url.origin;
}

function parseBooleanEnv(raw: string, envName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`Invalid ${envName}: expected true/false or 1/0`);
}

export function loadConfig(
  rootDir: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
  options: LoadConfigOptions = {},
): AgentConfig {
  const basePath = join(rootDir, "agent.yaml");
  const localPath = join(rootDir, "agent.local.yaml");

  const base = existsSync(basePath) ? parseYamlFile(basePath) : {};
  const local = existsSync(localPath) ? parseYamlFile(localPath) : {};
  const merged = deepMerge(base, local);
  const parsed = structuredClone(AgentConfigSchema.parse(merged));

  // Gracefully disable Apple-native macOS integrations on non-Darwin hosts.
  // `notes.vault_dir` (and legacy `macos.notes_vault_dir`) remain usable cross-platform as a plain read-only Markdown directory.
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    parsed.macos.calendar = false;
    parsed.macos.reminders = false;
    parsed.macos.contacts = false;
    parsed.macos.notes = false;
    parsed.macos.mail = false;
    parsed.macos.imessage_read = false;
    parsed.macos.imessage_send = false;
  }

  // Environment variables override bind/port/origin safely without placing secrets in YAML.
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
  if (env.UNHARNESS_ENABLED?.trim()) {
    parsed.channels.unharness.enabled = parseBooleanEnv(env.UNHARNESS_ENABLED, "UNHARNESS_ENABLED");
  }
  if (env.UNHARNESS_BIND) parsed.channels.unharness.bind = env.UNHARNESS_BIND;
  if (env.UNHARNESS_PORT) {
    const port = Number(env.UNHARNESS_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid UNHARNESS_PORT");
    }
    parsed.channels.unharness.port = port;
  }
  if (env.UNHARNESS_PUBLIC_URL?.trim()) {
    parsed.channels.unharness.public_origin = normalizeHttpOrigin(
      env.UNHARNESS_PUBLIC_URL,
      "UNHARNESS_PUBLIC_URL",
    );
  }
  if (env.UNHARNESS_WEB_DIST_DIR?.trim()) {
    parsed.channels.unharness.static_dir = env.UNHARNESS_WEB_DIST_DIR.trim();
  }
  if (env.UNHARNESS_ALLOWED_ORIGINS?.trim()) {
    const origins = env.UNHARNESS_ALLOWED_ORIGINS.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => normalizeHttpOrigin(entry, "UNHARNESS_ALLOWED_ORIGINS"));
    if (origins.length > 16) {
      throw new Error("Invalid UNHARNESS_ALLOWED_ORIGINS: maximum 16 origins allowed");
    }
    parsed.channels.unharness.allowed_origins = origins;
  }
  if (env.UNHARNESS_VAPID_SUBJECT?.trim()) {
    parsed.channels.unharness.vapid_subject = env.UNHARNESS_VAPID_SUBJECT.trim();
  }
  if (env.AGENT_VOICE_PROVIDER?.trim()) {
    const provider = TelegramVoiceConfigSchema.shape.provider.safeParse(
      env.AGENT_VOICE_PROVIDER.trim(),
    );
    if (!provider.success) {
      throw new Error(
        "Invalid AGENT_VOICE_PROVIDER: expected auto, mlx_whisper, whisper_cpp, openrouter, or openai",
      );
    }
    parsed.channels.telegram.voice.provider = provider.data;
  }
  if (env.AGENT_VOICE_ALLOW_CLOUD_FALLBACK?.trim()) {
    parsed.channels.telegram.voice.allow_cloud_fallback = parseBooleanEnv(
      env.AGENT_VOICE_ALLOW_CLOUD_FALLBACK,
      "AGENT_VOICE_ALLOW_CLOUD_FALLBACK",
    );
  }
  if (env.AGENT_VOICE_OPENROUTER_MODEL?.trim()) {
    parsed.channels.telegram.voice.openrouter_model = env.AGENT_VOICE_OPENROUTER_MODEL.trim();
  }
  if (env.AGENT_VOICE_OPENAI_MODEL?.trim()) {
    parsed.channels.telegram.voice.openai_model = env.AGENT_VOICE_OPENAI_MODEL.trim();
  }
  if (env.MEALIE_BASE_URL?.trim()) {
    const mealieUrl = env.MEALIE_BASE_URL.trim();
    const err = validateMealieBaseUrl(mealieUrl, parsed.mealie.allow_insecure_local);
    if (err) {
      throw new Error(`Invalid MEALIE_BASE_URL: ${err}`);
    }
    parsed.mealie.base_url = mealieUrl;
  }
  if (env.SPARKYFITNESS_BASE_URL?.trim()) {
    const sparkyUrl = env.SPARKYFITNESS_BASE_URL.trim();
    const err = validateSparkyFitnessBaseUrl(sparkyUrl, parsed.sparkyfitness.allow_insecure_local);
    if (err) {
      throw new Error(`Invalid SPARKYFITNESS_BASE_URL: ${err}`);
    }
    parsed.sparkyfitness.base_url = sparkyUrl;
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

/**
 * Resolves the configured read-only Markdown notes vault directory.
 * Prefers platform-neutral `notes.vault_dir` and falls back to legacy `macos.notes_vault_dir`.
 */
export function resolveNotesVaultDir(
  rootDir: string,
  config: Pick<AgentConfig, "notes" | "macos">,
): string | null {
  const configured = config.notes.vault_dir.trim() || config.macos.notes_vault_dir.trim();
  return resolveLocalPath(rootDir, configured);
}

export function loadSoulPrompt(rootDir: string = process.cwd()): string {
  const basePath = join(rootDir, "SOUL.md");
  const localPath = join(rootDir, "SOUL.local.md");
  const parts: string[] = [];
  if (existsSync(basePath)) parts.push(readFileSync(basePath, "utf8").trim());
  if (existsSync(localPath)) parts.push(readFileSync(localPath, "utf8").trim());
  return parts.join("\n\n");
}
