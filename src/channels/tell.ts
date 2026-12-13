import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { AgentConfig } from "../config.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";
import { stripCopyTags } from "./telegram-format.ts";

export const TELL_LEVELS = ["low", "normal", "high", "critical"] as const;
export type TellLevel = (typeof TELL_LEVELS)[number];

export const TELL_NOTIFICATION_TYPES = ["info", "success", "warning", "failure"] as const;
export type TellNotificationType = (typeof TELL_NOTIFICATION_TYPES)[number];

const MAX_URL_LENGTH = 1024;
const TELL_TIMEOUT_MS = 10_000;
const PUSHOVER_TAG_RE = /^[a-zA-Z0-9._-]{1,64}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to reject ASCII control characters in URLs
const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;

export interface TellAlertOptions {
  title?: string;
  level?: TellLevel | "urgent";
  type?: TellNotificationType;
  url?: string;
  pushover_tag?: string;
  body: string;
}

export interface TellNotifyResult {
  delivered: boolean;
  outcome?: string;
  route?: string;
  receipt?: string;
  reason?: string;
}

export interface TellCancelResult {
  cancelled: boolean;
  reason?: string;
}

/** Normalize Tell urgency levels, mapping legacy `"urgent"` to `"critical"`. */
export function normalizeTellLevel(level: TellLevel | "urgent"): TellLevel {
  return level === "urgent" ? "critical" : level;
}

/** Validate an http(s) notification URL (max 1024 chars, no control chars or whitespace). */
export function validateTellUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_OR_WHITESPACE_RE.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/** Validate a Pushover alert tag slug (`/^[a-zA-Z0-9._-]{1,64}$/`, no leading `-` flag). */
export function validatePushoverTag(raw: string): string | null {
  if (!PUSHOVER_TAG_RE.test(raw) || raw.startsWith("-")) {
    return null;
  }
  return raw;
}

interface ParsedTellJson {
  outcome?: string;
  route?: string;
  receipt?: string;
  reason?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseTellJsonOutput(stdout: string): ParsedTellJson {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;

    const outcome = nonEmptyString(record.outcome);
    const route = nonEmptyString(record.route);
    let receipt = nonEmptyString(record.receipt);
    let reason = nonEmptyString(record.reason) ?? nonEmptyString(record.error);

    if (Array.isArray(record.attempts)) {
      let attemptReason: string | undefined;
      for (const item of record.attempts) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
        const attempt = item as Record<string, unknown>;
        if (!receipt) receipt = nonEmptyString(attempt.receipt);
        const r = nonEmptyString(attempt.reason);
        if (r) attemptReason = r;
      }
      if (!reason) reason = attemptReason;
    }

    return { outcome, route, receipt, reason };
  } catch {
    return {};
  }
}

/**
 * Outbound proactive notification bridge delegating to `../tell` (`tell notify`).
 * Keeps notification routing, presence-aware desktop cascades, and redaction in Tell.
 */
export class TellNotifier {
  private readonly enabled: boolean;
  private readonly defaultLevel: TellLevel;
  private readonly runner: CommandRunner;

  constructor(
    config: Pick<AgentConfig["channels"]["tell"], "enabled" | "default_level">,
    runner: CommandRunner = bunCommandRunner,
  ) {
    this.enabled = config.enabled;
    this.defaultLevel = normalizeTellLevel(config.default_level);
    this.runner = runner;
  }

  async notify(options: TellAlertOptions): Promise<TellNotifyResult> {
    if (!this.enabled) return { delivered: false, reason: "tell disabled" };
    const body = stripCopyTags(options.body).trim().slice(0, 1000);
    if (!body) return { delivered: false, reason: "empty message" };

    if (options.type !== undefined && !TELL_NOTIFICATION_TYPES.includes(options.type)) {
      return { delivered: false, reason: "invalid notification type" };
    }

    let validUrl: string | undefined;
    if (options.url !== undefined) {
      const checked = validateTellUrl(options.url);
      if (!checked) {
        return {
          delivered: false,
          reason: "invalid url: must be an http(s) URL up to 1024 characters",
        };
      }
      validUrl = checked;
    }

    let validTag: string | undefined;
    if (options.pushover_tag !== undefined) {
      const checked = validatePushoverTag(options.pushover_tag);
      if (!checked) {
        return {
          delivered: false,
          reason: "invalid pushover_tag: must match /^[a-zA-Z0-9._-]{1,64}$/ without leading '-'",
        };
      }
      validTag = checked;
    }

    const level = normalizeTellLevel(options.level ?? this.defaultLevel);
    const argv = ["tell", "--json", "notify", "--level", level];
    if (options.title?.trim()) {
      argv.push("--title", options.title.trim().slice(0, 100));
    }
    if (options.type) {
      argv.push("--type", options.type);
    }
    if (validUrl) {
      argv.push("--url", validUrl);
    }
    if (validTag) {
      argv.push("--pushover-tag", validTag);
    }
    argv.push("-");

    try {
      const result = await this.runner.exec(argv, { stdin: body, timeoutMs: TELL_TIMEOUT_MS });
      const parsed = parseTellJsonOutput(result.stdout);

      if (result.exitCode === 0) {
        return {
          delivered: true,
          outcome: parsed.outcome ?? "accepted",
          ...(parsed.route ? { route: parsed.route } : {}),
          ...(parsed.receipt ? { receipt: parsed.receipt } : {}),
        };
      }

      if (result.exitCode === 5) {
        return {
          delivered: false,
          outcome: parsed.outcome ?? "uncertain",
          ...(parsed.route ? { route: parsed.route } : {}),
          ...(parsed.receipt ? { receipt: parsed.receipt } : {}),
          reason: parsed.reason ?? "uncertain delivery (tell exited 5)",
        };
      }

      return {
        delivered: false,
        ...(parsed.outcome ? { outcome: parsed.outcome } : {}),
        ...(parsed.route ? { route: parsed.route } : {}),
        ...(parsed.receipt ? { receipt: parsed.receipt } : {}),
        reason: parsed.reason ?? `tell exited ${result.exitCode}`,
      };
    } catch {
      return { delivered: false, reason: "tell unavailable" };
    }
  }

  async cancelPushoverTag(tag: string): Promise<TellCancelResult> {
    if (!this.enabled) return { cancelled: false, reason: "tell disabled" };
    const validTag = validatePushoverTag(tag);
    if (!validTag) {
      return {
        cancelled: false,
        reason: "invalid pushover_tag: must match /^[a-zA-Z0-9._-]{1,64}$/ without leading '-'",
      };
    }

    const argv = ["tell", "pushover", "cancel", "--tag", validTag];
    try {
      const result = await this.runner.exec(argv, { timeoutMs: TELL_TIMEOUT_MS });
      if (result.exitCode === 0) return { cancelled: true };
      return { cancelled: false, reason: `tell exited ${result.exitCode}` };
    } catch {
      return { cancelled: false, reason: "tell unavailable" };
    }
  }
}

export function createTellTools(notifier: TellNotifier) {
  const sendAlert = defineTool({
    name: "tell_notify",
    description:
      "Send a proactive alert notification to the operator via Tell (respects Tell's configured desktop/Pushover/cascade routing). Use sparingly for important or time-sensitive alerts.",
    parameters: Type.Object(
      {
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
        body: Type.String({ minLength: 1, maxLength: 1000 }),
        level: Type.Optional(StringEnum(TELL_LEVELS)),
        type: Type.Optional(StringEnum(TELL_NOTIFICATION_TYPES)),
        url: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
        pushover_tag: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const result = await notifier.notify({
        title: args.title,
        body: args.body,
        level: args.level,
        type: args.type,
        url: args.url,
        pushover_tag: args.pushover_tag,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  });

  const cancelAlert = defineTool({
    name: "tell_cancel_alert",
    description:
      "Cancel a repeating emergency Pushover alert previously sent via Tell with a pushover_tag.",
    parameters: Type.Object(
      {
        pushover_tag: Type.String({ minLength: 1, maxLength: 64 }),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const result = await notifier.cancelPushoverTag(args.pushover_tag);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  });

  return [sendAlert, cancelAlert] as const;
}
