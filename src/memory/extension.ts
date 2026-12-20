import type { Database } from "bun:sqlite";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type Conversation,
  defineExtension,
  type ModelRef,
  section,
} from "@earendil-works/pi-durable";
import { z } from "zod";
import { type DeepJobRecord, enqueueDeepJob } from "../deep-worker.ts";
import { DEFAULT_SESSION_ID } from "../events/types.ts";
import type { AgentExtension, MutationValidation } from "../extensions/types.ts";
import { computeNextRun, parseScheduleInput } from "../schedules/cron.ts";
import {
  analyzeMemoryHygiene,
  buildMemoryHygieneWorkerGoal,
  MEMORY_HYGIENE_WORKER_TOOLS,
  type MemoryHygieneProposal,
} from "./hygiene.ts";
import { MemoryStore } from "./store.ts";
import { createMemoryTools } from "./tools.ts";
import { TranscriptIndex } from "./transcript-index.ts";

export type { MemoryHygieneProposal, MemoryStore, TranscriptIndex };

export const MemoryHygieneConfigSchema = z.object({
  enabled: z.boolean().default(false),
  schedule: z.string().min(1).default("0 9 * * 0"),
  timezone: z.string().min(1).default("UTC"),
});

export type MemoryHygieneConfig = z.infer<typeof MemoryHygieneConfigSchema>;

export const MemoryConfigSchema = z.object({
  core_files: z
    .array(z.string().regex(/^[a-zA-Z0-9._-]+\.md$/))
    .default(["profile.md", "preferences.md", "projects.md", "people.md", "notifications.md"]),
  max_core_chars: z.number().int().positive().max(32_000).default(4000),
  hygiene: MemoryHygieneConfigSchema.default({
    enabled: false,
    schedule: "0 9 * * 0",
    timezone: "UTC",
  }),
});

export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

/**
 * Detects whether a `memory_save` payload (or its triggering turn's source hosts)
 * references a `restricted` host via `tenant`, `tags`, `source_ref`, or `sourceHosts`.
 */
export function findRestrictedHostInMemoryArgs(
  args: Record<string, unknown>,
  restrictedHosts: ReadonlySet<string>,
  sourceHosts?: readonly string[],
): string | null {
  if (restrictedHosts.size === 0) return null;

  const tenant = typeof args.tenant === "string" ? args.tenant.trim() : "";
  if (tenant && restrictedHosts.has(tenant.toLowerCase())) {
    return tenant;
  }

  if (Array.isArray(args.tags)) {
    for (const tag of args.tags) {
      if (typeof tag === "string") {
        const trimmed = tag.trim();
        if (trimmed && restrictedHosts.has(trimmed.toLowerCase())) {
          return trimmed;
        }
      }
    }
  }

  const sourceRef = typeof args.source_ref === "string" ? args.source_ref.trim().toLowerCase() : "";
  if (sourceRef) {
    for (const host of restrictedHosts) {
      if (
        sourceRef === host ||
        sourceRef.startsWith(`${host}:`) ||
        sourceRef.startsWith(`${host}/`) ||
        sourceRef.endsWith(`:${host}`) ||
        sourceRef.includes(`:${host}:`) ||
        sourceRef.includes(`:${host}/`) ||
        sourceRef.includes(`host=${host}`)
      ) {
        return host;
      }
    }
  }

  if (sourceHosts) {
    for (const host of sourceHosts) {
      const trimmed = host.trim();
      if (trimmed && restrictedHosts.has(trimmed.toLowerCase())) {
        return trimmed;
      }
    }
  }

  return null;
}

export const memoryExtension: AgentExtension<MemoryConfig> = {
  id: "memory",
  kind: "builtin",
  configKey: "memory",
  configSchema: MemoryConfigSchema,
  extension(ctx) {
    const memory = ctx.memory;
    if (!memory) {
      return defineExtension({ name: "memory", tools: [] });
    }
    return defineExtension({
      name: "memory",
      tools: createMemoryTools(memory, {
        restrictedHosts: ctx.restrictedHosts,
        transcriptIndex: ctx.transcriptIndex,
        resolveToolLabel: ctx.resolveToolLabel,
      }),
      sections: [section("memory", () => memory.renderCoreContext())],
    });
  },
  labels: {
    memory_search: { integrity: "trusted", confidentiality: "private" },
    memory_read_core: { integrity: "trusted", confidentiality: "private" },
    memory_hygiene_propose: { integrity: "trusted", confidentiality: "private" },
    memory_save: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    memory_forget: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    memory_update_core: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    memory_hygiene_apply: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    history_recall: { integrity: "trusted", confidentiality: "private" },
    history_read: { integrity: "trusted", confidentiality: "private" },
  },
  mutatingTools: ["memory_hygiene_apply"],
  toolGroups: [
    {
      id: "memory_admin",
      summary: "Save/forget durable memories, run memory hygiene, and read/edit core profile files",
      tools: [
        "memory_save",
        "memory_forget",
        "memory_read_core",
        "memory_update_core",
        "memory_hygiene_propose",
        "memory_hygiene_apply",
      ],
    },
  ],
  formatApproval(toolName, args) {
    if (toolName !== "memory_hygiene_apply") return null;
    const ops = Array.isArray(args.operations) ? args.operations : [];
    const coreUpdates = Array.isArray(args.core_updates) ? args.core_updates : [];
    const coreFiles = coreUpdates
      .map((u) =>
        u && typeof u === "object" && "file" in u && typeof u.file === "string" ? u.file : "",
      )
      .filter(Boolean);
    const parts: string[] = [];
    if (ops.length > 0) parts.push(`${ops.length} memory_items op(s)`);
    if (coreFiles.length > 0) parts.push(`core file(s): ${coreFiles.join(", ")}`);
    const detail = parts.length > 0 ? parts.join("; ") : "no changes";
    const diffSummary =
      typeof args.diff_summary === "string" && args.diff_summary.trim()
        ? args.diff_summary.trim().slice(0, 600)
        : undefined;
    return {
      summary: `Apply memory hygiene diff (${detail})`,
      hostBadge: "local",
      title: "Approve memory hygiene diff",
      previewArgs: {
        operations: ops.length,
        ...(coreFiles.length > 0 ? { core_files: coreFiles } : {}),
        ...(diffSummary ? { diff_summary: diffSummary } : {}),
      },
    };
  },
  validateMutation(toolName, args, ctx): MutationValidation {
    if (toolName === "memory_hygiene_apply") {
      const ops = Array.isArray(args.operations) ? args.operations : [];
      const coreUpdates = Array.isArray(args.core_updates) ? args.core_updates : [];
      if (ops.length === 0 && coreUpdates.length === 0) {
        return {
          ok: false,
          reason: "memory_hygiene_apply requires at least one operation or core_updates entry.",
        };
      }
      const allowedFiles = new Set(ctx.config?.core_files ?? []);
      for (const update of coreUpdates) {
        const file =
          update &&
          typeof update === "object" &&
          "file" in update &&
          typeof update.file === "string"
            ? update.file
            : "";
        if (!file || (allowedFiles.size > 0 && !allowedFiles.has(file))) {
          return {
            ok: false,
            reason: `Memory core file not allowlisted for hygiene update: ${file || "(empty)"}`,
          };
        }
      }
      return { ok: true };
    }
    if (toolName !== "memory_save") return { ok: true };
    const restrictedHosts = ctx.restrictedHosts;
    if (!restrictedHosts || restrictedHosts.size === 0) return { ok: true };
    if (args.provenance !== "external_observed") return { ok: true };
    const restrictedHost = findRestrictedHostInMemoryArgs(args, restrictedHosts, ctx.sourceHosts);
    if (restrictedHost) {
      return {
        ok: false,
        reason: `Saving external_observed memory from restricted host "${restrictedHost}" is blocked by host trust policy. Only user_stated memories may be persisted for restricted hosts.`,
      };
    }
    return { ok: true };
  },
  statusSummary(config) {
    return {
      coreFiles: config.core_files,
      maxCoreChars: config.max_core_chars,
      hygiene: {
        enabled: config.hygiene.enabled,
        schedule: config.hygiene.schedule,
        timezone: config.hygiene.timezone,
      },
    };
  },
};

export interface MemoryRuntime {
  readonly memory: MemoryStore;
  readonly transcriptIndex: TranscriptIndex;
  startHygieneScheduler(options: {
    readonly isClosing: () => boolean;
    readonly getSessionConversation: (sessionId: string) => Conversation;
    readonly deepWorkerTask: Parameters<typeof enqueueDeepJob>[1];
    readonly deepModel: ModelRef;
    readonly deepThinkingLevel: ModelThinkingLevel;
    readonly now: () => number;
  }): {
    readonly runPass: (
      sessionId?: string,
    ) => Promise<{ proposal: MemoryHygieneProposal; job: DeepJobRecord | null }>;
    readonly dispose: () => void;
  };
}

export function createMemoryRuntime(
  extensionsConfig: Record<string, unknown>,
  options: {
    readonly appDb: Database;
    readonly memoryDir: string;
  },
): MemoryRuntime {
  const config =
    (extensionsConfig.memory as MemoryConfig | undefined) ?? MemoryConfigSchema.parse({});
  const memory = new MemoryStore(options.appDb, options.memoryDir, {
    coreFiles: config.core_files,
    maxCoreChars: config.max_core_chars,
  });
  const transcriptIndex = new TranscriptIndex(options.appDb);

  return {
    memory,
    transcriptIndex,
    startHygieneScheduler(scheduler) {
      let timer: ReturnType<typeof setTimeout> | null = null;

      async function runPass(
        sessionId = DEFAULT_SESSION_ID,
      ): Promise<{ proposal: MemoryHygieneProposal; job: DeepJobRecord | null }> {
        const proposal = analyzeMemoryHygiene(memory, { now: scheduler.now() });
        if (proposal.findings.length === 0) {
          return { proposal, job: null };
        }
        const job = await enqueueDeepJob(
          scheduler.getSessionConversation(sessionId),
          scheduler.deepWorkerTask,
          {
            label: "Weekly memory hygiene",
            goal: buildMemoryHygieneWorkerGoal(proposal),
            allowedTools: [...MEMORY_HYGIENE_WORKER_TOOLS],
          },
          {
            model: scheduler.deepModel,
            thinkingLevel: scheduler.deepThinkingLevel,
            now: scheduler.now,
          },
        );
        return { proposal, job };
      }

      if (config.hygiene.enabled) {
        const hygieneSpec = parseScheduleInput({
          cron: config.hygiene.schedule,
          timezone: config.hygiene.timezone,
        });
        const scheduleNext = (afterMs: number) => {
          if (scheduler.isClosing()) return;
          const nextAt = computeNextRun(hygieneSpec, afterMs);
          if (nextAt === null) return;
          const delayMs = Math.max(1_000, Math.min(nextAt - scheduler.now(), 2_147_483_647));
          timer = setTimeout(() => {
            timer = null;
            if (scheduler.isClosing()) return;
            const firedAt = scheduler.now();
            if (firedAt + 1_000 < nextAt) {
              scheduleNext(firedAt);
              return;
            }
            void runPass(DEFAULT_SESSION_ID)
              .catch(() => {
                // Background hygiene failure must not crash daemon.
              })
              .finally(() => {
                scheduleNext(scheduler.now());
              });
          }, delayMs);
          timer.unref?.();
        };
        scheduleNext(scheduler.now());
      }

      return {
        runPass,
        dispose: () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
        },
      };
    },
  };
}
