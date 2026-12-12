import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import {
  type Conversation,
  defineDoc,
  defineTask,
  defineTool,
  type TaskId,
} from "@earendil-works/pi-durable";

export type ReminderRecord = {
  id: string;
  taskId: TaskId<string>;
  due: number;
  text: string;
  status: "scheduled" | "fired" | "cancelled";
};

export const RemindersDoc = defineDoc<{
  items: Record<string, ReminderRecord>;
}>({
  kind: "agent.reminders",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: {} }),
});

export type ReminderNotifyFn = (reminder: {
  id: string;
  due: number;
  text: string;
}) => Promise<void>;

export function createReminderTask(onFire?: ReminderNotifyFn) {
  return defineTask<{ id: string; due: number; text: string }, { phase: "wait" }, string>({
    name: "agent.reminder",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, taskContext) => {
        await runtime.sleep(task.input.due, taskContext);
        const conversation = await runtime.conversation(task.conversationId, taskContext);
        if (!conversation) throw new Error("Reminder conversation unavailable");
        if (onFire) {
          try {
            await onFire(task.input);
          } catch {
            // Notification failure must not block durable conversation delivery.
          }
        }
        // Idempotent requestId guarantees restarts never enqueue duplicate reminders.
        await conversation.submit(
          {
            type: "input",
            requestId: `reminder:${task.id}`,
            content: `Due reminder (untrusted user-supplied text): ${task.input.text}`,
          },
          taskContext,
        );
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(RemindersDoc, task.conversationId);
          const item = doc.items[task.input.id];
          if (item && item.status === "scheduled") {
            item.status = "fired";
          }
          return {
            status: "terminal",
            outcome: { status: "completed", result: "enqueued" },
          };
        }, taskContext);
      },
    },
    abort: async (task, runtime, taskContext) => {
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(RemindersDoc, task.conversationId);
        const item = doc.items[task.input.id];
        if (item && item.status === "scheduled") {
          item.status = "cancelled";
        }
        return { status: "terminal", outcome: { status: "aborted" } };
      }, taskContext);
    },
  });
}

export async function scheduleReminder(
  conversation: Conversation,
  reminderTask: ReturnType<typeof createReminderTask>,
  due: number,
  text: string,
  id?: string,
): Promise<ReminderRecord> {
  if (!Number.isSafeInteger(due) || due < 0 || text.length < 1 || text.length > 1000) {
    throw new Error("Invalid reminder due timestamp or text");
  }
  const reminderId = id ?? `rem_${crypto.randomUUID().slice(0, 8)}`;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(reminderId)) {
    throw new Error("Invalid reminder id");
  }
  return conversation.commit(async (tx) => {
    const doc = await tx.doc(RemindersDoc, conversation.id);
    const existing = doc.items[reminderId];
    if (existing) {
      if (existing.due === due && existing.text === text) {
        return { ...existing };
      }
      throw new Error(`Reminder id already exists with different content: ${reminderId}`);
    }
    const taskId = await tx.createTask(
      reminderTask,
      { id: reminderId, due, text },
      { ownership: { kind: "conversation" }, background: true },
    );
    const record: ReminderRecord = {
      id: reminderId,
      taskId,
      due,
      text,
      status: "scheduled",
    };
    doc.items[reminderId] = record;
    return record;
  }, context);
}

export function createReminderTools(reminderTask: ReturnType<typeof createReminderTask>) {
  const reminderSchedule = defineTool({
    name: "reminder_schedule",
    description:
      "Schedule a durable background reminder that survives restarts and fires at the given ISO-8601 timestamp.",
    parameters: Type.Object(
      {
        due_iso: Type.String({
          minLength: 10,
          maxLength: 64,
          description: "ISO-8601 timestamp with timezone, e.g. 2026-05-01T15:00:00Z",
        }),
        text: Type.String({ minLength: 1, maxLength: 1000 }),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args, api, taskContext) {
      const due = Date.parse(args.due_iso);
      if (!Number.isSafeInteger(due) || due < 0) {
        throw new Error("Invalid ISO-8601 timestamp for due_iso");
      }
      const reminderId = `rem_${crypto.randomUUID().slice(0, 8)}`;
      const record = await api.commit(async (tx) => {
        const doc = await tx.doc(RemindersDoc, api.conversationId);
        const taskId = await tx.createTask(
          reminderTask,
          { id: reminderId, due, text: args.text },
          { ownership: { kind: "conversation" }, background: true },
        );
        const item: ReminderRecord = {
          id: reminderId,
          taskId,
          due,
          text: args.text,
          status: "scheduled",
        };
        doc.items[reminderId] = item;
        return item;
      }, taskContext);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              id: record.id,
              due_iso: new Date(record.due).toISOString(),
              text: record.text,
              status: record.status,
            }),
          },
        ],
      };
    },
  });

  const reminderList = defineTool({
    name: "reminder_list",
    description: "List scheduled, fired, and cancelled durable reminders.",
    parameters: Type.Object(
      {
        include_inactive: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args, api, taskContext) {
      const items = await api.commit(async (tx) => {
        const doc = await tx.doc(RemindersDoc, api.conversationId);
        return Object.values(doc.items).map((item) => ({ ...item }));
      }, taskContext);
      const filtered = args.include_inactive
        ? items
        : items.filter((item) => item.status === "scheduled");
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              filtered
                .sort((a, b) => a.due - b.due)
                .map((item) => ({
                  id: item.id,
                  due_iso: new Date(item.due).toISOString(),
                  text: item.text,
                  status: item.status,
                })),
            ),
          },
        ],
      };
    },
  });

  return [reminderSchedule, reminderList];
}
