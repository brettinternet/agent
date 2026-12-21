import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { FollowupRecord, FollowupStore } from "./store.ts";

const HOUR_MS = 3_600_000;

function serializeFollowup(item: FollowupRecord) {
  return {
    id: item.id,
    host: item.host,
    source_kind: item.sourceKind,
    source: item.source,
    channel: item.channel,
    author: item.author,
    summary: item.summary,
    ...(item.details ? { details: item.details } : {}),
    ...(item.url ? { url: item.url } : {}),
    urgency: item.urgency,
    status: item.status,
    tags: item.tags,
    first_seen_at: new Date(item.firstSeenAt).toISOString(),
    last_activity_at: new Date(item.lastActivityAt).toISOString(),
    ...(item.snoozedUntil ? { snoozed_until: new Date(item.snoozedUntil).toISOString() } : {}),
    ...(item.lastNotifiedAt
      ? { last_notified_at: new Date(item.lastNotifiedAt).toISOString() }
      : {}),
    notify_count: item.notifyCount,
    ...(item.resolvedAt ? { resolved_at: new Date(item.resolvedAt).toISOString() } : {}),
    ...(item.resolvedReason ? { resolved_reason: item.resolvedReason } : {}),
  };
}

export function createFollowupTools(store: FollowupStore, now: () => number = () => Date.now()) {
  const followupList = defineTool({
    name: "followup_list",
    description:
      "List tracked follow-ups across all connected sources (Messages, Mail, Slack, GitHub, manual). Defaults to open and snoozed items.",
    parameters: Type.Object(
      {
        status: Type.Optional(
          Type.Union([
            Type.Literal("open"),
            Type.Literal("snoozed"),
            Type.Literal("resolved"),
            Type.Literal("dismissed"),
            Type.Literal("all"),
          ]),
        ),
        source_kind: Type.Optional(
          Type.String({
            description: "Filter by source kind (e.g. 'imessage', 'mail', 'slack', 'manual').",
          }),
        ),
        host: Type.Optional(Type.String({ description: "Optional host filter." })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(params) {
      const items = store.list({
        status: params.status,
        sourceKind: params.source_kind,
        host: params.host,
        limit: params.limit,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { count: items.length, followups: items.map(serializeFollowup) },
              null,
              2,
            ),
          },
        ],
        details: { count: items.length },
      };
    },
  });

  const followupTrack = defineTool({
    name: "followup_track",
    description:
      "Manually track a follow-up item in the agent's durable follow-up ledger (for example, waiting on someone or checking back in a couple of days).",
    parameters: Type.Object(
      {
        summary: Type.String({
          minLength: 1,
          maxLength: 300,
          description: "Concise action-oriented summary of what needs follow-up.",
        }),
        details: Type.Optional(Type.String({ maxLength: 4096 })),
        source_kind: Type.Optional(
          Type.String({ description: "Optional source kind (default: 'manual')." }),
        ),
        channel: Type.Optional(Type.String({ description: "Optional person or channel name." })),
        author: Type.Optional(Type.String({ description: "Optional sender/counterparty name." })),
        urgency: Type.Optional(
          Type.Union([Type.Literal("low"), Type.Literal("normal"), Type.Literal("high")]),
        ),
        snooze_hours: Type.Optional(
          Type.Number({
            minimum: 0,
            maximum: 720,
            description: "Optional delay in hours before surfacing in the follow-up digest.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(params) {
      const current = now();
      const snoozeUntilMs =
        params.snooze_hours !== undefined && params.snooze_hours > 0
          ? current + Math.round(params.snooze_hours * HOUR_MS)
          : null;
      const created = store.createManual({
        summary: params.summary,
        details: params.details,
        sourceKind: params.source_kind,
        channel: params.channel,
        author: params.author,
        urgency: params.urgency,
        snoozeUntilMs,
        now: current,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(serializeFollowup(created), null, 2) }],
        details: { id: created.id, status: created.status },
      };
    },
  });

  const followupSnooze = defineTool({
    name: "followup_snooze",
    description:
      "Snooze a tracked follow-up by ID (or unique ID prefix) until a future time or relative delay in hours (defaults to 24h).",
    parameters: Type.Object(
      {
        id: Type.String({ minLength: 1, maxLength: 64 }),
        delay_hours: Type.Optional(
          Type.Number({
            minimum: 0.25,
            maximum: 720,
            description: "Relative hours to snooze from now (default: 24).",
          }),
        ),
        until_iso: Type.Optional(
          Type.String({ description: "Explicit ISO-8601 timestamp in the future." }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(params) {
      const current = now();
      let untilMs: number;
      if (params.until_iso) {
        const parsed = Date.parse(params.until_iso);
        if (!Number.isFinite(parsed) || parsed <= current) {
          throw new Error("until_iso must be a valid ISO-8601 timestamp in the future");
        }
        untilMs = parsed;
      } else {
        const hours = params.delay_hours ?? 24;
        untilMs = current + Math.round(hours * HOUR_MS);
      }
      const updated = store.snooze(params.id, untilMs, current);
      if (!updated) throw new Error(`Follow-up not found (or ambiguous prefix): ${params.id}`);
      return {
        content: [{ type: "text", text: JSON.stringify(serializeFollowup(updated), null, 2) }],
        details: { id: updated.id, status: updated.status },
      };
    },
  });

  const followupDismiss = defineTool({
    name: "followup_dismiss",
    description:
      "Dismiss a follow-up so it will not resurface unless new unanswered activity arrives in that thread.",
    parameters: Type.Object(
      {
        id: Type.String({ minLength: 1, maxLength: 64 }),
        reason: Type.Optional(Type.String({ maxLength: 200 })),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(params) {
      const updated = store.dismiss(params.id, params.reason, now());
      if (!updated) throw new Error(`Follow-up not found (or ambiguous prefix): ${params.id}`);
      return {
        content: [{ type: "text", text: JSON.stringify(serializeFollowup(updated), null, 2) }],
        details: { id: updated.id, status: updated.status },
      };
    },
  });

  const followupResolve = defineTool({
    name: "followup_resolve",
    description: "Mark a tracked follow-up as resolved/handled.",
    parameters: Type.Object(
      {
        id: Type.String({ minLength: 1, maxLength: 64 }),
        reason: Type.Optional(Type.String({ maxLength: 200 })),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(params) {
      const updated = store.resolve(params.id, params.reason, now());
      if (!updated) throw new Error(`Follow-up not found (or ambiguous prefix): ${params.id}`);
      return {
        content: [{ type: "text", text: JSON.stringify(serializeFollowup(updated), null, 2) }],
        details: { id: updated.id, status: updated.status },
      };
    },
  });

  return [followupList, followupTrack, followupSnooze, followupDismiss, followupResolve];
}
