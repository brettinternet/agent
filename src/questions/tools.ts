import { Type } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  MAX_QUESTION_OPTION_DESCRIPTION_CHARS,
  MAX_QUESTION_OPTION_ID_CHARS,
  MAX_QUESTION_OPTION_LABEL_CHARS,
  MAX_QUESTION_OPTIONS,
  MAX_QUESTION_PROMPT_CHARS,
  type QuestionOption,
  type QuestionRecord,
} from "./store.ts";

export const MIN_QUESTION_EXPIRY_SECONDS = 60;
export const MAX_QUESTION_EXPIRY_SECONDS = 7 * 24 * 60 * 60;

export interface AskQuestionParams {
  readonly prompt: string;
  readonly options?: readonly QuestionOption[];
  readonly multiSelect?: boolean;
  readonly allowText?: boolean;
  readonly expiresAt?: number | null;
  readonly herdrGroupKey?: string | null;
  readonly conversationId?: ConversationId;
}

export type AskQuestionFn = (input: AskQuestionParams) => Promise<QuestionRecord> | QuestionRecord;

export function createQuestionTools(
  askQuestion: AskQuestionFn,
  options: {
    now?: () => number;
    isHerdrBrokerActive?: (groupKey: string) => boolean;
  } = {},
): ToolRegistration[] {
  const nowFn = options.now ?? Date.now;
  const isHerdrBrokerActive = options.isHerdrBrokerActive;

  const askUser = defineTool({
    name: "ask_user",
    description:
      "Ask the user a structured clarifying question with optional quick-reply choices. " +
      "Persists the question and returns immediately without blocking — end your turn right after calling this tool so the user's answer starts the next turn. " +
      "Never use ask_user as a substitute for a Tier-2 policy-gate approval.",
    parameters: Type.Object({
      prompt: Type.String({
        minLength: 1,
        maxLength: MAX_QUESTION_PROMPT_CHARS,
        description: "Clear, concise question to display to the user.",
      }),
      options: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.String({
              minLength: 1,
              maxLength: MAX_QUESTION_OPTION_ID_CHARS,
              description: "Short stable identifier for this option (e.g. 'move_pat').",
            }),
            label: Type.String({
              minLength: 1,
              maxLength: MAX_QUESTION_OPTION_LABEL_CHARS,
              description: "Button label shown to the user.",
            }),
            description: Type.Optional(
              Type.String({
                maxLength: MAX_QUESTION_OPTION_DESCRIPTION_CHARS,
                description: "Short explanation shown with the label.",
              }),
            ),
          }),
          {
            maxItems: MAX_QUESTION_OPTIONS,
            description: `Optional quick-reply buttons (up to ${MAX_QUESTION_OPTIONS}).`,
          },
        ),
      ),
      multi_select: Type.Optional(
        Type.Boolean({
          description: "Let the user pick several options (default: false). Requires options.",
        }),
      ),
      allow_text: Type.Optional(
        Type.Boolean({
          description:
            "Whether the user may type a free-form answer (default: true). Must be true when no options are provided.",
        }),
      ),
      expires_in_seconds: Type.Optional(
        Type.Number({
          minimum: MIN_QUESTION_EXPIRY_SECONDS,
          maximum: MAX_QUESTION_EXPIRY_SECONDS,
          description: "Optional expiry window in seconds (60s to 7 days). Omit for no expiry.",
        }),
      ),
      herdr_group_key: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 160,
          description: "Optional Herdr key (e.g. 'herdr:local:t7') to auto-withdraw on resolve.",
        }),
      ),
    }),
    execute: async (params, api): Promise<ToolExecutionResult> => {
      if (params.herdr_group_key && isHerdrBrokerActive?.(params.herdr_group_key)) {
        return {
          content: [
            {
              type: "text",
              text: `A direct broker prompt is already open for ${params.herdr_group_key}. Do not ask the user again; end your turn now.`,
            },
          ],
          details: {
            deduplicated: true,
            herdr_group_key: params.herdr_group_key,
          },
          control: { terminate: true },
        };
      }
      const expiresAt =
        params.expires_in_seconds !== undefined
          ? nowFn() + Math.floor(params.expires_in_seconds * 1_000)
          : null;
      const record = await askQuestion({
        prompt: params.prompt,
        options: params.options,
        multiSelect: params.multi_select,
        allowText: params.allow_text,
        expiresAt,
        herdrGroupKey: params.herdr_group_key,
        conversationId: api?.conversationId,
      });

      const expiryNote = record.expiresAt
        ? ` Expires at ${new Date(record.expiresAt).toISOString()}.`
        : "";
      return {
        content: [
          {
            type: "text",
            text: `Question sent (${record.id}).${expiryNote} End your turn now without calling more tools; the user's answer will arrive as the next message.`,
          },
        ],
        details: {
          question_id: record.id,
          multi_select: record.multiSelect,
          allow_text: record.allowText,
          options: record.options.map((opt) => ({ ...opt })),
          ...(record.expiresAt !== null
            ? { expires_at: new Date(record.expiresAt).toISOString() }
            : {}),
        },
        control: { terminate: true },
      };
    },
  });

  return [askUser];
}
