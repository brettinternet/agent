import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { type ArtifactDraftChannel, ArtifactDraftChannelSchema } from "@unharness/protocol";
import type { ApprovalProvenance, ApprovalRecord } from "../policy/gate.ts";
import type {
  QuestionItem,
  QuestionItemAnswer,
  QuestionOption,
  QuestionRecord,
} from "../questions/store.ts";
import type { RunUsagePayload } from "../telemetry/usp-traces.ts";

export type { ArtifactDraftChannel, RunUsagePayload };

export const DEFAULT_SESSION_ID = "main";

export type ArtifactKind =
  | "markdown"
  | "html"
  | "svg"
  | "diff"
  | "image"
  | "json"
  | "text"
  | "draft"
  | "card"
  | "handoff";

export const ARTIFACT_DRAFT_CHANNELS = ArtifactDraftChannelSchema.options;

export type ArtifactDraft = {
  readonly channel: ArtifactDraftChannel;
  readonly to?: string;
  readonly subject?: string;
};

export type MessagePart =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "artifact"; artifactId: string };

export type RunTrigger = "user" | "schedule" | "event";
export type MessageOrigin = "user" | "schedule" | "proactive";

export type RunWaitKind = "rate_limit" | "quota_reset" | "retry_backoff";

export interface RunWaitState {
  readonly kind: RunWaitKind;
  readonly provider?: string;
  readonly pool?: string;
  readonly reason: string;
  readonly resetAt?: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly retryNow?: boolean;
}

export type DurableEventPayload =
  | {
      type: "run.started";
      runId: string;
      trigger: RunTrigger;
      model?: string;
      requestIds?: string[];
    }
  | {
      type: "run.finished";
      runId: string;
      status: "completed" | "stopped" | "failed" | "budget_exceeded";
      usage?: RunUsagePayload;
      error?: string;
    }
  | {
      type: "message.created";
      messageId: string;
      role: "user" | "assistant" | "system";
      origin: MessageOrigin;
      channel?: string;
      runId?: string;
      entryId?: number;
      requestId?: string;
      idempotencyKey?: string;
      disposition?: "started" | "steered" | "queued" | "handled";
      replyTo?: string;
      optionIds?: string[];
      /** A grouped question's answers. */
      answers?: QuestionItemAnswer[];
      source?: string;
      pushUrgency?: "low" | "normal" | "high";
      notificationTag?: string;
      parts: MessagePart[];
    }
  | {
      type: "message.updated";
      messageId: string;
      status: "started" | "canceled";
    }
  | {
      type: "message.feedback";
      messageId: string;
      rating: "up" | "down" | null;
      note?: string;
      updatedBy?: string;
    }
  | {
      type: "message.resolution";
      messageId: string;
      state: "done" | "snoozed" | null;
      snoozeUntil?: string;
      updatedBy?: string;
    }
  | {
      type: "message.deleted";
      messageId: string;
    }
  | {
      type: "tool.started";
      toolCallId: string;
      name: string;
      label: string;
      argsPreview: string;
      runId?: string;
      approvalId?: string;
      subagentId?: string;
    }
  | {
      type: "tool.completed";
      toolCallId: string;
      name: string;
      status: "ok" | "error" | "denied" | "canceled";
      summary: string;
      runId?: string;
      approvalId?: string;
      subagentId?: string;
      artifactId?: string;
    }
  | {
      type: "subagent.started";
      subagentId: string;
      label: string;
      goal: string;
      tier: "fast" | "deep";
      model?: string;
      runId?: string;
    }
  | {
      type: "subagent.completed";
      subagentId: string;
      label: string;
      status: "ok" | "error" | "canceled";
      summary: string;
      runId?: string;
      artifactId?: string;
    }
  | {
      type: "artifact.created";
      artifactId: string;
      messageId?: string;
      toolCallId?: string;
      runId?: string;
      kind: ArtifactKind;
      title: string;
      mimeType: string;
      byteSize: number;
      etag: string;
      inlinePreview?: string;
      draft?: ArtifactDraft;
    }
  | {
      type: "approval.requested";
      sessionId: string;
      approvalId: string;
      toolName: string;
      argsJson: string;
      actionHash: string;
      title: string;
      risk: "normal" | "high";
      hostBadge?: string | null;
      warnings?: string[];
      provenance?: ApprovalProvenance;
      expiresAt: number;
      runId?: string;
    }
  | {
      type: "approval.resolved";
      sessionId: string;
      approvalId: string;
      decision: "approved" | "denied" | "expired" | "withdrawn";
      resolvedAt: number;
    }
  | {
      type: "question.requested";
      sessionId: string;
      questionId: string;
      prompt: string;
      options: QuestionOption[];
      multiSelect?: boolean;
      allowText: boolean;
      /** Members of a grouped question. */
      items?: QuestionItem[];
      expiresAt?: number;
      runId?: string;
    }
  | {
      type: "question.resolved";
      sessionId: string;
      questionId: string;
      status: "answered" | "expired" | "withdrawn";
      answerMessageId?: string;
      resolvedBy?: string;
    }
  | {
      type: "marker.created";
      markerId: string;
      kind: "context_reset" | "context_compacted";
      label?: string;
    }
  | {
      type: "supervision.mode_changed";
      from: "desk" | "away" | "autopilot";
      to: "desk" | "away" | "autopilot";
      source: "presence" | "override";
      expires_at: number | null;
    };

export type LiveEventPayload =
  | {
      type: "text.delta";
      runId: string;
      messageId: string;
      delta: string;
    }
  | {
      type: "thinking.delta";
      runId: string;
      messageId: string;
      delta: string;
    }
  | {
      type: "tool.progress";
      toolCallId: string;
      name: string;
      text: string;
      runId?: string;
    }
  | {
      type: "run.wait.updated";
      runId: string;
      wait: RunWaitState | null;
    }
  | {
      type: "session.options.updated";
      model?: ModelRef;
      thinkingLevel: ModelThinkingLevel;
      changedBy?: "user" | "backend";
      reason?: string;
    };

export type DurableSessionEvent<T extends DurableEventPayload = DurableEventPayload> =
  T extends DurableEventPayload
    ? {
        readonly kind: "durable";
        readonly sessionId: string;
        readonly epoch: string;
        readonly seq: number;
        readonly ts: number;
        readonly type: T["type"];
        readonly data: T;
      }
    : never;

export type LiveSessionEvent<T extends LiveEventPayload = LiveEventPayload> =
  T extends LiveEventPayload
    ? {
        readonly kind: "live";
        readonly sessionId: string;
        readonly ts: number;
        readonly type: T["type"];
        readonly data: T;
      }
    : never;

export type SessionEvent = DurableSessionEvent | LiveSessionEvent;

export type SessionEventListener = (event: SessionEvent) => void;

export interface SessionEventMeta {
  readonly sessionId: string;
  readonly epoch: string;
  readonly lastSeq: number;
  readonly prunedThroughSeq: number;
  readonly updatedAt: number;
}

export interface ReplayCursor {
  readonly epoch: string;
  readonly lastSeq: number;
}

export interface ActiveRunSummary {
  readonly runId: string;
  readonly trigger: RunTrigger;
  readonly model?: string;
  readonly startedAt: number;
  readonly wait?: RunWaitState;
}

export interface ActiveSubagentSummary {
  readonly subagentId: string;
  readonly label: string;
  readonly tier: "fast" | "deep";
  readonly model?: string;
  readonly startedAt: number;
}

export interface SessionSnapshotState {
  readonly pendingApprovals?: readonly ApprovalRecord[];
  readonly openQuestions?: readonly QuestionRecord[];
  readonly activeRuns?: readonly ActiveRunSummary[];
  readonly activeSubagents?: readonly ActiveSubagentSummary[];
}

export interface SessionSnapshot {
  readonly sessionId: string;
  readonly epoch: string;
  readonly lastSeq: number;
  readonly minRetainedSeq: number | null;
  readonly events: readonly DurableSessionEvent[];
  readonly pendingApprovals: readonly ApprovalRecord[];
  readonly openQuestions: readonly QuestionRecord[];
  readonly activeRuns: readonly ActiveRunSummary[];
  readonly activeSubagents: readonly ActiveSubagentSummary[];
}

export type SnapshotFallbackReason = "cold_start" | "epoch_mismatch" | "cursor_ahead" | "truncated";

export type ReplayResult =
  | {
      readonly kind: "replay";
      readonly sessionId: string;
      readonly epoch: string;
      readonly lastSeq: number;
      readonly events: readonly DurableSessionEvent[];
      readonly hasMore: boolean;
    }
  | {
      readonly kind: "snapshot";
      readonly reason: SnapshotFallbackReason;
      readonly snapshot: SessionSnapshot;
    };

export interface HistoryPage {
  readonly sessionId: string;
  readonly epoch: string;
  readonly events: readonly DurableSessionEvent[];
  readonly hasMore: boolean;
}
