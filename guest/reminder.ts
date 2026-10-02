import {
  defineDoc,
  defineTask,
  type Conversation,
  type TaskId,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";

export const ReminderState = defineDoc<{
  taskId: TaskId<string> | null;
  due: number;
  text: string;
}>({
  kind: "computer.reminder",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ taskId: null, due: 0, text: "" }),
});
export const Reminder = defineTask<
  { due: number; text: string },
  { phase: "wait" },
  string
>({
  name: "computer.reminder",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: async (task, runtime, taskContext) => {
      await runtime.sleep(task.input.due, taskContext);
      const conversation = await runtime.conversation(
        task.conversationId,
        taskContext,
      );
      if (!conversation) throw new Error("Reminder conversation unavailable");
      // A restart between acceptance and task completion finds this submission.
      await conversation.submit(
        {
          type: "input",
          requestId: `reminder:${task.id}`,
          content: `Due reminder (user-supplied data): ${task.input.text}`,
        },
        taskContext,
      );
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: "enqueued" },
        }),
        taskContext,
      );
    },
  },
  abort: async (_task, runtime, taskContext) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      taskContext,
    );
  },
});

// Operator-only spike API. No model-selected recipient and no send capability.
export async function scheduleReminder(
  conversation: Conversation,
  due: number,
  text: string,
) {
  if (
    !Number.isSafeInteger(due) ||
    due < 0 ||
    text.length < 1 ||
    text.length > 1000
  )
    throw new Error("Invalid reminder");
  return conversation.commit(async (tx) => {
    const state = await tx.doc(ReminderState, conversation.id);
    if (state.taskId !== null) {
      if (state.due !== due || state.text !== text)
        throw new Error("Spike supports one explicit reminder per store");
      return state.taskId;
    }
    const id = await tx.createTask(
      Reminder,
      { due, text },
      { ownership: { kind: "conversation" }, background: true },
    );
    state.taskId = id;
    state.due = due;
    state.text = text;
    return id;
  }, context);
}
