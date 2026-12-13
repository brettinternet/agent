import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type Conversation, defineDoc, defineTask, type TaskId } from "@earendil-works/pi-durable";
import type { TellEscalationConfig } from "../config.ts";
import { type TellNotifier, validatePushoverTag } from "./tell.ts";

export type EscalationPriority = "high" | "emergency";
export type EscalationStatus = "open" | "escalated" | "acknowledged" | "cancelled";

export type EscalationRecord = {
  id: string;
  taskId: TaskId<string>;
  priority: EscalationPriority;
  pushoverTag: string;
  title: string;
  body: string;
  source: string;
  createdAt: number;
  dueAt: number;
  status: EscalationStatus;
  escalatedAt: number | null;
  acknowledgedAt: number | null;
  acknowledgedBy: string | null;
};

export const EscalationsDoc = defineDoc<{
  items: Record<string, EscalationRecord>;
}>({
  kind: "agent.escalations",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: {} }),
});

export interface EscalationTaskInput {
  id: string;
  priority: EscalationPriority;
  pushoverTag: string;
  title: string;
  body: string;
  source: string;
  dueAt: number;
}

export interface ScheduleEscalationInput {
  priority: EscalationPriority;
  title: string;
  body: string;
  source: string;
  delayMs?: number;
  id?: string;
  pushoverTag?: string;
}

export interface AcknowledgeEscalationsResult {
  acknowledged: EscalationRecord[];
  cancelledTags: string[];
}

export function createEscalationTask(options: { tell: TellNotifier; now?: () => number }) {
  const nowFn = options.now ?? Date.now;

  return defineTask<EscalationTaskInput, { phase: "wait" }, string>({
    name: "agent.escalation",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, taskContext) => {
        await runtime.sleep(task.input.dueAt, taskContext);

        const currentDoc = await runtime.snapshot(EscalationsDoc, task.conversationId, taskContext);
        if (currentDoc?.items[task.input.id]?.status !== "open") {
          await runtime.commit(
            async () => ({
              status: "terminal",
              outcome: { status: "aborted" },
            }),
            taskContext,
          );
          return;
        }

        const isEmergency = task.input.priority === "emergency";
        try {
          await options.tell.notify({
            title: task.input.title,
            body: task.input.body,
            level: isEmergency ? "critical" : "high",
            type: isEmergency ? "failure" : "warning",
            pushover_tag: task.input.pushoverTag,
          });
        } catch {
          // Escalation delivery error must not block durable task completion.
        }

        let cancelTagAfterCommit = false;
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(EscalationsDoc, task.conversationId);
          const item = doc.items[task.input.id];
          if (item && item.status === "open") {
            item.status = "escalated";
            item.escalatedAt = nowFn();
          } else if (item && item.status === "acknowledged" && isEmergency) {
            cancelTagAfterCommit = true;
          }
          return {
            status: "terminal",
            outcome: { status: "completed", result: "escalated" },
          };
        }, taskContext);

        if (cancelTagAfterCommit) {
          await options.tell.cancelPushoverTag(task.input.pushoverTag).catch(() => {});
        }
      },
    },
    abort: async (task, runtime, taskContext) => {
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(EscalationsDoc, task.conversationId);
        const item = doc.items[task.input.id];
        if (item && item.status === "open") {
          item.status = "cancelled";
        }
        return { status: "terminal", outcome: { status: "aborted" } };
      }, taskContext);
    },
  });
}

export async function scheduleEscalation(
  conversation: Conversation,
  escalationTask: ReturnType<typeof createEscalationTask>,
  config: TellEscalationConfig,
  input: ScheduleEscalationInput,
  nowFn: () => number = Date.now,
): Promise<EscalationRecord> {
  const shortId = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const id = input.id ?? `esc_${shortId}`;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new Error("Invalid escalation id");
  }
  const pushoverTag = input.pushoverTag ?? `agent-${shortId}`;
  if (!validatePushoverTag(pushoverTag)) {
    throw new Error("Invalid escalation pushover_tag");
  }
  const defaultDelayMs =
    (input.priority === "emergency" ? config.emergency_delay_minutes : config.high_delay_minutes) *
    60_000;
  const delayMs = input.delayMs ?? defaultDelayMs;
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error("Invalid escalation delay");
  }

  const createdAt = nowFn();
  const dueAt = Math.round(createdAt + delayMs);
  const title = input.title.trim().slice(0, 100) || "Watch Alert";
  const body = input.body.trim().slice(0, 1000);
  if (!body) {
    throw new Error("Escalation body must not be empty");
  }

  return conversation.commit(async (tx) => {
    const doc = await tx.doc(EscalationsDoc, conversation.id);
    const existing = doc.items[id];
    if (existing) {
      return { ...existing };
    }
    const taskId = await tx.createTask(
      escalationTask,
      {
        id,
        priority: input.priority,
        pushoverTag,
        title,
        body,
        source: input.source,
        dueAt,
      },
      { ownership: { kind: "conversation" }, background: true },
    );
    const record: EscalationRecord = {
      id,
      taskId,
      priority: input.priority,
      pushoverTag,
      title,
      body,
      source: input.source,
      createdAt,
      dueAt,
      status: "open",
      escalatedAt: null,
      acknowledgedAt: null,
      acknowledgedBy: null,
    };
    doc.items[id] = record;
    return { ...record };
  }, context);
}

export async function listEscalations(
  conversation: Conversation,
  includeInactive = false,
): Promise<EscalationRecord[]> {
  const items = await conversation.commit(async (tx) => {
    const doc = await tx.doc(EscalationsDoc, conversation.id);
    return Object.values(doc.items).map((item) => ({ ...item }));
  }, context);

  const filtered = includeInactive
    ? items
    : items.filter((item) => item.status === "open" || item.status === "escalated");
  return filtered.sort((a, b) => a.dueAt - b.dueAt);
}

export async function acknowledgeEscalations(
  conversation: Conversation,
  target: string,
  reason: string,
  options: {
    tell: TellNotifier;
    abortTask: (taskId: TaskId, ctx: Context) => Promise<"marked" | "terminal">;
    now?: () => number;
  },
): Promise<AcknowledgeEscalationsResult> {
  const nowFn = options.now ?? Date.now;
  const trimmed = target.trim() || "all";
  const matchAll = trimmed.toLowerCase() === "all";

  const outcome = await conversation.commit(async (tx) => {
    const doc = await tx.doc(EscalationsDoc, conversation.id);
    const acknowledged: EscalationRecord[] = [];
    const taskIdsToAbort: TaskId<string>[] = [];
    const tagsToCancel: string[] = [];

    for (const item of Object.values(doc.items)) {
      if (item.status !== "open" && item.status !== "escalated") continue;
      if (!matchAll && item.id !== trimmed && item.pushoverTag !== trimmed) continue;

      const wasOpen = item.status === "open";
      const wasEscalatedEmergency = item.status === "escalated" && item.priority === "emergency";

      item.status = "acknowledged";
      item.acknowledgedAt = nowFn();
      item.acknowledgedBy = reason;

      acknowledged.push({ ...item });
      if (wasOpen) taskIdsToAbort.push(item.taskId);
      if (wasEscalatedEmergency) tagsToCancel.push(item.pushoverTag);
    }

    return { acknowledged, taskIdsToAbort, tagsToCancel };
  }, context);

  for (const taskId of outcome.taskIdsToAbort) {
    await options.abortTask(taskId, context).catch(() => {});
  }

  const cancelledTags: string[] = [];
  for (const tag of outcome.tagsToCancel) {
    const res = await options.tell.cancelPushoverTag(tag).catch(() => ({ cancelled: false }));
    if (res.cancelled) {
      cancelledTags.push(tag);
    }
  }

  return {
    acknowledged: outcome.acknowledged,
    cancelledTags,
  };
}
