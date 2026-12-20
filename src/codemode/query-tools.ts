import { Type } from "@earendil-works/pi-ai";
import type { CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import { type ConversationId, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { PolicyEvalContext, PolicyGate } from "../policy/gate.ts";
import {
  bindReadOnlyCodemodeTools,
  type CodemodeBindableTool,
  DEFAULT_CODEMODE_MAX_OUTPUT_CHARS,
  DEFAULT_CODEMODE_MAX_TOOL_CALLS,
  DEFAULT_CODEMODE_MEMORY_BYTES,
  DEFAULT_CODEMODE_TIMEOUT_MS,
  DEFAULT_CODEMODE_WORKER_POOL,
  runCodemodeScript,
  type WorkerAdmissionPool,
} from "./runner.ts";

export const QUERY_TOOLS_TOOL_NAME = "query_tools";

export interface QueryToolsOptions {
  readonly getTools: () => readonly ToolRegistration[];
  readonly policy: PolicyGate;
  readonly evalContext?: () => PolicyEvalContext | undefined;
  readonly timeoutMs?: number;
  readonly memoryLimitBytes?: number;
  readonly maxOutputChars?: number;
  readonly maxToolCalls?: number;
  readonly workerPool?: WorkerAdmissionPool;
}

function extractToolTextResult(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const record = result as {
    isError?: boolean;
    content?: readonly { type?: string; text?: string }[];
  };
  const texts = (record.content ?? [])
    .filter(
      (b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string",
    )
    .map((b) => b.text);
  const combined = texts.join("\n").trim();
  if (record.isError) {
    throw new Error(combined || "Tool returned an error");
  }
  if (!combined) return "";
  try {
    return JSON.parse(combined) as unknown;
  } catch {
    return combined;
  }
}

export interface CodemodeToolRuntime {
  readonly conversationId?: ConversationId;
  readonly sessionId?: string;
}

export function adaptToolRegistrationsForCodemode(
  tools: readonly ToolRegistration[],
  runtime?: CodemodeToolRuntime,
): CodemodeBindableTool[] {
  const toolRuntime = runtime ?? {};
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as unknown as CodemodeJsonSchema,
    async execute(args, context) {
      const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
      // Pi Durable ToolRegistration.execute takes (args, runtime, context).
      // Forward conversation/session identity so session-scoped tools (e.g. MCP artifact handles)
      // run under the caller's own session rather than defaulting to "main".
      const res = await tool.execute(
        prepared as never,
        toolRuntime as never,
        { abortSignal: context.signal } as never,
      );
      return extractToolTextResult(res);
    },
  }));
}

/**
 * Interactive `query_tools` tool backed by `@earendil-works/pi-codemode`.
 * Exposes ONLY Tier-1 read-only non-sink tools verified by `PolicyGate`.
 * Every Tier-2 mutating or egress tool stays an explicit top-level tool.
 */
export function createQueryToolsTool(options: QueryToolsOptions) {
  const initialBound = bindReadOnlyCodemodeTools({
    tools: adaptToolRegistrationsForCodemode(options.getTools()),
    policy: options.policy,
    evalContext: options.evalContext?.(),
  });

  const toolListSummary =
    initialBound.boundToolNames.length > 0 ? initialBound.boundToolNames.join(", ") : "(none)";

  return defineTool({
    name: QUERY_TOOLS_TOOL_NAME,
    description: [
      "Run a read-only JavaScript snippet in a QuickJS WebAssembly sandbox to query Tier-1 read-only tools (`await tools.<name>(args)`).",
      "Write the raw body of an async function (no markdown fences) and `return` or `text()` the result.",
      `Bound Tier-1 read-only tools: ${toolListSummary}.`,
      "Mutating and egress tools are NOT available here; call their explicit top-level tools instead.",
    ].join(" "),
    parameters: Type.Object(
      {
        code: Type.String({
          minLength: 1,
          maxLength: 16_000,
          description:
            "Raw JavaScript async function body calling `await tools.<name>(args)` and returning or printing via `text(...)`.",
        }),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args, runtime, context) {
      const bound = bindReadOnlyCodemodeTools({
        tools: adaptToolRegistrationsForCodemode(options.getTools(), runtime),
        policy: options.policy,
        evalContext: options.evalContext?.(),
        maxToolCalls: options.maxToolCalls ?? DEFAULT_CODEMODE_MAX_TOOL_CALLS,
      });

      const run = await runCodemodeScript(args.code, bound.boundTools, {
        timeoutMs: options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS,
        memoryLimitBytes: options.memoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_BYTES,
        maxOutputChars: options.maxOutputChars ?? DEFAULT_CODEMODE_MAX_OUTPUT_CHARS,
        workerPool: options.workerPool ?? DEFAULT_CODEMODE_WORKER_POOL,
        signal: context.abortSignal,
      });

      if (!run.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                run.outputText ||
                `Codemode execution failed: ${run.error?.message ?? "unknown error"}`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: run.outputText || "(no output)",
          },
        ],
      };
    },
  });
}
