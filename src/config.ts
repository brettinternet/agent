import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  CONFIDENTIALITY_LABELS,
  ConfidentialityLabelSchema,
  HOST_CAPABILITIES,
  HOST_LABEL_RE,
  type HostCapability,
  HostCapabilitySchema,
  type HostConfig,
  HostConfigSchema,
  type HostTrustEntry,
  INTEGRITY_LABELS,
  IntegrityLabelSchema,
  isLoopbackHost,
  isValidTimezone,
  LABEL_SOURCE_KEY_RE,
  type LabelOverride,
  LabelOverrideSchema,
  resolveLocalPath,
  TRUST_PROFILES,
  type TrustProfile,
  TrustProfileSchema,
} from "./config-primitives.ts";
import {
  applyExtensionEnvOverrides,
  applyExtensionPlatformOverrides,
  collectExtensionHostTrustEntries,
  getExtensionDefaultApproveToolNames,
  parseExtensionsConfig,
  validateExtensionsCoreConfig,
  validateExtensionsWithHostTrust,
} from "./extensions/registry.ts";
import { DEFAULT_AUTOPILOT_MAX_HOURS } from "./inbox/presence.ts";
import { InboxEventTagSchema } from "./inbox/store.ts";
import { SUPPORTED_PROVIDERS } from "./models.ts";

export const DEFAULT_CONTINUE_PROMPT =
  "Continue the task you were working on. If a usage limit or quota paused you, retry now.";

const KeepaliveConfigSchema = z
  .object({
    max_actions: z.number().int().min(1).max(1000).default(20),
    max_hours: z.number().positive().max(168).default(12),
    /** Fixed text the `continue` action sends; never composed by a model. */
    continue_prompt: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .refine((s) => !s.includes("\0"), "continue_prompt must not contain NUL")
      .default(DEFAULT_CONTINUE_PROMPT),
    /** Minimum seconds between keepalive actions on one target. */
    min_interval_seconds: z.number().int().min(60).max(86_400).default(600),
  })
  .strict();

/** `supervision.runs`: run reports (docs/fleet.md). */
const RunsConfigSchema = z
  .object({
    /** Seconds with no member `working` or `blocked` before a run counts as stopped and reports. */
    settle_seconds: z.number().int().min(0).max(86_400).default(120),
    /** Minimum minutes between progress updates for a working run while away; 0 turns them off. */
    progress_minutes: z.number().int().min(0).max(1_440).default(30),
  })
  .strict();

const RunTemplateSchema = z
  .object({
    host: z.string().min(1).max(64).default("local"),
    kind: z.enum(["pi", "claude", "codex"]).optional(),
    role: z.enum(["supervisor", "worker", "verifier", "reviewer"]),
    prompt: z
      .string()
      .min(1)
      .max(8000)
      .refine((p) => p.includes("{args}"), "run template prompt must contain {args}"),
    use_primary_checkout: z.boolean().optional(),
    workspace_label: z.string().trim().min(1).max(64).optional(),
    tab_label: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export {
  CONFIDENTIALITY_LABELS,
  ConfidentialityLabelSchema,
  HOST_CAPABILITIES,
  HOST_LABEL_RE,
  type HostCapability,
  HostCapabilitySchema,
  type HostConfig,
  HostConfigSchema,
  type HostTrustEntry,
  INTEGRITY_LABELS,
  IntegrityLabelSchema,
  isLoopbackHost,
  LABEL_SOURCE_KEY_RE,
  type LabelOverride,
  LabelOverrideSchema,
  resolveLocalPath,
  TRUST_PROFILES,
  type TrustProfile,
  TrustProfileSchema,
};

export const CONFIG_V2_MAPPING_DOC = "docs/config-v2.md";

export const CONFIG_V2_TOP_LEVEL_KEYS = new Set<string>([
  "schema_version",
  "models",
  "budgets",
  "context",
  "policy",
  "inbox",
  "supervision",
  "channels",
  "voice",
  "extensions",
]);

/** `supervision.attention`: fleet attention queue thresholds (docs/fleet.md). */
export const FleetAttentionConfigSchema = z
  .object({
    refresh_seconds: z.number().int().min(10).max(3_600).default(120),
    blocked_stale_seconds: z.number().int().min(0).max(86_400).default(600),
    done_unreviewed_seconds: z.number().int().min(0).max(604_800).default(1_800),
    stalled_seconds: z.number().int().min(60).max(604_800).default(1_800),
    renudge_seconds: z.number().int().min(60).max(604_800).default(3_600),
  })
  .strict();

export type FleetAttentionConfig = z.infer<typeof FleetAttentionConfigSchema>;
const AUTOPILOT_RULE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const AutopilotRuleSchema = z
  .object({
    id: z.string().regex(AUTOPILOT_RULE_ID_RE, "rule id must match [A-Za-z0-9._-]{1,64}"),
    effect: z.enum(["allow", "deny"]),
    source: z.enum(["claude", "pi", "codex"]).optional(),
    tool: z.string().trim().min(1).max(128).optional(),
    /** Each entry is one argv prefix written space-separated, e.g. `bun test`. */
    command_prefix: z.array(z.string().trim().min(1).max(200)).min(1).optional(),
    path_within: z.literal("cwd").optional(),
    machines: z.array(z.string().regex(HOST_LABEL_RE, "invalid machine label")).min(1).optional(),
    repos: z
      .array(z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, "invalid repo name"))
      .min(1)
      .optional(),
  })
  .strict();

export type AutopilotRule = z.infer<typeof AutopilotRuleSchema>;

export const DEFAULT_MAX_AUTO_ALLOWS_PER_AGENT_PER_HOUR = 30;
export const DEFAULT_GRANT_MAX_HOURS = 8;

export const AutopilotConfigSchema = z
  .object({
    rules: z
      .array(AutopilotRuleSchema)
      .default([])
      .refine((rules) => new Set(rules.map((rule) => rule.id)).size === rules.length, {
        message: "autopilot rule ids must be unique",
      }),
    roots: z
      .record(
        z.string().regex(HOST_LABEL_RE, "invalid machine label"),
        z.array(z.string().startsWith("/", "autopilot roots must be absolute paths")),
      )
      .default({}),
    max_auto_allows_per_agent_per_hour: z
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(DEFAULT_MAX_AUTO_ALLOWS_PER_AGENT_PER_HOUR),
    /** Longest `/grant` duration; the default grant lasts 1 hour. */
    grant_max_hours: z.number().positive().max(168).default(DEFAULT_GRANT_MAX_HOURS),
  })
  .strict();

export type AutopilotConfig = z.infer<typeof AutopilotConfigSchema>;

const ThinkingSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const ModelProfileSchema = z.object({
  provider: z.enum(SUPPORTED_PROVIDERS).optional(),
  id: z.string().min(1).optional(),
  thinking: ThinkingSchema.optional(),
});

export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export const PrimaryModelProfileSchema = z.object({
  provider: z.enum(SUPPORTED_PROVIDERS).default("faux"),
  id: z.string().min(1).optional(),
  thinking: ThinkingSchema.optional(),
});

export type PrimaryModelProfile = z.infer<typeof PrimaryModelProfileSchema>;

export const FallbackModelProfileSchema = z.object({
  provider: z.enum(SUPPORTED_PROVIDERS),
  id: z.string().min(1).optional(),
  thinking: ThinkingSchema.optional(),
});

export type FallbackModelProfile = z.infer<typeof FallbackModelProfileSchema>;

export const ProviderWaitConfigSchema = z.object({
  enabled: z.boolean().default(true),
  base_delay_ms: z.number().int().min(10).max(300_000).default(2_000),
  max_delay_ms: z.number().int().min(10).max(3_600_000).default(300_000),
  max_transient_attempts: z.number().int().min(1).max(100).default(10),
  max_wait_ms: z
    .number()
    .int()
    .min(100)
    .max(7 * 24 * 3_600_000)
    .default(24 * 3_600_000),
  proactive_notify_threshold_ms: z
    .number()
    .int()
    .min(0)
    .max(24 * 3_600_000)
    .default(15 * 60_000),
});

export type ProviderWaitConfig = z.infer<typeof ProviderWaitConfigSchema>;

const DEFAULT_PROVIDER_WAIT_CONFIG: ProviderWaitConfig = {
  enabled: true,
  base_delay_ms: 2_000,
  max_delay_ms: 300_000,
  max_transient_attempts: 10,
  max_wait_ms: 24 * 3_600_000,
  proactive_notify_threshold_ms: 15 * 60_000,
};

export const ShadowBudgetsConfigSchema = z.object({
  per_turn_usd: z.number().min(0).max(100).default(0.25),
  daily_usd: z.number().min(0).max(1_000).default(1.0),
  max_tool_steps_per_turn: z.number().int().min(0).max(100).default(15),
});

export type ShadowBudgetsConfig = z.infer<typeof ShadowBudgetsConfigSchema>;

const DEFAULT_SHADOW_BUDGETS_CONFIG: ShadowBudgetsConfig = {
  per_turn_usd: 0.25,
  daily_usd: 1.0,
  max_tool_steps_per_turn: 15,
};

export const ShadowModelConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    sample_rate: z.number().min(0).max(1).default(0.1),
    candidate: FallbackModelProfileSchema.optional(),
    triage_candidate: FallbackModelProfileSchema.optional(),
    timeout_ms: z.number().int().min(100).max(300_000).default(60_000),
    max_concurrency: z.number().int().min(1).max(16).default(2),
    retention_days: z.number().int().min(1).max(3_650).default(30),
    max_runs: z.number().int().min(100).max(500_000).default(5_000),
    budgets: ShadowBudgetsConfigSchema.default(() => ({ ...DEFAULT_SHADOW_BUDGETS_CONFIG })),
  })
  .superRefine((val, ctx) => {
    if (val.enabled && !val.candidate && !val.triage_candidate) {
      ctx.addIssue({
        code: "custom",
        path: ["candidate"],
        message: "models.shadow requires candidate or triage_candidate when enabled is true",
      });
    }
  });

export type ShadowModelConfig = z.infer<typeof ShadowModelConfigSchema>;

const DEFAULT_SHADOW_MODEL_CONFIG: ShadowModelConfig = {
  enabled: false,
  sample_rate: 0.1,
  timeout_ms: 60_000,
  max_concurrency: 2,
  retention_days: 30,
  max_runs: 5_000,
  budgets: { ...DEFAULT_SHADOW_BUDGETS_CONFIG },
};

export const ModelsConfigSchema = z.object({
  primary: PrimaryModelProfileSchema.default({ provider: "faux" }),
  deep: ModelProfileSchema.optional(),
  triage: ModelProfileSchema.optional(),
  compaction: ModelProfileSchema.optional(),
  fallbacks: z
    .array(
      FallbackModelProfileSchema.extend({ max_tokens: z.number().int().positive().optional() }),
    )
    .default([]),
  wait: ProviderWaitConfigSchema.default(DEFAULT_PROVIDER_WAIT_CONFIG),
  shadow: ShadowModelConfigSchema.default(() => ({
    ...DEFAULT_SHADOW_MODEL_CONFIG,
    budgets: { ...DEFAULT_SHADOW_BUDGETS_CONFIG },
  })),
});

export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

export const TelemetryConfigSchema = z.object({
  retention_days: z.number().int().min(1).max(3_650).default(30),
  max_spans: z.number().int().min(100).max(5_000_000).default(50_000),
  max_ledger_rows: z.number().int().min(100).max(1_000_000).default(10_000),
});

export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;

const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = {
  retention_days: 30,
  max_spans: 50_000,
  max_ledger_rows: 10_000,
};

export const BudgetsConfigSchema = z.object({
  per_turn_usd: z.number().min(0).max(1_000).default(0.5),
  per_deep_job_usd: z.number().min(0).max(5_000).default(1.5),
  daily_usd: z.number().min(0).max(10_000).default(10.0),
  max_tool_steps_per_turn: z.number().int().min(0).max(500).default(25),
  live_voice_daily_minutes: z.number().min(0).max(1_440).default(60),
  telemetry: TelemetryConfigSchema.default(DEFAULT_TELEMETRY_CONFIG),
});

export type BudgetsConfig = z.infer<typeof BudgetsConfigSchema>;

const DEFAULT_BUDGETS_CONFIG: BudgetsConfig = {
  per_turn_usd: 0.5,
  per_deep_job_usd: 1.5,
  daily_usd: 10.0,
  max_tool_steps_per_turn: 25,
  live_voice_daily_minutes: 60,
  telemetry: DEFAULT_TELEMETRY_CONFIG,
};

export const DEFAULT_TOOL_SCHEMA_WARN_CHARS = 120_000;

export const ContextConfigSchema = z.object({
  max_tokens: z.number().int().min(0).max(500_000).default(100_000),
  keep_recent_tokens: z.number().int().min(1000).max(200_000).default(12_000),
  idle_rollover_minutes: z.number().min(0).max(10_080).default(480),
  tool_schema_warn_chars: z
    .number()
    .int()
    .min(0)
    .max(2_000_000)
    .default(DEFAULT_TOOL_SCHEMA_WARN_CHARS),
});

export type ContextConfig = z.infer<typeof ContextConfigSchema>;

const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
  max_tokens: 100_000,
  keep_recent_tokens: 12_000,
  idle_rollover_minutes: 480,
  tool_schema_warn_chars: DEFAULT_TOOL_SCHEMA_WARN_CHARS,
};

export const STT_PROVIDERS = [
  "auto",
  "mlx_whisper",
  "whisper_cpp",
  "openrouter",
  "openai",
  "deepgram",
  "elevenlabs",
] as const;

/** Channel-neutral speech-to-text config (`voice.stt`), shared by Telegram and Unharness. */
export const SttConfigSchema = z.object({
  enabled: z.boolean().default(true),
  provider: z.enum(STT_PROVIDERS).default("auto"),
  mlx_model: z.string().min(1).default("mlx-community/whisper-small.en-mlx"),
  whisper_cpp_model: z.string().min(1).optional(),
  openrouter_model: z.string().min(1).optional(),
  openai_model: z.string().min(1).default("gpt-4o-mini-transcribe"),
  deepgram_model: z.string().min(1).optional(),
  elevenlabs_model: z.string().min(1).optional(),
  allow_cloud_fallback: z.boolean().default(false),
});

export type SttConfig = z.infer<typeof SttConfigSchema>;

export const VoiceConfigSchema = z
  .object({
    stt: SttConfigSchema.default(() => SttConfigSchema.parse({})),
  })
  .strict();

export const TelegramMediaConfigSchema = z.object({
  enabled: z.boolean().default(true),
  max_download_mb: z.number().int().min(1).max(20).default(20),
  max_images_per_message: z.number().int().min(1).max(10).default(8),
});

export type TelegramMediaConfig = z.infer<typeof TelegramMediaConfigSchema>;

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

export const InboxSourceModeSchema = z.enum(["immediate", "batch", "digest", "drop", "run"]);
export type InboxSourceMode = z.infer<typeof InboxSourceModeSchema>;

export const InboxSourceUrgencySchema = z.enum(["low", "normal", "high"]);
export type InboxSourceUrgency = z.infer<typeof InboxSourceUrgencySchema>;

export const InboxSourceKindSchema = z.enum([
  "update",
  "completed",
  "blocked",
  "question",
  "alert",
  "resolved",
]);
export type InboxSourceKind = z.infer<typeof InboxSourceKindSchema>;

export const InboxSourceRuleMatchSchema = z
  .object({
    /** Every listed tag must be present on the event (AND). */
    tags: z.array(InboxEventTagSchema).min(1).max(16).optional(),
    /** At least one listed tag must be present on the event (OR). */
    any_tags: z.array(InboxEventTagSchema).min(1).max(16).optional(),
    /** Optional event kind filter. */
    kind: InboxSourceKindSchema.optional(),
  })
  .strict()
  .refine(
    (val) => val.tags !== undefined || val.any_tags !== undefined || val.kind !== undefined,
    "rule match must specify at least one of tags, any_tags, or kind",
  );

export type InboxSourceRuleMatch = z.infer<typeof InboxSourceRuleMatchSchema>;

/**
 * Per-source event routing rule matched in order against event tags and/or kind.
 * Intentionally excludes `trust_profile`: trust is assigned solely from the authenticated client.
 */
export const InboxSourceRuleSchema = z
  .object({
    match: InboxSourceRuleMatchSchema,
    mode: InboxSourceModeSchema.optional(),
    run: z.string().trim().min(1).optional(),
    min_urgency: InboxSourceUrgencySchema.optional(),
    cooldown_seconds: z.number().int().min(0).max(86_400).optional(),
    flap_debounce_seconds: z.number().int().min(0).max(3_600).optional(),
    desk_dwell_seconds: z.number().int().min(0).max(14_400).optional(),
    desk_suppress_kinds: z.array(InboxSourceKindSchema).max(6).optional(),
    batch_window_seconds: z.number().int().min(1).max(3_600).optional(),
    quiet_hours: InboxQuietHoursSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === "run" && !val.run) {
      ctx.addIssue({
        code: "custom",
        path: ["run"],
        message: 'mode "run" requires a "<skill>/<script>" target in `run`',
      });
    }
    if (val.run && val.mode !== undefined && val.mode !== "run") {
      ctx.addIssue({
        code: "custom",
        path: ["run"],
        message: '`run` can only be set when `mode` is "run" or omitted',
      });
    }
    const hasActionOrOverride =
      val.mode !== undefined ||
      val.run !== undefined ||
      val.min_urgency !== undefined ||
      val.cooldown_seconds !== undefined ||
      val.flap_debounce_seconds !== undefined ||
      val.desk_dwell_seconds !== undefined ||
      val.desk_suppress_kinds !== undefined ||
      val.batch_window_seconds !== undefined ||
      val.quiet_hours !== undefined;
    if (!hasActionOrOverride) {
      ctx.addIssue({
        code: "custom",
        message: "rule must specify at least one action or override (such as mode or run)",
      });
    }
  })
  .transform((val) => ({
    ...val,
    ...(val.mode === undefined && val.run ? { mode: "run" as const } : {}),
  }));

export type InboxSourceRule = z.infer<typeof InboxSourceRuleSchema>;

export const InboxSourceConfigSchema = z
  .object({
    mode: InboxSourceModeSchema.optional(),
    run: z.string().trim().min(1).optional(),
    min_urgency: InboxSourceUrgencySchema.default("low"),
    cooldown_seconds: z.number().int().min(0).max(86_400).default(0),
    flap_debounce_seconds: z.number().int().min(0).max(3_600).default(0),
    desk_dwell_seconds: z.number().int().min(0).max(14_400).default(0),
    desk_suppress_kinds: z.array(InboxSourceKindSchema).max(6).default([]),
    batch_window_seconds: z.number().int().min(1).max(3_600).default(60),
    quiet_hours: InboxQuietHoursSchema.optional(),
    /** Escalate a relayed Herdr blocker still unanswered this long away from the desk (opt-in). */
    escalate_unanswered_seconds: z.number().int().min(1).max(86_400).optional(),
    trust_profile: TrustProfileSchema.optional(),
    rules: z.array(InboxSourceRuleSchema).max(64).default([]),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === "run" && !val.run) {
      ctx.addIssue({
        code: "custom",
        path: ["run"],
        message: 'mode "run" requires a "<skill>/<script>" target in `run`',
      });
    }
    if (val.run && val.mode !== undefined && val.mode !== "run") {
      ctx.addIssue({
        code: "custom",
        path: ["run"],
        message: '`run` can only be set when `mode` is "run" or omitted',
      });
    }
  })
  .transform((val) => ({
    ...val,
    mode: (val.mode ?? (val.run ? "run" : "immediate")) as InboxSourceMode,
  }));

export type InboxSourceConfig = z.infer<typeof InboxSourceConfigSchema>;

export const InboxBudgetConfigSchema = z
  .object({
    max_per_source_per_hour: z.number().int().min(0).max(1_000).default(6),
    max_total_per_day: z.number().int().min(0).max(10_000).default(30),
    fail_open_high_urgency: z.boolean().default(true),
  })
  .strict();

export type InboxBudgetConfig = z.infer<typeof InboxBudgetConfigSchema>;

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
  .strict();

export type InboxDigestConfig = z.infer<typeof InboxDigestConfigSchema>;

export const InboxTriageConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().min(1_000).max(120_000).default(15_000),
    max_recent_events: z.number().int().min(0).max(50).default(5),
    max_prefs_chars: z.number().int().min(200).max(32_000).default(4_000),
    max_feedback_examples: z.number().int().min(0).max(20).default(5),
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
  herdr_focus_base_url: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((raw) => {
      try {
        const parsed = new URL(raw);
        return (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          parsed.hostname.length > 0 &&
          !parsed.username &&
          !parsed.password &&
          !parsed.search &&
          !parsed.hash
        );
      } catch {
        return false;
      }
    }, "herdr_focus_base_url must be an absolute http(s) URL without credentials, query, or fragment")
    .transform((raw) => raw.replace(/\/+$/, ""))
    .optional(),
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
    max_feedback_examples: 5,
  }),
});

export type InboxConfig = z.infer<typeof InboxConfigSchema>;

export const TellEscalationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  high_delay_minutes: z.number().positive().max(1440).default(15),
  emergency_delay_minutes: z.number().positive().max(1440).default(5),
});

export type TellEscalationConfig = z.infer<typeof TellEscalationConfigSchema>;

export const LIVE_VOICE_PROVIDERS = [
  "auto",
  "openai",
  "openrouter",
  "gemini",
  "xai",
  "realtime_ws",
  "self_hosted",
  "cascaded",
] as const;
export type LiveVoiceProviderKind = (typeof LIVE_VOICE_PROVIDERS)[number];

export const LIVE_VOICE_TRANSPORTS = ["websocket", "webrtc"] as const;
export type LiveVoiceTransportConfig = (typeof LIVE_VOICE_TRANSPORTS)[number];

export const DEFAULT_OPENAI_REALTIME_VOICES = [
  { id: "marin", label: "Marin" },
  { id: "cedar", label: "Cedar" },
  { id: "ash", label: "Ash" },
  { id: "ballad", label: "Ballad" },
  { id: "coral", label: "Coral" },
  { id: "echo", label: "Echo" },
  { id: "sage", label: "Sage" },
  { id: "shimmer", label: "Shimmer" },
  { id: "verse", label: "Verse" },
  { id: "alloy", label: "Alloy" },
];

export const DEFAULT_UNHARNESS_LIVE_VOICE_CONFIG = {
  enabled: false,
  provider: "auto" as LiveVoiceProviderKind,
  model: "",
  base_url: "",
  api_key_env: "",
  voice: "george",
  voices: DEFAULT_OPENAI_REALTIME_VOICES.map((v) => ({ ...v })),
  transports: ["websocket"] as LiveVoiceTransportConfig[],
  allow_webrtc: false,
  idle_timeout_seconds: 180,
  disconnect_timeout_seconds: 15,
  max_call_minutes: 60,
  daily_budget_minutes: 60,
  sample_rate: 24_000,
  context_staging: true,
  allow_spoken_deny: false,
  allow_spoken_question_answers: false,
  allow_restricted_context: false,
};

export const UnharnessLiveVoiceConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.enum(LIVE_VOICE_PROVIDERS).default("auto"),
    model: z.string().max(128).default(""),
    base_url: z.string().max(512).default(""),
    api_key_env: z
      .string()
      .max(64)
      .refine(
        (v) => v === "" || /^[A-Z][A-Z0-9_]*$/.test(v),
        "api_key_env must be empty or an uppercase environment variable name",
      )
      .default(""),
    voice: z.string().min(1).max(64).default("george"),
    voices: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          label: z.string().min(1).max(64),
        }),
      )
      .max(16)
      .default(() => DEFAULT_OPENAI_REALTIME_VOICES.map((v) => ({ ...v }))),
    transports: z.array(z.enum(LIVE_VOICE_TRANSPORTS)).min(1).max(2).default(["websocket"]),
    allow_webrtc: z.boolean().default(false),
    idle_timeout_seconds: z.number().int().min(10).max(3600).default(180),
    disconnect_timeout_seconds: z.number().int().min(5).max(300).default(15),
    max_call_minutes: z.number().int().min(1).max(240).default(60),
    daily_budget_minutes: z.number().int().min(0).max(1440).default(60),
    sample_rate: z.number().int().min(8000).max(48_000).default(24_000),
    context_staging: z.boolean().default(true),
    allow_spoken_deny: z.boolean().default(false),
    allow_spoken_question_answers: z.boolean().default(false),
    allow_restricted_context: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    const uniqueTransports = new Set(val.transports);
    if (uniqueTransports.size !== val.transports.length) {
      ctx.addIssue({
        code: "custom",
        path: ["transports"],
        message: "channels.unharness.live_voice.transports must not contain duplicates",
      });
    }
    if (val.transports.includes("webrtc") && !val.allow_webrtc) {
      ctx.addIssue({
        code: "custom",
        path: ["allow_webrtc"],
        message:
          "webrtc transport sends call audio over classical DTLS-SRTP directly from the device; set allow_webrtc: true to opt in explicitly",
      });
    }
    if (val.transports.includes("webrtc") && val.provider !== "openai" && val.provider !== "auto") {
      ctx.addIssue({
        code: "custom",
        path: ["transports"],
        message: `provider "${val.provider}" only supports the "websocket" transport`,
      });
    }
    if (val.allow_restricted_context && val.provider !== "self_hosted") {
      ctx.addIssue({
        code: "custom",
        path: ["allow_restricted_context"],
        message:
          'allow_restricted_context is only permitted when provider is "self_hosted" (third-party voice providers must never receive restricted-host context)',
      });
    }
    if (val.base_url.trim().length > 0) {
      try {
        const parsed = new URL(val.base_url.trim());
        if (!["https:", "http:", "wss:", "ws:"].includes(parsed.protocol)) {
          ctx.addIssue({
            code: "custom",
            path: ["base_url"],
            message: "base_url must use https://, http://, wss://, or ws://",
          });
        }
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["base_url"],
          message: "base_url must be a valid URL",
        });
      }
    }
  });

export type UnharnessLiveVoiceConfig = z.infer<typeof UnharnessLiveVoiceConfigSchema>;

export const DEFAULT_UNHARNESS_TTS_CONFIG = {
  enabled: true,
  model: "elevenlabs/eleven-v4-turbo",
  voice: "george",
  max_chars: 12_000,
} as const;

export const UnharnessTtsConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_UNHARNESS_TTS_CONFIG.enabled),
    model: z.string().min(1).max(128).default(DEFAULT_UNHARNESS_TTS_CONFIG.model),
    voice: z.string().min(1).max(128).default(DEFAULT_UNHARNESS_TTS_CONFIG.voice),
    speed: z.number().min(0.5).max(2.0).optional(),
    max_chars: z
      .number()
      .int()
      .min(200)
      .max(50_000)
      .default(DEFAULT_UNHARNESS_TTS_CONFIG.max_chars),
  })
  .strict();

export type UnharnessTtsConfig = z.infer<typeof UnharnessTtsConfigSchema>;

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const BACKEND_ID_RE = /^[a-zA-Z0-9._-]+$/;

function validateAttentionWebhookUrlString(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `invalid attention_webhook url: "${rawUrl}"`;
  }
  if (parsed.username || parsed.password) {
    return "attention_webhook url must not include embedded credentials";
  }
  if (parsed.protocol === "https:") return null;
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return null;
  return `attention_webhook url must use https:// (or loopback http:// for local testing), got "${rawUrl}"`;
}

export const UnharnessAttentionRelayConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    auth_type: z.enum(["hmac", "bearer"]).default("hmac"),
    secret_env: z
      .string()
      .regex(ENV_VAR_NAME_RE, "invalid secret_env name")
      .default("UNHARNESS_ATTENTION_RELAY_SECRET"),
    backend_names: z
      .record(
        z.string().regex(BACKEND_ID_RE, "invalid backend_id"),
        z.string().trim().min(1).max(80),
      )
      .default({}),
  })
  .strict();

export type UnharnessAttentionRelayConfig = z.infer<typeof UnharnessAttentionRelayConfigSchema>;

export const DEFAULT_UNHARNESS_ATTENTION_RELAY_CONFIG: UnharnessAttentionRelayConfig = {
  enabled: false,
  auth_type: "hmac",
  secret_env: "UNHARNESS_ATTENTION_RELAY_SECRET",
  backend_names: {},
};

export const UnharnessAttentionWebhookConfigSchema = z
  .object({
    url: z.string().trim().min(1).max(512),
    auth_type: z.enum(["hmac", "bearer"]).default("hmac"),
    secret_env: z.string().regex(ENV_VAR_NAME_RE, "invalid secret_env name"),
    timeout_ms: z.number().int().min(500).max(30_000).default(5_000),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const err = validateAttentionWebhookUrlString(entry.url);
    if (err !== null) {
      ctx.addIssue({ code: "custom", path: ["url"], message: err });
    }
  });

export type UnharnessAttentionWebhookConfig = z.infer<typeof UnharnessAttentionWebhookConfigSchema>;

export const UnharnessChannelConfigSchema = z.object({
  enabled: z.boolean().default(false),
  bind: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(4174),
  backend_id: z
    .string()
    .min(1)
    .max(64)
    .regex(BACKEND_ID_RE, "invalid backend_id")
    .default("personal-agent"),
  display_name: z.string().min(1).max(80).default("Personal Assistant"),
  public_origin: z.string().max(256).default(""),
  allowed_origins: z.array(z.string().min(1).max(256)).max(16).default([]),
  trust_cloudflare_headers: z.boolean().default(false),
  vapid_subject: z.string().max(256).default(""),
  static_dir: z.string().max(512).default(""),
  when_busy: z.enum(["steer", "follow_up"]).default("steer"),
  max_attachment_mb: z.number().int().min(1).max(20).default(10),
  message_feedback: z.boolean().default(true),
  attention_relay: UnharnessAttentionRelayConfigSchema.default(() => ({
    ...DEFAULT_UNHARNESS_ATTENTION_RELAY_CONFIG,
    backend_names: {},
  })),
  attention_webhooks: z.array(UnharnessAttentionWebhookConfigSchema).max(8).default([]),
  tts: UnharnessTtsConfigSchema.default(() => ({ ...DEFAULT_UNHARNESS_TTS_CONFIG })),
  live_voice: UnharnessLiveVoiceConfigSchema.default(() => ({
    ...DEFAULT_UNHARNESS_LIVE_VOICE_CONFIG,
    voices: DEFAULT_UNHARNESS_LIVE_VOICE_CONFIG.voices.map((v) => ({ ...v })),
    transports: [...DEFAULT_UNHARNESS_LIVE_VOICE_CONFIG.transports],
  })),
});

export type UnharnessChannelConfig = z.infer<typeof UnharnessChannelConfigSchema>;

function defaultPolicyApproveTools(): string[] {
  return [...new Set(["propose_plan", ...getExtensionDefaultApproveToolNames()])];
}

export const AgentConfigSchema = z
  .object({
    schema_version: z.literal(2).default(2),
    models: ModelsConfigSchema.default(() => ({
      primary: { provider: "faux" as const },
      fallbacks: [],
      wait: { ...DEFAULT_PROVIDER_WAIT_CONFIG },
      shadow: {
        ...DEFAULT_SHADOW_MODEL_CONFIG,
        budgets: { ...DEFAULT_SHADOW_BUDGETS_CONFIG },
      },
    })),
    budgets: BudgetsConfigSchema.default(() => ({
      ...DEFAULT_BUDGETS_CONFIG,
      telemetry: { ...DEFAULT_TELEMETRY_CONFIG },
    })),
    context: ContextConfigSchema.default(() => ({ ...DEFAULT_CONTEXT_CONFIG })),
    policy: z
      .object({
        deny: z.array(z.string().min(1)).default([]),
        approve: z.array(z.string().min(1)).default(defaultPolicyApproveTools),
        labels: z
          .object({
            mode: z.enum(["shadow", "enforce"]).default("shadow"),
            sources: z
              .record(
                z.string().regex(LABEL_SOURCE_KEY_RE, "invalid label source key"),
                LabelOverrideSchema,
              )
              .optional(),
          })
          .strict()
          .default({ mode: "shadow" }),
        hosts: z
          .record(z.string().regex(HOST_LABEL_RE, "invalid host label"), HostConfigSchema)
          .default({}),
      })
      .strict()
      .default(() => ({
        deny: [],
        approve: defaultPolicyApproveTools(),
        labels: { mode: "shadow" as const },
        hosts: {},
      })),
    inbox: InboxConfigSchema.default(() => InboxConfigSchema.parse({})),
    supervision: z
      .object({
        autopilot_max_hours: z.number().positive().max(168).default(DEFAULT_AUTOPILOT_MAX_HOURS),
        brief_min_away_minutes: z.number().int().min(1).max(1440).default(15),
        attention: FleetAttentionConfigSchema.default(() => FleetAttentionConfigSchema.parse({})),
        keepalive: KeepaliveConfigSchema.default(() => KeepaliveConfigSchema.parse({})),
        runs: RunsConfigSchema.default(() => RunsConfigSchema.parse({})),
        run_templates: z
          .record(
            z.string().regex(/^[a-z][a-z0-9-]{0,22}$/, "invalid run template name"),
            RunTemplateSchema,
          )
          .default({}),
        autopilot: AutopilotConfigSchema.default(() => AutopilotConfigSchema.parse({})),
      })
      .strict()
      .default(() => ({
        autopilot_max_hours: DEFAULT_AUTOPILOT_MAX_HOURS,
        brief_min_away_minutes: 15,
        attention: FleetAttentionConfigSchema.parse({}),
        keepalive: KeepaliveConfigSchema.parse({}),
        runs: RunsConfigSchema.parse({}),
        run_templates: {},
        autopilot: AutopilotConfigSchema.parse({}),
      })),
    channels: z
      .object({
        telegram: z
          .object({
            enabled: z.boolean().default(false),
            poll_timeout_seconds: z.number().int().min(1).max(60).default(30),
            debounce_ms: z.number().int().min(0).max(10_000).default(1200),
            adaptive_debounce: z.boolean().default(false),
            when_busy: z.enum(["steer", "followUp"]).default("steer"),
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
        unharness: UnharnessChannelConfigSchema.default(() =>
          UnharnessChannelConfigSchema.parse({}),
        ),
      })
      .default(() => ({
        telegram: {
          enabled: false,
          poll_timeout_seconds: 30,
          debounce_ms: 1200,
          adaptive_debounce: false,
          when_busy: "steer" as const,
          media: {
            enabled: true,
            max_download_mb: 20,
            max_images_per_message: 8,
          },
        },
        tell: {
          enabled: true,
          default_level: "normal" as const,
          escalation: {
            enabled: false,
            high_delay_minutes: 15,
            emergency_delay_minutes: 5,
          },
        },
        unharness: UnharnessChannelConfigSchema.parse({}),
      })),
    voice: VoiceConfigSchema.default(() => VoiceConfigSchema.parse({})),
    extensions: z
      .record(z.string(), z.unknown())
      .default({})
      .transform((raw, ctx) =>
        parseExtensionsConfig(raw, (path, message) => {
          ctx.addIssue({ code: "custom", path, message });
        }),
      ),
  })
  .strict()
  .superRefine((val, ctx) => {
    const profiles = collectHostTrustProfiles(val);
    validateExtensionsWithHostTrust(val.extensions, profiles, (path, message) => {
      ctx.addIssue({ code: "custom", path, message });
    });
    validateExtensionsCoreConfig(val, val.extensions, (path, message) => {
      ctx.addIssue({ code: "custom", path, message });
    });
  });

export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export interface ResolvedHostTrustProfile {
  host: string;
  trustProfile: TrustProfile;
  sources: string[];
}

type HostTrustConfigSlice = {
  policy: { hosts: Record<string, HostConfig> };
  extensions: Record<string, unknown>;
  inbox?: Pick<InboxConfig, "sources">;
};

/**
 * Resolves effective per-host trust profiles across `policy.hosts`, `inbox.sources`,
 * and all registered extension host trust declarations using strictest-wins (fail-closed)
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

  for (const [host, cfg] of Object.entries(config.policy.hosts)) {
    record(host, cfg.trust_profile, "policy:hosts");
  }
  for (const entry of collectExtensionHostTrustEntries(config.extensions)) {
    record(entry.host, entry.trustProfile, entry.source);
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

function assertConfigV2File(raw: unknown, fileName: string): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid ${fileName}: expected a YAML mapping with schema_version: 2 (see ${CONFIG_V2_MAPPING_DOC}).`,
    );
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    throw new Error(
      `Unsupported config in ${fileName}: missing schema_version: 2. Migrate v1 files using the v1-to-v2 key mapping in ${CONFIG_V2_MAPPING_DOC} and validate with \`task doctor\`.`,
    );
  }

  const version = raw.schema_version;
  const unknownKeys = keys.filter((key) => !CONFIG_V2_TOP_LEVEL_KEYS.has(key));

  if (version !== undefined && version !== 2) {
    throw new Error(
      `Unsupported schema_version (${String(version)}) in ${fileName}: Config v2 requires schema_version: 2. Migrate v1 files using the v1-to-v2 key mapping in ${CONFIG_V2_MAPPING_DOC} and validate with \`task doctor\`.`,
    );
  }

  if (unknownKeys.length > 0) {
    throw new Error(
      `Unsupported top-level key(s) in ${fileName}: ${unknownKeys.join(", ")}. Config v1 files are no longer supported; migrate to schema_version: 2 using the v1-to-v2 key mapping in ${CONFIG_V2_MAPPING_DOC} and validate with \`task doctor\`.`,
    );
  }

  if (version !== 2) {
    throw new Error(
      `Missing schema_version: 2 in ${fileName}. Config v1 files are no longer supported; migrate using the v1-to-v2 key mapping in ${CONFIG_V2_MAPPING_DOC} and validate with \`task doctor\`.`,
    );
  }

  return raw;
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

/**
 * Moves a file's legacy `channels.telegram.voice` block into `voice.stt` before
 * cross-file merging, so a legacy override in `agent.local.yaml` still wins over
 * `voice.stt` defaults in `agent.yaml`. Within one file, explicit `voice.stt`
 * keys take precedence over the legacy block.
 */
function migrateLegacyVoiceConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const channels = raw.channels;
  if (!isPlainObject(channels)) return raw;
  const telegram = channels.telegram;
  if (!isPlainObject(telegram) || !("voice" in telegram)) return raw;
  const { voice: legacy, ...telegramRest } = telegram;
  const voice = isPlainObject(raw.voice) ? raw.voice : {};
  return {
    ...raw,
    channels: { ...channels, telegram: telegramRest },
    voice: { ...voice, stt: deepMerge(legacy, voice.stt) },
  };
}

export function loadConfig(
  rootDir: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
  options: LoadConfigOptions = {},
): AgentConfig {
  const basePath = join(rootDir, "agent.yaml");
  const localPath = join(rootDir, "agent.local.yaml");

  const hasBase = existsSync(basePath);
  const hasLocal = existsSync(localPath);

  const base = hasBase
    ? migrateLegacyVoiceConfig(assertConfigV2File(parseYamlFile(basePath), "agent.yaml"))
    : {};
  const local = hasLocal
    ? migrateLegacyVoiceConfig(assertConfigV2File(parseYamlFile(localPath), "agent.local.yaml"))
    : {};
  const merged = deepMerge(base, local);
  const parsed = structuredClone(AgentConfigSchema.parse(merged));

  const platform = options.platform ?? process.platform;
  applyExtensionPlatformOverrides(parsed.extensions, platform);

  // Core environment overrides (bind/port/origin/voice) without placing secrets in YAML.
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
  if (env.UNHARNESS_TRUST_CLOUDFLARE?.trim()) {
    parsed.channels.unharness.trust_cloudflare_headers = parseBooleanEnv(
      env.UNHARNESS_TRUST_CLOUDFLARE,
      "UNHARNESS_TRUST_CLOUDFLARE",
    );
  }
  if (env.UNHARNESS_VAPID_SUBJECT?.trim()) {
    parsed.channels.unharness.vapid_subject = env.UNHARNESS_VAPID_SUBJECT.trim();
  }
  if (env.UNHARNESS_LIVE_VOICE_ENABLED?.trim()) {
    parsed.channels.unharness.live_voice.enabled = parseBooleanEnv(
      env.UNHARNESS_LIVE_VOICE_ENABLED,
      "UNHARNESS_LIVE_VOICE_ENABLED",
    );
  }
  if (env.UNHARNESS_LIVE_VOICE_PROVIDER?.trim()) {
    const provider = z
      .enum(LIVE_VOICE_PROVIDERS)
      .safeParse(env.UNHARNESS_LIVE_VOICE_PROVIDER.trim());
    if (!provider.success) {
      throw new Error(
        `Invalid UNHARNESS_LIVE_VOICE_PROVIDER: expected ${LIVE_VOICE_PROVIDERS.join(", ")}`,
      );
    }
    parsed.channels.unharness.live_voice.provider = provider.data;
  }
  if (env.UNHARNESS_LIVE_VOICE_BASE_URL?.trim()) {
    const rawBaseUrl = env.UNHARNESS_LIVE_VOICE_BASE_URL.trim();
    try {
      const parsedUrl = new URL(rawBaseUrl);
      if (!["https:", "http:", "wss:", "ws:"].includes(parsedUrl.protocol)) {
        throw new Error("unsupported protocol");
      }
    } catch {
      throw new Error(
        "Invalid UNHARNESS_LIVE_VOICE_BASE_URL: expected an http(s):// or ws(s):// URL",
      );
    }
    parsed.channels.unharness.live_voice.base_url = rawBaseUrl;
  }
  if (env.AGENT_VOICE_PROVIDER?.trim()) {
    const provider = SttConfigSchema.shape.provider.safeParse(env.AGENT_VOICE_PROVIDER.trim());
    if (!provider.success) {
      throw new Error(`Invalid AGENT_VOICE_PROVIDER: expected ${STT_PROVIDERS.join(", ")}`);
    }
    parsed.voice.stt.provider = provider.data;
  }
  if (env.AGENT_VOICE_ALLOW_CLOUD_FALLBACK?.trim()) {
    parsed.voice.stt.allow_cloud_fallback = parseBooleanEnv(
      env.AGENT_VOICE_ALLOW_CLOUD_FALLBACK,
      "AGENT_VOICE_ALLOW_CLOUD_FALLBACK",
    );
  }
  if (env.AGENT_VOICE_OPENROUTER_MODEL?.trim()) {
    parsed.voice.stt.openrouter_model = env.AGENT_VOICE_OPENROUTER_MODEL.trim();
  }
  if (env.AGENT_VOICE_OPENAI_MODEL?.trim()) {
    parsed.voice.stt.openai_model = env.AGENT_VOICE_OPENAI_MODEL.trim();
  }

  applyExtensionEnvOverrides(parsed.extensions, env);

  return parsed;
}

export function loadSoulPrompt(rootDir: string = process.cwd()): string {
  const basePath = join(rootDir, "SOUL.md");
  const localPath = join(rootDir, "SOUL.local.md");
  const parts: string[] = [];
  if (existsSync(basePath)) parts.push(readFileSync(basePath, "utf8").trim());
  if (existsSync(localPath)) parts.push(readFileSync(localPath, "utf8").trim());
  return parts.join("\n\n");
}
