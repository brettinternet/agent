import type { Context } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineTool } from "@earendil-works/pi-durable";
import type { PolicyEvalContext, PolicyGate } from "./gate.ts";

export const PROPOSE_PLAN_TOOL_NAME = "propose_plan";
export const MAX_PLAN_STEPS = 25;

export interface PlanStepCompleted {
  readonly step: number;
  readonly tool_name: string;
  readonly output: string;
}

export interface PlanStepFailed {
  readonly step: number;
  readonly tool_name: string;
  readonly error: string;
}

export interface PlanStepUnrun {
  readonly step: number;
  readonly tool_name: string;
}

export interface PlanExecutionReport {
  readonly status: "completed" | "failed";
  readonly total_steps: number;
  readonly completed: readonly PlanStepCompleted[];
  readonly failed: PlanStepFailed | null;
  readonly unrun: readonly PlanStepUnrun[];
}

const PlanStepSchema = Type.Object(
  {
    tool_name: Type.String({
      minLength: 1,
      description: "Exact registered tool name to execute for this step.",
    }),
    args: Type.Record(Type.String(), Type.Unknown(), {
      description: "Exact fixed JSON object arguments for this step.",
    }),
  },
  { additionalProperties: false },
);

const ProposePlanParamsSchema = Type.Object(
  {
    steps: Type.Array(PlanStepSchema, {
      minItems: 1,
      maxItems: MAX_PLAN_STEPS,
      description:
        "Ordered list of fixed tool calls to approve once and execute sequentially. Steps cannot reference earlier step outputs and cannot nest propose_plan.",
    }),
  },
  { additionalProperties: false },
);

function extractResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (typeof result !== "object" || result === null) return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

function isErrorResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { isError?: unknown }).isError === true
  );
}

export function createProposePlanTool(
  policy: PolicyGate,
  options: {
    getContext?: () => Context | undefined;
    getEvalContext?: (
      conversationId?: ConversationId,
    ) => Promise<PolicyEvalContext | undefined> | PolicyEvalContext | undefined;
    resolveSessionId?: (conversationId?: ConversationId) => string | undefined;
  } = {},
) {
  return defineTool({
    name: PROPOSE_PLAN_TOOL_NAME,
    description:
      "Propose an ordered batch of fixed tool calls for one content-bound Tier-2 approval. Every step is validated up front through PolicyGate (denied, unknown, malformed, or nested propose_plan steps are rejected before prompting). On approval, steps run in order with revalidation before each step; execution is not atomic and halts at the first failure, reporting completed, failed, and unrun steps.",
    parameters: ProposePlanParamsSchema,
    replay: "unsafe",
    async execute(args, ...rest: unknown[]) {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const completed: PlanStepCompleted[] = [];
      let failed: PlanStepFailed | null = null;
      const unrun: PlanStepUnrun[] = [];
      const runtime = rest[0] as
        | { readonly conversationId?: ConversationId; readonly sessionId?: string }
        | undefined;
      const conversationId = runtime?.conversationId;
      const sessionId = runtime?.sessionId ?? options.resolveSessionId?.(conversationId);
      const ctx = options.getContext?.();

      for (let i = 0; i < steps.length; i += 1) {
        const rawStep = steps[i];
        const stepNumber = i + 1;
        const stepToolName =
          typeof rawStep?.tool_name === "string" && rawStep.tool_name.length > 0
            ? rawStep.tool_name
            : "(unknown)";

        const evalContext =
          (await options.getEvalContext?.(conversationId)) ??
          (conversationId !== undefined
            ? {
                contextLabels: policy.getConversationLabels(conversationId),
                conversationId: String(conversationId),
              }
            : undefined);
        const revalidation = policy.validatePlanStep(rawStep, stepNumber, evalContext, {
          ...(sessionId ? { sessionId } : {}),
        });
        if (!revalidation.ok) {
          failed = {
            step: stepNumber,
            tool_name: stepToolName,
            error: revalidation.reason,
          };
          for (let j = i + 1; j < steps.length; j += 1) {
            const next = steps[j];
            unrun.push({
              step: j + 1,
              tool_name:
                typeof next?.tool_name === "string" && next.tool_name.length > 0
                  ? next.tool_name
                  : "(unknown)",
            });
          }
          break;
        }

        try {
          const stepRuntime =
            conversationId !== undefined || sessionId
              ? {
                  ...(conversationId !== undefined ? { conversationId } : {}),
                  ...(sessionId ? { sessionId } : {}),
                }
              : undefined;
          const result = await revalidation.tool.execute(
            revalidation.validatedArgs as never,
            stepRuntime as never,
            ctx as never,
          );
          const outputText = extractResultText(result);
          if (isErrorResult(result)) {
            failed = {
              step: stepNumber,
              tool_name: revalidation.step.tool_name,
              error: outputText || "Step tool returned an error.",
            };
            for (let j = i + 1; j < steps.length; j += 1) {
              const next = steps[j];
              unrun.push({
                step: j + 1,
                tool_name:
                  typeof next?.tool_name === "string" && next.tool_name.length > 0
                    ? next.tool_name
                    : "(unknown)",
              });
            }
            break;
          }
          if (conversationId !== undefined) {
            const { label, sourceTag } = policy.getToolLabel(
              revalidation.step.tool_name,
              revalidation.step.args,
              outputText,
            );
            policy.recordContextLabel(conversationId, label, sourceTag);
          }
          completed.push({
            step: stepNumber,
            tool_name: revalidation.step.tool_name,
            output: outputText,
          });
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          failed = {
            step: stepNumber,
            tool_name: revalidation.step.tool_name,
            error: errMsg,
          };
          for (let j = i + 1; j < steps.length; j += 1) {
            const next = steps[j];
            unrun.push({
              step: j + 1,
              tool_name:
                typeof next?.tool_name === "string" && next.tool_name.length > 0
                  ? next.tool_name
                  : "(unknown)",
            });
          }
          break;
        }
      }

      const report: PlanExecutionReport = {
        status: failed ? "failed" : "completed",
        total_steps: steps.length,
        completed,
        failed,
        unrun,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(report) }],
        ...(failed ? { isError: true } : {}),
      };
    },
  });
}
