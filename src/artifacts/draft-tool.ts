import { StringEnum, Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineTool } from "@earendil-works/pi-durable";
import { ARTIFACT_DRAFT_CHANNELS, type ArtifactDraft } from "../events/types.ts";
import { sanitizeDraftTitle, validateDraftMetadata } from "./store.ts";

export interface DraftArtifactSaveInput {
  readonly conversationId: ConversationId;
  readonly callId: string;
  readonly title: string;
  readonly body: string;
  readonly draft: ArtifactDraft;
}

export interface DeliveredDraft {
  readonly artifactId: string;
  readonly title: string;
  readonly body: string;
  readonly draft: ArtifactDraft;
}

export type DraftSender = (draft: DeliveredDraft) => Promise<void>;

export interface CreateDraftToolsOptions {
  readonly saveArtifact: (input: DraftArtifactSaveInput) => Promise<{ artifactId: string }>;
  readonly sendDraft?: DraftSender;
}

const MAX_DRAFT_BODY_CHARS = 16_000;

export function createDraftTools(options: CreateDraftToolsOptions) {
  const createDraftTool = defineTool({
    name: "create_draft",
    description:
      "Create a copyable draft artifact (reply draft, email, SMS/iMessage, PR/issue comment, or note) attached to this turn. Unharness renders a labeled draft card with one-tap hand-off for email/sms; Telegram delivers it as a standalone copyable message when enabled. Use this instead of embedding raw copy blocks in prose. Never sends messages automatically.",
    parameters: Type.Object(
      {
        title: Type.String({
          minLength: 1,
          maxLength: 60,
          description: "Short label for the draft (e.g. 'Email Alex', 'Text Sam', 'PR reply').",
        }),
        body: Type.String({
          minLength: 1,
          maxLength: MAX_DRAFT_BODY_CHARS,
          description: "Verbatim copyable draft body text.",
        }),
        channel: StringEnum(ARTIFACT_DRAFT_CHANNELS, {
          description: "Target hand-off channel: 'email', 'sms', or 'other'.",
        }),
        to: Type.Optional(
          Type.String({
            maxLength: 254,
            description:
              "Optional recipient email (for channel='email') or phone number (for channel='sms'). Omit if uncertain.",
          }),
        ),
        subject: Type.Optional(
          Type.String({
            maxLength: 200,
            description: "Optional subject line (used when channel='email').",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args, api) {
      const body = args.body.trim();
      if (!body) {
        return {
          isError: true,
          content: [{ type: "text", text: "Draft body must not be empty." }],
        };
      }

      const title = sanitizeDraftTitle(args.title) ?? "Draft";
      const draft = validateDraftMetadata({
        channel: args.channel,
        to: args.to,
        subject: args.subject,
      });

      const saved = await options.saveArtifact({
        conversationId: api.conversationId,
        callId: api.callId,
        title,
        body,
        draft,
      });

      if (options.sendDraft) {
        await options.sendDraft({
          artifactId: saved.artifactId,
          title,
          body,
          draft,
        });
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              artifact_id: saved.artifactId,
              title,
              draft,
            }),
          },
        ],
      };
    },
  });

  return [createDraftTool];
}
