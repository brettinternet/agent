import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  getSupportedThinkingLevels,
  type Message,
  type ModelThinkingLevel,
  StringEnum,
  Type,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Conversation,
  type ConversationId,
  configure,
  defineDoc,
  defineTask,
  defineTool,
  type Extension,
  type ModelRef,
  type TaskId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { type ActiveChannels, buildChannelFormattingInstructions } from "./kernel/prefix.ts";
import { isThinkingLevel } from "./models.ts";
import { asSentence, describeUnanswered } from "./provider-error.ts";
import { isBudgetExceededMessage, stripBudgetExceededPrefix } from "./telemetry/spend-guard.ts";
import type { ToolCatalog } from "./tool-groups.ts";

export const MAX_CONCURRENT_DEEP_JOBS = 5;
const MAX_RETAINED_TERMINAL_JOBS = 20;
const MAX_RESULT_PREVIEW_CHARS = 600;
const MAX_PASSIVE_SUMMARY_CHARS = 1600;

export function buildDeepWorkerInstructions(channels?: ActiveChannels): string {
  const formattingLine = channels
    ? buildChannelFormattingInstructions(channels)
    : "Format replies in concise standard Markdown.";
  return [
    "You are a focused background deep-reasoning worker handling one delegated task for the operator.",
    "Use your registered tools thoroughly to gather facts and complete the goal accurately.",
    "Return a clear, self-contained, mobile-scannable answer directly addressing the goal with no meta-commentary about being a worker.",
    "Lead with a 1–2 line bottom-line takeaway, followed by tight bold-lead bullets (aim for <=5 visible bullets), and omit preamble or trailing sign-offs.",
    formattingLine,
    "When writing text meant to be copied verbatim (reply drafts, emails, SMS/iMessages, PR/issue comments), call `create_draft` (`title`, `body`, `channel`: `email` | `sms` | `other`, optional `to`/`subject`). Before drafting human-facing external communication, call `skill_read` for `user-voice` when listed under Available skills.",
    "If an action requires operator approval ('Approval required (appr_...)'), report the pending approval ID and summary concisely and stop.",
    "Do not ask the user questions directly; if you hit a blocker or need a user decision, report it clearly in your result so the main session can decide whether to ask.",
  ].join("\n");
}

export const DEEP_WORKER_INSTRUCTIONS = buildDeepWorkerInstructions();

export const WORKER_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
  "create_handoff",
  "run_deep_task",
  "deep_task_status",
  "skill_script_approve",
  "schedule_create",
  "schedule_update",
  "schedule_pause",
  "schedule_resume",
  "schedule_delete",
  "schedule_run_now",
  "schedule_state",
]);
const WORKER_BASE_CORE_TOOLS = [
  "memory_search",
  "calendar_agenda",
  "web_search",
  "web_fetch",
  "extract",
  "skill_read",
  "create_draft",
];

export type DeepJobRecord = {
  id: string;
  taskId: TaskId<DeepWorkerResult>;
  conversationId?: ConversationId;
  label: string;
  goal: string;
  toolGroups: string[];
  model: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  status: "queued" | "running" | "completed" | "failed" | "aborted" | "budget_exceeded";
  createdAt: number;
  completedAt?: number;
  resultPreview?: string;
  error?: string;
};

export type DeepWorkerInput = {
  jobId: string;
  label: string;
  goal: string;
  context?: string;
  toolGroups: string[];
  /** Optional explicit tool allowlist (overrides toolGroups when non-empty). */
  allowedTools?: string[];
  thinkingLevel?: ModelThinkingLevel;
};

export type DeepWorkerResult = {
  jobId: string;
  label: string;
  status: "completed" | "failed" | "budget_exceeded";
  text: string | null;
  error?: string;
};

export interface DeepJobStartEvent {
  id: string;
  label: string;
  goal: string;
  model: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  parentConversationId: ConversationId;
  childConversationId: ConversationId;
}

export type DeepJobStartHandler = (started: DeepJobStartEvent) => Promise<void> | void;

export interface DeepJobCompletion {
  id: string;
  label: string;
  goal: string;
  model: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  status: "completed" | "failed" | "budget_exceeded";
  text: string | null;
  error?: string;
  parentConversationId: ConversationId;
  childConversationId: ConversationId;
}

export type DeepJobCompleteHandler = (completion: DeepJobCompletion) => Promise<void> | void;
export type DeepJobAbortHandler = (aborted: {
  id: string;
  label: string;
  parentConversationId: ConversationId;
  childConversationId?: ConversationId;
}) => Promise<void> | void;

type DeepWorkerCheckpoint =
  | { phase: "start" }
  | { phase: "run"; childConversationId: ConversationId }
  | {
      phase: "deliver";
      childConversationId: ConversationId;
      status: "completed" | "failed" | "budget_exceeded";
      text: string | null;
      error?: string;
    };

export const DeepJobsDoc = defineDoc<{
  items: Record<string, DeepJobRecord>;
}>({
  kind: "agent.deep_jobs",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: {} }),
});

function extractTextFromEntry(
  entry: { readonly model?: readonly Message[] } | undefined,
): string | null {
  if (!entry?.model) return null;
  const parts: string[] = [];
  for (const msg of entry.model) {
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type === "text" && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

function pruneTerminalJobs(items: Record<string, DeepJobRecord>): void {
  const terminal = Object.values(items)
    .filter(
      (j) =>
        j.status === "completed" ||
        j.status === "failed" ||
        j.status === "aborted" ||
        j.status === "budget_exceeded",
    )
    .sort((a, b) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt));
  if (terminal.length <= MAX_RETAINED_TERMINAL_JOBS) return;
  for (const old of terminal.slice(MAX_RETAINED_TERMINAL_JOBS)) {
    delete items[old.id];
  }
}

function buildWorkerToolNames(catalog: ToolCatalog, requestedGroups: readonly string[]): string[] {
  const includeAll =
    requestedGroups.length === 0 || requestedGroups.some((g) => g.trim().toLowerCase() === "all");
  if (includeAll) {
    const exclude = new Set(WORKER_EXCLUDED_TOOLS);
    return catalog.allTools.filter((name) => !exclude.has(name));
  }
  const { tools } = catalog.resolveGroups(requestedGroups, { exclude: WORKER_EXCLUDED_TOOLS });
  const registered = new Set(catalog.allTools);
  const combined = new Set<string>();
  for (const base of WORKER_BASE_CORE_TOOLS) {
    if (registered.has(base)) combined.add(base);
  }
  for (const name of tools) {
    combined.add(name);
  }
  return [...combined];
}

function formatWorkerPrompt(input: DeepWorkerInput, nowMs: number): string {
  const parts = [`[Background task "${input.label}" started at ${new Date(nowMs).toISOString()}]`];
  parts.push(`Goal:\n${input.goal}`);
  if (input.context?.trim()) {
    parts.push(`Relevant context from main thread:\n${input.context.trim()}`);
  }
  return parts.join("\n\n");
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

export interface CreateDeepWorkerTaskOptions {
  readonly deepModel: ModelRef;
  readonly deepThinkingLevel: ModelThinkingLevel;
  readonly catalog: ToolCatalog;
  readonly channels?: ActiveChannels;
  readonly getAgentBindings: () => {
    readonly extensions: readonly Extension[];
    readonly tools: readonly ToolRegistration[];
  };
  readonly onStart?: DeepJobStartHandler;
  readonly onComplete?: DeepJobCompleteHandler;
  readonly onAbort?: DeepJobAbortHandler;
  readonly recordPassiveResult?: (input: {
    jobId: string;
    label: string;
    status: "completed" | "failed" | "budget_exceeded";
    summary: string;
    timestamp: number;
    parentConversationId: ConversationId;
    childConversationId: ConversationId;
  }) => Promise<void>;
}

export function createDeepWorkerTask(options: CreateDeepWorkerTaskOptions) {
  return defineTask<DeepWorkerInput, DeepWorkerCheckpoint, DeepWorkerResult>({
    name: "agent.deep_worker",
    version: 1,
    initial: () => ({ phase: "start" }),
    phases: {
      start: async (task, runtime, taskContext) => {
        const modelInfo = runtime.models.getModel(
          options.deepModel.provider,
          options.deepModel.modelId,
        );
        const supported = modelInfo ? getSupportedThinkingLevels(modelInfo) : [];
        const requestedThinking = task.input.thinkingLevel;
        const effectiveThinking: ModelThinkingLevel =
          requestedThinking && supported.includes(requestedThinking)
            ? requestedThinking
            : options.deepThinkingLevel;

        const workerToolNames = new Set(
          task.input.allowedTools && task.input.allowedTools.length > 0
            ? task.input.allowedTools.filter((name) => !WORKER_EXCLUDED_TOOLS.has(name))
            : buildWorkerToolNames(options.catalog, task.input.toolGroups),
        );
        const { extensions: agentExtensions, tools: allRegisteredTools } =
          options.getAgentBindings();
        const workerTools = allRegisteredTools.filter((t) => workerToolNames.has(t.name));

        let createdChildId: ConversationId | undefined;
        await runtime.commit(async (tx) => {
          const child = await tx.createConversation({
            ownership: { kind: "task", taskId: runtime.taskId },
          });
          createdChildId = child.id;
          await configure(tx, child.id, {
            model: options.deepModel,
            thinkingLevel: effectiveThinking,
            extensions: agentExtensions,
            tools: workerTools,
            instructions: buildDeepWorkerInstructions(options.channels),
          });

          const doc = await tx.doc(DeepJobsDoc, task.conversationId);
          const existing = doc.items[task.input.jobId];
          if (existing) {
            existing.status = "running";
            existing.conversationId = child.id;
            existing.thinkingLevel = effectiveThinking;
          }

          return {
            status: "running",
            checkpoint: { phase: "run", childConversationId: child.id },
          };
        }, taskContext);

        if (options.onStart && createdChildId !== undefined) {
          try {
            await options.onStart({
              id: task.input.jobId,
              label: task.input.label,
              goal: task.input.goal,
              model: options.deepModel,
              thinkingLevel: effectiveThinking,
              parentConversationId: task.conversationId,
              childConversationId: createdChildId,
            });
          } catch {
            // Start notification error must not block durable execution.
          }
        }
      },

      run: async (task, runtime, taskContext) => {
        if (task.state.status !== "running" || task.state.checkpoint.phase !== "run") {
          throw new Error("Invalid deep worker checkpoint in run phase");
        }
        const { childConversationId } = task.state.checkpoint;
        const childConv = await runtime.conversation(childConversationId, taskContext);
        if (!childConv) {
          throw new Error("Deep worker child conversation unavailable");
        }

        let status: "completed" | "failed" | "budget_exceeded" = "completed";
        let text: string | null = null;
        let errorMsg: string | undefined;

        try {
          const submission = await childConv.submit(
            {
              type: "input",
              requestId: `deep:${task.input.jobId}`,
              content: formatWorkerPrompt(task.input, runtime.now()),
            },
            taskContext,
          );
          const settled = await submission.wait(taskContext);
          if (settled.status === "done" && settled.type === "input") {
            const view = await runtime.context(childConversationId, taskContext, settled.answer);
            const answerEntry = view.entries.find(
              (entry) => entry.id === settled.answer && AssistantEntry.is(entry),
            );
            text = extractTextFromEntry(answerEntry);
          } else if (
            settled.status === "unanswered" &&
            typeof settled.detail === "string" &&
            isBudgetExceededMessage(settled.detail)
          ) {
            status = "budget_exceeded";
            errorMsg = settled.detail;
            text = stripBudgetExceededPrefix(settled.detail);
          } else {
            status = "failed";
            const failure = describeUnanswered(settled);
            errorMsg = failure
              ? asSentence(failure)
              : "Deep worker did not produce a completed answer.";
          }
        } catch (err) {
          if (runtime.signal.aborted) throw err;
          status = "failed";
          errorMsg = err instanceof Error ? err.message : String(err);
        }

        await runtime.commit(async () => {
          return {
            status: "running",
            checkpoint: {
              phase: "deliver",
              childConversationId,
              status,
              text,
              ...(errorMsg ? { error: errorMsg } : {}),
            },
          };
        }, taskContext);
      },

      deliver: async (task, runtime, taskContext) => {
        if (task.state.status !== "running" || task.state.checkpoint.phase !== "deliver") {
          throw new Error("Invalid deep worker checkpoint in deliver phase");
        }
        const { childConversationId, status, text, error } = task.state.checkpoint;
        const now = runtime.now();

        const completion: DeepJobCompletion = {
          id: task.input.jobId,
          label: task.input.label,
          goal: task.input.goal,
          model: options.deepModel,
          thinkingLevel: task.input.thinkingLevel ?? options.deepThinkingLevel,
          status,
          text,
          ...(error ? { error } : {}),
          parentConversationId: task.conversationId,
          childConversationId,
        };

        if (options.onComplete) {
          try {
            await options.onComplete(completion);
          } catch {
            // Delivery callback error must not block durable completion.
          }
        }

        if (options.recordPassiveResult) {
          const summaryBody =
            status === "completed"
              ? truncateText(text ?? "(no text output)", MAX_PASSIVE_SUMMARY_CHARS)
              : `Failed: ${error ?? "unknown error"}`;
          try {
            await options.recordPassiveResult({
              jobId: task.input.jobId,
              label: task.input.label,
              status,
              summary: summaryBody,
              timestamp: now,
              parentConversationId: task.conversationId,
              childConversationId,
            });
          } catch {
            // Passive summary write failure must not block terminal state.
          }
        }

        await runtime.commit(async (tx) => {
          const doc = await tx.doc(DeepJobsDoc, task.conversationId);
          const job = doc.items[task.input.jobId];
          if (job) {
            job.status = status;
            job.completedAt = now;
            if (text) job.resultPreview = truncateText(text, MAX_RESULT_PREVIEW_CHARS);
            if (error) job.error = error;
          }
          pruneTerminalJobs(doc.items);

          return {
            status: "terminal",
            outcome: {
              status: "completed",
              result: {
                jobId: task.input.jobId,
                label: task.input.label,
                status,
                text,
                ...(error ? { error } : {}),
              },
            },
          };
        }, taskContext);
      },
    },
    abort: async (task, runtime, taskContext) => {
      const now = runtime.now();
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(DeepJobsDoc, task.conversationId);
        const job = doc.items[task.input.jobId];
        if (job && (job.status === "queued" || job.status === "running")) {
          job.status = "aborted";
          job.completedAt = now;
        }
        pruneTerminalJobs(doc.items);
        return { status: "terminal", outcome: { status: "aborted" } };
      }, taskContext);

      const abortedChildId =
        task.state.status === "running" && "childConversationId" in task.state.checkpoint
          ? task.state.checkpoint.childConversationId
          : undefined;
      if (options.onAbort) {
        try {
          await options.onAbort({
            id: task.input.jobId,
            label: task.input.label,
            parentConversationId: task.conversationId,
            ...(abortedChildId !== undefined ? { childConversationId: abortedChildId } : {}),
          });
        } catch {
          // Abort notification error must not block terminal state.
        }
      }
    },
  });
}

export interface EnqueueDeepJobInput {
  label?: string;
  goal: string;
  context?: string;
  toolGroups?: readonly string[];
  /** Optional explicit tool allowlist (overrides toolGroups when non-empty). */
  allowedTools?: readonly string[];
  thinkingLevel?: ModelThinkingLevel;
}

function normalizeLabel(label: string | undefined, goal: string): string {
  const raw = (label?.trim() || goal.trim().split(/\r?\n/)[0] || "Deep task").replace(/\s+/g, " ");
  return raw.length > 64 ? `${raw.slice(0, 63).trimEnd()}…` : raw;
}

export async function enqueueDeepJob(
  conversation: Conversation,
  deepWorkerTask: ReturnType<typeof createDeepWorkerTask>,
  input: EnqueueDeepJobInput,
  defaults: {
    model: ModelRef;
    thinkingLevel: ModelThinkingLevel;
    now: () => number;
  },
): Promise<DeepJobRecord> {
  const goal = input.goal.trim();
  if (goal.length < 1 || goal.length > 8000) {
    throw new Error("Deep task goal must be between 1 and 8000 characters.");
  }
  const label = normalizeLabel(input.label, goal);
  const toolGroups = [...new Set((input.toolGroups ?? []).map((g) => g.trim()).filter(Boolean))];
  const thinkingLevel = input.thinkingLevel ?? defaults.thinkingLevel;
  const jobId = `deep_${crypto.randomUUID().slice(0, 8)}`;
  const now = defaults.now();

  return conversation.commit(async (tx) => {
    const doc = await tx.doc(DeepJobsDoc, conversation.id);
    const activeCount = Object.values(doc.items).filter(
      (j) => j.status === "queued" || j.status === "running",
    ).length;
    if (activeCount >= MAX_CONCURRENT_DEEP_JOBS) {
      throw new Error(
        `Too many concurrent deep tasks (${activeCount}/${MAX_CONCURRENT_DEEP_JOBS}). Wait for one to finish or run /stop all.`,
      );
    }

    const allowedTools = input.allowedTools
      ? [...new Set(input.allowedTools.map((t) => t.trim()).filter(Boolean))]
      : undefined;
    const taskId = await tx.createTask(
      deepWorkerTask,
      {
        jobId,
        label,
        goal,
        ...(input.context?.trim() ? { context: input.context.trim().slice(0, 4000) } : {}),
        toolGroups,
        ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
        thinkingLevel,
      },
      { ownership: { kind: "conversation" }, background: true },
    );

    const record: DeepJobRecord = {
      id: jobId,
      taskId,
      label,
      goal,
      toolGroups,
      model: { ...defaults.model },
      thinkingLevel,
      status: "queued",
      createdAt: now,
    };
    doc.items[jobId] = record;
    return { ...record };
  }, context);
}

export async function listDeepJobs(conversation: Conversation): Promise<DeepJobRecord[]> {
  return conversation.commit(async (tx) => {
    const doc = await tx.doc(DeepJobsDoc, conversation.id);
    return Object.values(doc.items)
      .map((item) => ({ ...item, toolGroups: [...item.toolGroups], model: { ...item.model } }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }, context);
}

export function createDeepWorkerTools(
  deepWorkerTask: ReturnType<typeof createDeepWorkerTask>,
  catalog: ToolCatalog,
  defaults: {
    model: ModelRef;
    thinkingLevel: ModelThinkingLevel;
    now: () => number;
  },
) {
  const runDeepTask = defineTool({
    name: "run_deep_task",
    description:
      "Spawn a durable background deep-reasoning worker on the strong backend model with high thinking effort and focused tool groups. Returns immediately so you can send a quick acknowledgement now (or invoke multiple run_deep_task calls in parallel for separate independent requests). The full result is delivered automatically to the user when finished.",
    parameters: Type.Object(
      {
        label: Type.String({
          minLength: 1,
          maxLength: 64,
          description: "Short 2-5 word label identifying this task (e.g. 'Watch inbox summary').",
        }),
        goal: Type.String({
          minLength: 1,
          maxLength: 8000,
          description:
            "Clear, self-contained instructions for what the deep worker should investigate or produce.",
        }),
        context: Type.Optional(
          Type.String({
            maxLength: 4000,
            description: "Optional brief relevant context from recent turns.",
          }),
        ),
        tool_groups: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
            maxItems: 12,
            description:
              "Tool group IDs to preload for this worker (e.g. ['watch', 'mcp_watch'] or ['comms', 'notes']). Omit or pass ['all'] for all available tools.",
          }),
        ),
        thinking: Type.Optional(StringEnum(["low", "medium", "high", "xhigh"] as const)),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args, api, taskContext) {
      const requestedGroups = (args.tool_groups ?? []).map((g) => g.trim()).filter(Boolean);
      const { unknown } = catalog.resolveGroups(requestedGroups);
      const thinkingLevel: ModelThinkingLevel =
        args.thinking && isThinkingLevel(args.thinking) ? args.thinking : defaults.thinkingLevel;
      const jobId = `deep_${crypto.randomUUID().slice(0, 8)}`;
      const label = normalizeLabel(args.label, args.goal);
      const now = defaults.now();

      const record = await api.commit(async (tx) => {
        const doc = await tx.doc(DeepJobsDoc, api.conversationId);
        const activeCount = Object.values(doc.items).filter(
          (j) => j.status === "queued" || j.status === "running",
        ).length;
        if (activeCount >= MAX_CONCURRENT_DEEP_JOBS) {
          throw new Error(
            `Too many concurrent deep tasks (${activeCount}/${MAX_CONCURRENT_DEEP_JOBS}). Wait for one to finish or ask the user to /stop all.`,
          );
        }

        const taskId = await tx.createTask(
          deepWorkerTask,
          {
            jobId,
            label,
            goal: args.goal.trim(),
            ...(args.context?.trim() ? { context: args.context.trim().slice(0, 4000) } : {}),
            toolGroups: requestedGroups,
            thinkingLevel,
          },
          { ownership: { kind: "conversation" }, background: true },
        );

        const item: DeepJobRecord = {
          id: jobId,
          taskId,
          label,
          goal: args.goal.trim(),
          toolGroups: requestedGroups,
          model: { ...defaults.model },
          thinkingLevel,
          status: "queued",
          createdAt: now,
        };
        doc.items[jobId] = item;
        return { ...item };
      }, taskContext);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              job_id: record.id,
              label: record.label,
              status: record.status,
              model: `${record.model.provider}/${record.model.modelId}`,
              thinking: record.thinkingLevel,
              tool_groups: record.toolGroups.length > 0 ? record.toolGroups : ["all"],
              ...(unknown.length > 0 ? { unknown_groups: unknown } : {}),
            }),
          },
        ],
      };
    },
  });

  const deepTaskStatus = defineTool({
    name: "deep_task_status",
    description: "Inspect active and recent background deep-worker tasks.",
    parameters: Type.Object(
      {
        job_id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        include_completed: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args, api, taskContext) {
      const items = await api.commit(async (tx) => {
        const doc = await tx.doc(DeepJobsDoc, api.conversationId);
        return Object.values(doc.items)
          .map((item) => ({ ...item }))
          .sort((a, b) => b.createdAt - a.createdAt);
      }, taskContext);

      const filtered = args.job_id
        ? items.filter((j) => j.id === args.job_id)
        : args.include_completed
          ? items
          : items.filter((j) => j.status === "queued" || j.status === "running");

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              count: filtered.length,
              jobs: filtered.map((j) => ({
                id: j.id,
                label: j.label,
                status: j.status,
                model: `${j.model.provider}/${j.model.modelId}`,
                thinking: j.thinkingLevel,
                created_at: new Date(j.createdAt).toISOString(),
                ...(j.completedAt ? { completed_at: new Date(j.completedAt).toISOString() } : {}),
                ...(j.resultPreview ? { result_preview: j.resultPreview } : {}),
                ...(j.error ? { error: j.error } : {}),
              })),
            }),
          },
        ],
      };
    },
  });

  return [runDeepTask, deepTaskStatus];
}
