import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { z } from "zod";
import { formatArtifactHandleStub, toArtifactHandleDetails } from "../artifacts/handles.ts";
import type { AgentExtension } from "../extensions/types.ts";
import {
  DEFAULT_READER_MAX_INPUT_CHARS,
  DEFAULT_READER_MAX_TOKENS,
  DEFAULT_READER_TIMEOUT_MS,
  ExtractError,
  extract,
} from "./extract.ts";
import type { JsonSchema } from "./schema.ts";

export const ReaderConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Optional `provider/model` override for the quarantined reader (defaults to triage or primary model). */
  model: z.string().min(1).optional(),
  thinking: z.enum(["off", "minimal", "low", "medium", "high"]).default("off"),
  timeout_ms: z.number().int().min(1_000).max(120_000).default(DEFAULT_READER_TIMEOUT_MS),
  max_input_chars: z.number().int().min(512).max(200_000).default(DEFAULT_READER_MAX_INPUT_CHARS),
  max_tokens: z.number().int().min(64).max(8_192).default(DEFAULT_READER_MAX_TOKENS),
});

export type ReaderConfig = z.infer<typeof ReaderConfigSchema>;

export const readerExtension: AgentExtension<ReaderConfig> = {
  id: "reader",
  kind: "builtin",
  configKey: "reader",
  configSchema: ReaderConfigSchema,
  extension(ctx) {
    if (!ctx.config.enabled) {
      return defineExtension({ name: "reader", tools: [] });
    }

    const extractTool = defineTool({
      name: "extract",
      description:
        "Quarantined reader: extract structured values from untrusted text or an artifact://<id> handle via an isolated, tool-less model call validated against a JSON Schema. Enums, numbers, booleans, ISO dates, and strictly patterned identifiers return as trusted inline values; free text stays untrusted and returns as an artifact://<id> handle.",
      parameters: Type.Object(
        {
          input: Type.String({
            minLength: 1,
            description:
              "Untrusted text or an artifact://<id> handle URI to read inside the quarantined context.",
          }),
          question: Type.String({
            minLength: 1,
            maxLength: 2_000,
            description: "Extraction question describing what fields to extract from the input.",
          }),
          schema: Type.Record(Type.String(), Type.Unknown(), {
            description:
              "JSON Schema object constraining the output. Use enums, numbers, booleans, date/date-time formats, or strict anchored identifier patterns for trusted inline values.",
          }),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args, api) {
        const resolvedModels = typeof ctx.models === "function" ? ctx.models() : ctx.models;
        if (!resolvedModels || !ctx.readerModelRef) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Quarantined reader runtime is not configured for this session.",
              },
            ],
          };
        }

        const rawSessionId = (api as unknown as { sessionId?: unknown } | undefined)?.sessionId;
        const explicitSessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
        const conversationId = api?.conversationId;
        const sessionId =
          explicitSessionId ||
          (ctx.resolveSessionId ? ctx.resolveSessionId(conversationId) : undefined);

        try {
          const result = await extract(
            {
              input: args.input,
              question: args.question,
              schema: args.schema as JsonSchema,
            },
            {
              models: resolvedModels,
              modelRef: ctx.readerModelRef,
              thinkingLevel: ctx.readerThinkingLevel ?? ctx.config.thinking,
              artifacts: ctx.artifacts,
              sessionId,
              conversationId: conversationId !== undefined ? String(conversationId) : undefined,
              maxInputChars: ctx.config.max_input_chars,
              maxTokens: ctx.config.max_tokens,
              timeoutMs: ctx.config.timeout_ms,
              telemetry: ctx.telemetry,
              spendGuard: ctx.spendGuard,
              now: ctx.now,
            },
          );

          const lines: string[] = [JSON.stringify(result.value)];
          if (result.artifacts.length > 0) {
            lines.push(
              "",
              "Quarantined free-text artifact handles (untrusted; not expanded inline):",
              ...result.artifacts.map((handle) => formatArtifactHandleStub(handle)),
            );
          }

          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              declassified: result.declassified,
              contentLabel: {
                integrity: result.inlineLabel.integrity,
                confidentiality: result.inlineLabel.confidentiality,
              },
              dataLabel: {
                integrity: result.dataLabel.integrity,
                confidentiality: result.dataLabel.confidentiality,
              },
              ...(result.confidentialitySource
                ? { confidentialitySource: result.confidentialitySource }
                : {}),
              artifacts: result.artifacts.map(toArtifactHandleDetails),
            },
          };
        } catch (err) {
          const message =
            err instanceof ExtractError
              ? `[${err.kind}] ${err.message}`
              : "[internal_error] Quarantined reader failed";
          return {
            isError: true,
            content: [{ type: "text", text: `extract failed: ${message}` }],
          };
        }
      },
    });

    return defineExtension({
      name: "reader",
      tools: [extractTool],
    });
  },
  labels: {
    extract: { integrity: "trusted", confidentiality: "public" },
  },
};
