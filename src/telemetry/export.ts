import type { AttributeValue, SpanAttributes } from "@earendil-works/pi-telemetry";
import {
  AGENT_ATTRS,
  computeCacheHitRatio,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  sanitizeErrorMessage,
  sanitizeSpanAttributes,
} from "./conventions.ts";
import type { StoredTraceSpan } from "./sqlite-adapter.ts";

interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values: OtlpAnyValue[] };
}

interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

function toOtlpValue(value: AttributeValue): OtlpAnyValue {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => toOtlpValue(item as AttributeValue)) } };
  }
  return { stringValue: String(value) };
}

function toOtlpAttributes(attrs: Readonly<SpanAttributes>): OtlpKeyValue[] {
  const sanitized = sanitizeSpanAttributes(attrs);
  return Object.entries(sanitized).map(([key, value]) => ({
    key,
    value: toOtlpValue(value),
  }));
}

function msToUnixNanoString(ms: number): string {
  return (BigInt(Math.max(0, Math.trunc(ms))) * 1_000_000n).toString();
}

function otlpSpanKind(kind: string): number {
  switch (kind) {
    case "server":
      return 2;
    case "client":
      return 3;
    case "producer":
      return 4;
    case "consumer":
      return 5;
    default:
      return 1; // SPAN_KIND_INTERNAL
  }
}

/**
 * Exports stored spans as secret-free OTLP-compatible JSONL (one OTLP
 * `ExportTraceServiceRequest` JSON object per traceId).
 */
export function exportOtlpJsonl(spans: readonly StoredTraceSpan[]): string {
  if (spans.length === 0) return "";

  const byTrace = new Map<string, StoredTraceSpan[]>();
  for (const span of spans) {
    const list = byTrace.get(span.traceId) ?? [];
    list.push(span);
    byTrace.set(span.traceId, list);
  }

  const lines: string[] = [];
  for (const traceSpans of byTrace.values()) {
    const otlpSpans = traceSpans.map((span) => {
      const startMs = span.startedAt;
      const endMs = span.endedAt ?? span.startedAt;
      const isError = span.status.status === "error";
      const errorMsg =
        isError && span.status.error
          ? sanitizeErrorMessage(`${span.status.error.name}: ${span.status.error.message}`)
          : undefined;

      return {
        traceId: span.traceId,
        spanId: span.spanId,
        ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
        name: span.name,
        kind: otlpSpanKind(span.kind),
        startTimeUnixNano: msToUnixNanoString(startMs),
        endTimeUnixNano: msToUnixNanoString(endMs),
        attributes: toOtlpAttributes(span.attributes),
        events: span.events.map((ev) => ({
          name: ev.name,
          timeUnixNano: msToUnixNanoString(startMs),
          attributes: toOtlpAttributes(ev.attributes),
        })),
        status: {
          code: isError ? 2 : 1,
          ...(errorMsg ? { message: errorMsg } : {}),
        },
      };
    });

    const record = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "agent" } },
              {
                key: "gen_ai.convention.version",
                value: { stringValue: OTEL_GENAI_CONVENTION_VERSION },
              },
            ],
          },
          scopeSpans: [
            {
              scope: {
                name: "agent.telemetry",
                version: OTEL_GENAI_CONVENTION_VERSION,
              },
              spans: otlpSpans,
            },
          ],
        },
      ],
    };

    lines.push(JSON.stringify(record));
  }

  return `${lines.join("\n")}\n`;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(n));
}

function formatUsdShort(usd: number): string {
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatSpanSummary(span: StoredTraceSpan): string {
  const parts: string[] = [span.name];
  if (span.caller) parts.push(`[${span.caller}]`);
  if (span.model) {
    parts.push(span.provider ? `${span.provider}/${span.model}` : span.model);
  } else if (span.toolName) {
    parts.push(`tool=${span.toolName}`);
  }
  if (span.durationMs !== null) {
    parts.push(`${span.durationMs}ms`);
  } else if (!span.settled) {
    parts.push("running");
  }

  const totalTok =
    span.inputTokens + span.outputTokens + span.cacheReadTokens + span.cacheWriteTokens;
  if (totalTok > 0) {
    let tokStr = `in=${formatCompactTokens(span.inputTokens)} out=${formatCompactTokens(span.outputTokens)}`;
    if (span.cacheReadTokens > 0 || span.cacheWriteTokens > 0) {
      tokStr += ` cacheR=${formatCompactTokens(span.cacheReadTokens)} cacheW=${formatCompactTokens(span.cacheWriteTokens)}`;
      const hit = computeCacheHitRatio(
        span.inputTokens,
        span.cacheReadTokens,
        span.cacheWriteTokens,
      );
      if (hit !== null) {
        tokStr += ` (${(hit * 100).toFixed(0)}% hit)`;
      }
    }
    parts.push(tokStr);
  }

  if (span.costUsd > 0) {
    parts.push(formatUsdShort(span.costUsd));
  }

  if (span.cacheMissReason) {
    parts.push(`cache_miss=${span.cacheMissReason}`);
  }

  if (span.status.status === "error") {
    const errMsg = span.status.error?.message
      ? sanitizeErrorMessage(span.status.error.message, 80)
      : "error";
    parts.push(`ERROR(${errMsg})`);
  }

  return parts.join(" · ");
}

/**
 * Renders stored trace spans as linked parent/child ASCII trees grouped by traceId.
 */
export function renderTraceTree(spans: readonly StoredTraceSpan[]): string {
  if (spans.length === 0) {
    return "No trace spans found.";
  }

  const byTrace = new Map<string, StoredTraceSpan[]>();
  for (const span of spans) {
    const list = byTrace.get(span.traceId) ?? [];
    list.push(span);
    byTrace.set(span.traceId, list);
  }

  const blocks: string[] = [];
  for (const [traceId, traceSpans] of byTrace.entries()) {
    const byId = new Map<number, StoredTraceSpan>();
    const children = new Map<number, StoredTraceSpan[]>();
    for (const s of traceSpans) {
      byId.set(s.id, s);
    }
    const roots: StoredTraceSpan[] = [];
    for (const s of traceSpans) {
      if (s.parentId !== null && byId.has(s.parentId)) {
        const list = children.get(s.parentId) ?? [];
        list.push(s);
        children.set(s.parentId, list);
      } else {
        roots.push(s);
      }
    }

    const first = roots[0] ?? traceSpans[0];
    const headerParts = [`Trace ${traceId.slice(0, 12)}`];
    if (first?.utcDay) headerParts.push(new Date(first.startedAt).toISOString());
    if (first?.sessionId) headerParts.push(`session=${first.sessionId}`);
    if (first?.runId) headerParts.push(`run=${first.runId}`);

    const lines: string[] = [headerParts.join("  ")];

    const renderNode = (
      node: StoredTraceSpan,
      prefix: string,
      isLast: boolean,
      isRoot: boolean,
    ) => {
      const connector = isRoot ? "" : isLast ? "└─ " : "├─ ";
      lines.push(`${prefix}${connector}${formatSpanSummary(node)}`);
      const kids = children.get(node.id) ?? [];
      const childPrefix = isRoot ? "  " : `${prefix}${isLast ? "   " : "│  "}`;
      for (let i = 0; i < kids.length; i++) {
        const kid = kids[i];
        if (!kid) continue;
        renderNode(kid, childPrefix, i === kids.length - 1, false);
      }
    };

    for (let i = 0; i < roots.length; i++) {
      const root = roots[i];
      if (!root) continue;
      renderNode(root, "", i === roots.length - 1, true);
    }

    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n\n");
}

export type ShadowEscalationKind = "escalated" | "already_approve" | "unknown";

export interface ShadowPolicySummaryRow {
  readonly rule: string;
  readonly tool: string;
  readonly baseTier: string;
  readonly wouldBeTier: string;
  readonly escalationKind: ShadowEscalationKind;
  readonly count: number;
}

export interface ShadowPolicySummary {
  readonly total: number;
  readonly escalatedCount: number;
  readonly alreadyApproveCount: number;
  readonly firstDay: string | null;
  readonly lastDay: string | null;
  readonly rows: readonly ShadowPolicySummaryRow[];
  readonly byEscalationKind: readonly { readonly key: string; readonly count: number }[];
  readonly byRule: readonly { readonly key: string; readonly count: number }[];
  readonly byTool: readonly { readonly key: string; readonly count: number }[];
  readonly byWouldBeTier: readonly { readonly key: string; readonly count: number }[];
}

function readAttrString(span: StoredTraceSpan, key: string, fallback: string): string {
  const val = span.attributes[key];
  return typeof val === "string" && val.length > 0 ? val : fallback;
}

function classifyShadowEscalation(
  baseTier: string,
  wouldBeTier: string,
  explicitKind: string,
): ShadowEscalationKind {
  if (explicitKind === "escalated" || explicitKind === "already_approve") {
    return explicitKind;
  }
  if (baseTier === "approve" && wouldBeTier === "approve") {
    return "already_approve";
  }
  if (baseTier === "allow" || (baseTier === "approve" && wouldBeTier === "deny")) {
    return "escalated";
  }
  return "unknown";
}

function sortedBuckets(map: Map<string, number>): Array<{ key: string; count: number }> {
  return [...map.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/**
 * Aggregates `policy.label.shadow` spans by rule, tool, base tier, would-be tier,
 * and escalation kind (`escalated` vs `already_approve`).
 */
export function summarizeShadowPolicySpans(spans: readonly StoredTraceSpan[]): ShadowPolicySummary {
  const grouped = new Map<string, ShadowPolicySummaryRow>();
  const byEscalationKind = new Map<string, number>();
  const byRule = new Map<string, number>();
  const byTool = new Map<string, number>();
  const byWouldBeTier = new Map<string, number>();

  let total = 0;
  let escalatedCount = 0;
  let alreadyApproveCount = 0;
  let firstDay: string | null = null;
  let lastDay: string | null = null;

  for (const span of spans) {
    if (span.name !== "policy.label.shadow") continue;
    total += 1;
    if (span.utcDay) {
      if (firstDay === null || span.utcDay < firstDay) firstDay = span.utcDay;
      if (lastDay === null || span.utcDay > lastDay) lastDay = span.utcDay;
    }

    const rule = readAttrString(span, AGENT_ATTRS.POLICY_RULE, "unknown");
    const tool = span.toolName ?? readAttrString(span, GEN_AI_ATTRS.TOOL_NAME, "unknown");
    const baseTier = readAttrString(span, AGENT_ATTRS.POLICY_BASE_TIER, "unknown");
    const wouldBeTier = readAttrString(span, AGENT_ATTRS.POLICY_WOULD_BE_TIER, "unknown");
    const explicitKind = readAttrString(span, AGENT_ATTRS.POLICY_ESCALATION_KIND, "");
    const escalationKind = classifyShadowEscalation(baseTier, wouldBeTier, explicitKind);

    if (escalationKind === "escalated") escalatedCount += 1;
    else if (escalationKind === "already_approve") alreadyApproveCount += 1;

    const composite = `${rule}\0${tool}\0${baseTier}\0${wouldBeTier}\0${escalationKind}`;
    const existing = grouped.get(composite);
    if (existing) {
      grouped.set(composite, { ...existing, count: existing.count + 1 });
    } else {
      grouped.set(composite, {
        rule,
        tool,
        baseTier,
        wouldBeTier,
        escalationKind,
        count: 1,
      });
    }

    byEscalationKind.set(escalationKind, (byEscalationKind.get(escalationKind) ?? 0) + 1);
    byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
    byTool.set(tool, (byTool.get(tool) ?? 0) + 1);
    byWouldBeTier.set(wouldBeTier, (byWouldBeTier.get(wouldBeTier) ?? 0) + 1);
  }

  const rows = [...grouped.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.escalationKind.localeCompare(b.escalationKind) ||
      a.rule.localeCompare(b.rule) ||
      a.tool.localeCompare(b.tool) ||
      a.baseTier.localeCompare(b.baseTier) ||
      a.wouldBeTier.localeCompare(b.wouldBeTier),
  );

  return {
    total,
    escalatedCount,
    alreadyApproveCount,
    firstDay,
    lastDay,
    rows,
    byEscalationKind: sortedBuckets(byEscalationKind),
    byRule: sortedBuckets(byRule),
    byTool: sortedBuckets(byTool),
    byWouldBeTier: sortedBuckets(byWouldBeTier),
  };
}

/**
 * Renders a human-readable summary of `policy.label.shadow` spans by rule, tool,
 * base tier, would-be tier, and escalation kind for operator soak review.
 */
export function renderShadowPolicySummary(
  spans: readonly StoredTraceSpan[],
  range?: { readonly day?: string; readonly fromDay?: string; readonly toDay?: string },
): string {
  const summary = summarizeShadowPolicySpans(spans);
  const rangeLabel = range?.day
    ? range.day
    : range?.fromDay || range?.toDay
      ? `${range.fromDay ?? "*"}..${range.toDay ?? "*"}`
      : summary.firstDay && summary.lastDay
        ? summary.firstDay === summary.lastDay
          ? summary.firstDay
          : `${summary.firstDay}..${summary.lastDay}`
        : "all";

  if (summary.total === 0) {
    return `No policy.label.shadow spans found (range: ${rangeLabel}).`;
  }

  const ruleWidth = Math.max("RULE".length, ...summary.rows.map((r) => r.rule.length));
  const toolWidth = Math.max("TOOL".length, ...summary.rows.map((r) => r.tool.length));
  const baseTierWidth = Math.max("BASE_TIER".length, ...summary.rows.map((r) => r.baseTier.length));
  const tierWidth = Math.max(
    "WOULD_BE_TIER".length,
    ...summary.rows.map((r) => r.wouldBeTier.length),
  );
  const kindWidth = Math.max("KIND".length, ...summary.rows.map((r) => r.escalationKind.length));

  const lines: string[] = [
    `policy.label.shadow summary (${rangeLabel}) — ${summary.total} would-be escalation${summary.total === 1 ? "" : "s"} (${summary.escalatedCount} escalated, ${summary.alreadyApproveCount} already_approve)`,
    "",
    `${"RULE".padEnd(ruleWidth)}  ${"TOOL".padEnd(toolWidth)}  ${"BASE_TIER".padEnd(baseTierWidth)}  ${"WOULD_BE_TIER".padEnd(tierWidth)}  ${"KIND".padEnd(kindWidth)}  COUNT`,
    `${"-".repeat(ruleWidth)}  ${"-".repeat(toolWidth)}  ${"-".repeat(baseTierWidth)}  ${"-".repeat(tierWidth)}  ${"-".repeat(kindWidth)}  -----`,
  ];

  for (const row of summary.rows) {
    lines.push(
      `${row.rule.padEnd(ruleWidth)}  ${row.tool.padEnd(toolWidth)}  ${row.baseTier.padEnd(baseTierWidth)}  ${row.wouldBeTier.padEnd(tierWidth)}  ${row.escalationKind.padEnd(kindWidth)}  ${row.count}`,
    );
  }

  lines.push(
    "",
    `By kind: ${summary.byEscalationKind.map((b) => `${b.key}=${b.count}`).join(", ")}`,
    `By rule: ${summary.byRule.map((b) => `${b.key}=${b.count}`).join(", ")}`,
    `By tool: ${summary.byTool.map((b) => `${b.key}=${b.count}`).join(", ")}`,
    `By would-be tier: ${summary.byWouldBeTier.map((b) => `${b.key}=${b.count}`).join(", ")}`,
  );

  return lines.join("\n");
}
