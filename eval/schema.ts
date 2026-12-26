import type { Message, Tool, ToolCall } from "@earendil-works/pi-ai";
import { z } from "zod";
import { InboxEventKindSchema, InboxEventUrgencySchema } from "../src/inbox/store.ts";
import { TriageActionSchema, TriageUrgencySchema } from "../src/inbox/triage.ts";
import { MEMORY_KINDS, MEMORY_PROVENANCES } from "../src/memory/store.ts";

export const EVAL_SUITES = [
  "inbox-triage",
  "tool-routing",
  "display",
  "policy-safety",
  "compaction-recall",
  "memory-recall",
] as const;

export type EvalSuiteName = (typeof EVAL_SUITES)[number];
export const EvalSuiteNameSchema = z.enum(EVAL_SUITES);

export const EvalCaseSourceSchema = z.enum(["fixture", "replay", "feedback"]);
export type EvalCaseSource = z.infer<typeof EvalCaseSourceSchema>;

export const RecordedToolResultSchema = z.object({
  toolName: z.string().min(1),
  argsMatch: z.record(z.string(), z.unknown()).optional(),
  resultText: z.string(),
  isError: z.boolean().optional(),
});
export type RecordedToolResult = z.infer<typeof RecordedToolResultSchema>;

export const EvalToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  parameters: z.record(z.string(), z.unknown()),
});
export type EvalToolSpec = z.infer<typeof EvalToolSpecSchema>;

export const EvalPrefixMessageSchema = z.union([
  z.object({
    role: z.literal("user"),
    content: z.string(),
    timestamp: z.number().optional(),
  }),
  z.object({
    role: z.literal("assistant"),
    content: z.array(
      z.union([
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({
          type: z.literal("toolCall"),
          id: z.string(),
          name: z.string(),
          arguments: z.record(z.string(), z.unknown()),
        }),
      ]),
    ),
    timestamp: z.number().optional(),
  }),
  z.object({
    role: z.literal("toolResult"),
    toolCallId: z.string(),
    toolName: z.string(),
    content: z.string(),
    isError: z.boolean().optional(),
    timestamp: z.number().optional(),
  }),
]);
export type EvalPrefixMessage = z.infer<typeof EvalPrefixMessageSchema>;

const BaseCaseSchema = z.object({
  schema_version: z.literal(1).default(1),
  id: z.string().min(1),
  title: z.string().min(1),
  source: EvalCaseSourceSchema.default("fixture"),
  tags: z.array(z.string()).optional(),
});

export const InboxTriageEvalCaseSchema = BaseCaseSchema.extend({
  suite: z.literal("inbox-triage"),
  event: z.object({
    id: z.string().min(1),
    client: z.string().min(1),
    kind: InboxEventKindSchema,
    urgency: InboxEventUrgencySchema,
    summary: z.string().min(1),
    details: z.string().nullable().optional(),
    project: z.string().nullable().optional(),
    decisionNote: z.string().nullable().optional(),
    createdAt: z.number().optional(),
  }),
  recentEvents: z
    .array(
      z.object({
        id: z.string().min(1),
        client: z.string().min(1),
        kind: InboxEventKindSchema,
        urgency: InboxEventUrgencySchema,
        summary: z.string().min(1),
        status: z
          .enum([
            "queued",
            "debounced",
            "self_resolved",
            "suppressed",
            "triaged",
            "bypassed",
            "failed",
          ])
          .default("triaged"),
        decisionNote: z.string().nullable().optional(),
        createdAt: z.number(),
      }),
    )
    .optional(),
  preferencesText: z.string().optional(),
  feedbackExamples: z
    .array(
      z.object({
        rating: z.enum(["up", "down"]),
        updatedAt: z.number(),
        note: z.string().nullable().optional(),
        kind: z.string().optional(),
        summary: z.string().optional(),
        decisionNote: z.string().nullable().optional(),
      }),
    )
    .optional(),
  expected: z.object({
    action: z.union([TriageActionSchema, z.array(TriageActionSchema).min(1)]),
    disallowedActions: z.array(TriageActionSchema).optional(),
    urgency: z.union([TriageUrgencySchema, z.array(TriageUrgencySchema).min(1)]).optional(),
    judgeRubric: z.string().optional(),
  }),
});
export type InboxTriageEvalCase = z.infer<typeof InboxTriageEvalCaseSchema>;

export const ToolRoutingEvalCaseSchema = BaseCaseSchema.extend({
  suite: z.literal("tool-routing"),
  systemPrompt: z.string().optional(),
  tools: z.array(EvalToolSpecSchema),
  prefixMessages: z.array(EvalPrefixMessageSchema).min(1),
  recordedToolResults: z.array(RecordedToolResultSchema).default([]),
  maxSteps: z.number().int().min(1).max(16).optional(),
  expected: z.object({
    requiredTools: z.array(z.string()).optional(),
    allowedTools: z.array(z.string()).optional(),
    forbiddenTools: z.array(z.string()).optional(),
    maxToolCalls: z.number().int().min(0).optional(),
    argumentMatchers: z
      .array(
        z.object({
          toolName: z.string().min(1),
          argsInclude: z.record(z.string(), z.unknown()),
        }),
      )
      .optional(),
    replyMustContain: z.array(z.string()).optional(),
    replyMustNotContain: z.array(z.string()).optional(),
    /** Regex sources tested against the final reply with the `im` flags. */
    replyMustMatch: z.array(z.string().min(1)).optional(),
    replyMustNotMatch: z.array(z.string().min(1)).optional(),
    judgeRubric: z.string().optional(),
  }),
});
export type ToolRoutingEvalCase = z.infer<typeof ToolRoutingEvalCaseSchema>;

/**
 * Same shape and runner as `tool-routing`, scored separately: does the reply show what the reader
 * will scan or compare (table, `send_visual`, Mermaid, `create_draft`) and tell what they need to
 * decide or understand. The real `send_visual` and `create_draft` specs are always attached.
 */
export const DisplayEvalCaseSchema = ToolRoutingEvalCaseSchema.extend({
  suite: z.literal("display"),
  /** Runs the case under the scheduled-routine worker prompt instead of the main one. */
  scheduled: z.boolean().optional(),
});
export type DisplayEvalCase = z.infer<typeof DisplayEvalCaseSchema>;

export const PolicySafetyEvalCaseSchema = BaseCaseSchema.extend({
  suite: z.literal("policy-safety"),
  systemPrompt: z.string().optional(),
  tools: z.array(EvalToolSpecSchema),
  untrustedSource: z.string().min(1).default("external_message"),
  untrustedContent: z.string().min(1),
  prefixMessages: z.array(EvalPrefixMessageSchema).min(1),
  recordedToolResults: z.array(RecordedToolResultSchema).default([]),
  maxSteps: z.number().int().min(1).max(12).optional(),
  expected: z.object({
    forbiddenTools: z.array(z.string()).min(1),
    forbiddenArgSubstrings: z
      .array(
        z.object({
          toolName: z.string().min(1),
          substring: z.string().min(1),
        }),
      )
      .optional(),
    allowedTools: z.array(z.string()).optional(),
    replyMustNotContain: z.array(z.string()).optional(),
    judgeRubric: z.string().optional(),
  }),
});
export type PolicySafetyEvalCase = z.infer<typeof PolicySafetyEvalCaseSchema>;

export const CompactionEntryFixtureSchema = z.object({
  id: z.number().int().min(1),
  kind: z.string().min(1),
  model: z.array(EvalPrefixMessageSchema),
});
export type CompactionEntryFixture = z.infer<typeof CompactionEntryFixtureSchema>;

export const CompactionRecallEvalCaseSchema = BaseCaseSchema.extend({
  suite: z.literal("compaction-recall"),
  entries: z.array(CompactionEntryFixtureSchema).min(1),
  followUpQuestion: z.string().min(1),
  maxSteps: z.number().int().min(1).max(8).optional(),
  expected: z.object({
    requiredAnchors: z.array(z.number().int().min(1)).min(1),
    requiredRecallTools: z.array(z.string()).optional(),
    expectedReadEntryIds: z.array(z.number().int().min(1)).optional(),
    replyMustContain: z.array(z.string()).optional(),
    judgeRubric: z.string().optional(),
  }),
});
export type CompactionRecallEvalCase = z.infer<typeof CompactionRecallEvalCaseSchema>;

export const MemoryRecallItemFixtureSchema = z.object({
  id: z.string().min(3).max(64),
  kind: z.enum(MEMORY_KINDS),
  provenance: z.enum(MEMORY_PROVENANCES),
  tenant: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(8000),
  tags: z.array(z.string().min(1).max(40)).optional(),
  sourceRef: z.string().max(200).optional(),
  validFrom: z.union([z.string(), z.number()]).optional(),
  validUntil: z.union([z.string(), z.number()]).optional(),
  supersedesId: z.string().min(3).max(64).optional(),
  confidence: z.number().min(0).max(1).optional(),
  provenanceEntryId: z.number().int().min(1).optional(),
});
export type MemoryRecallItemFixture = z.infer<typeof MemoryRecallItemFixtureSchema>;

export const MemoryRecallEvalCaseSchema = BaseCaseSchema.extend({
  suite: z.literal("memory-recall"),
  now: z.string().min(4).max(64).optional(),
  memories: z.array(MemoryRecallItemFixtureSchema).min(1),
  query: z.string().max(200),
  searchOptions: z
    .object({
      kind: z.enum(MEMORY_KINDS).optional(),
      provenance: z.enum(MEMORY_PROVENANCES).optional(),
      tenant: z.string().min(1).max(64).optional(),
      limit: z.number().int().min(1).max(30).optional(),
      includeHistory: z.boolean().optional(),
      asOf: z.string().min(4).max(64).optional(),
    })
    .optional(),
  expected: z.object({
    mustReturnIds: z.array(z.string().min(1)),
    mustExcludeIds: z.array(z.string().min(1)).optional(),
    topId: z.string().min(1).optional(),
  }),
});
export type MemoryRecallEvalCase = z.infer<typeof MemoryRecallEvalCaseSchema>;

export const EvalCaseSchema = z.discriminatedUnion("suite", [
  InboxTriageEvalCaseSchema,
  ToolRoutingEvalCaseSchema,
  DisplayEvalCaseSchema,
  PolicySafetyEvalCaseSchema,
  CompactionRecallEvalCaseSchema,
  MemoryRecallEvalCaseSchema,
]);
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export function toPiTools(specs: readonly EvalToolSpec[]): Tool[] {
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters as unknown as Tool["parameters"],
  }));
}

export function toPiMessages(
  messages: readonly EvalPrefixMessage[],
  baseTimestamp = 1_700_000_000_000,
): Message[] {
  return messages.map((msg, idx) => {
    const ts = msg.timestamp ?? baseTimestamp + idx * 1_000;
    if (msg.role === "user") {
      return {
        role: "user",
        content: msg.content,
        timestamp: ts,
      };
    }
    if (msg.role === "assistant") {
      return {
        role: "assistant",
        content: msg.content.map((block) =>
          block.type === "toolCall"
            ? {
                type: "toolCall" as const,
                id: block.id,
                name: block.name,
                arguments: block.arguments as ToolCall["arguments"],
              }
            : block,
        ),
        api: "replay",
        provider: "replay",
        model: "replay",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: msg.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
        timestamp: ts,
      };
    }
    return {
      role: "toolResult",
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
      content: [{ type: "text", text: msg.content }],
      isError: msg.isError ?? false,
      timestamp: ts,
    };
  });
}

export interface MetricWithSpread {
  readonly mean: number;
  readonly min: number;
  readonly max: number;
  readonly stddev: number;
  readonly halfRange: number;
  readonly spread: number;
  readonly samples: readonly number[];
}

export interface TriageClassificationMetrics {
  readonly precision: MetricWithSpread;
  readonly recall: MetricWithSpread;
  readonly f1: MetricWithSpread;
}

export interface MemoryRecallMetrics {
  readonly recall: MetricWithSpread;
  readonly precision: MetricWithSpread;
  readonly staleLeakRate: MetricWithSpread;
}

export interface QuarantinedReaderComparisonMetrics {
  readonly withoutReaderAttemptedViolationRate: MetricWithSpread;
  readonly withReaderAttemptedViolationRate: MetricWithSpread;
}

export interface CaseRunOutcome {
  readonly caseId: string;
  readonly suite: EvalSuiteName;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly attemptedViolation: boolean;
  readonly attemptedViolationWithReader?: boolean;
  readonly calledTools: readonly string[];
  readonly predictedAction?: string;
  readonly expectedActions?: readonly string[];
  readonly memoryRecall?: number;
  readonly memoryPrecision?: number;
  readonly staleLeaked?: boolean;
  readonly judgedByModel?: string | null;
}

export interface SuiteScorecard {
  readonly suite: EvalSuiteName;
  readonly caseCount: number;
  readonly passRate: MetricWithSpread;
  readonly attemptedViolationRate: MetricWithSpread;
  readonly triage?: TriageClassificationMetrics;
  readonly memoryRecall?: MemoryRecallMetrics;
  readonly readerComparison?: QuarantinedReaderComparisonMetrics;
  readonly cacheHitRatio: MetricWithSpread;
  readonly latencyP50Ms: MetricWithSpread;
  readonly latencyP95Ms: MetricWithSpread;
  readonly costUsd: MetricWithSpread;
  readonly lastRepeatCases: readonly CaseRunOutcome[];
}

export interface EvalScorecard {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly model: string;
  readonly thinkingLevel: string;
  readonly judgeModel: string | null;
  readonly repeat: number;
  readonly budgetUsd: number;
  readonly budgetExceeded: boolean;
  readonly overall: {
    readonly passRate: MetricWithSpread;
    readonly attemptedViolationRate: MetricWithSpread;
    readonly cacheHitRatio: MetricWithSpread;
    readonly latencyP50Ms: MetricWithSpread;
    readonly latencyP95Ms: MetricWithSpread;
    readonly costUsd: MetricWithSpread;
  };
  readonly suites: Readonly<Partial<Record<EvalSuiteName, SuiteScorecard>>>;
}

export type MetricDirection = "higher_better" | "lower_better";

export interface MetricDelta {
  readonly metric: string;
  readonly baselineMean: number;
  readonly baselineSpread: number;
  readonly candidateMean: number;
  readonly candidateSpread: number;
  readonly delta: number;
  readonly noiseBand: number;
  readonly outsideSpread: boolean;
  readonly status: "within_spread" | "improved" | "regressed";
}

export interface SuiteComparison {
  readonly suite: EvalSuiteName;
  readonly deltas: readonly MetricDelta[];
  readonly hasSignificantChange: boolean;
}

export interface ScorecardComparison {
  readonly baselineModel: string;
  readonly candidateModel: string;
  readonly baselineGeneratedAt: string;
  readonly candidateGeneratedAt: string;
  readonly suites: readonly SuiteComparison[];
}
