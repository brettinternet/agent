import type { ImageContent } from "@earendil-works/pi-ai";
import type { ApprovalRecord } from "../policy/gate.ts";
import type { QuestionRecord } from "../questions/store.ts";

export interface IncomingMessage {
  channel: string;
  requestId: string;
  senderId: string;
  chatId: string;
  text: string;
  images?: ImageContent[];
  receivedAt: number;
}

export interface ApprovalDecisionEvent {
  approvalId: string;
  decision: "approved" | "denied";
  actorId: string;
  chatId: string;
}

export interface ScheduleActionEvent {
  scheduleId: string;
  action: "pause" | "resume" | "run" | "delete";
  actorId: string;
  chatId: string;
}

export interface QuestionAnswerEvent {
  questionId: string;
  /** The tapped quick-reply button. */
  optionIndex?: number;
  /** A typed reply to a question prompt. */
  text?: string;
  /** Which member of a grouped question the prompt asked. */
  member?: number;
  actorId: string;
  chatId: string;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface SlashCommandReply {
  text: string;
  inlineKeyboard?: InlineKeyboardButton[][];
}

export interface SubmittedReply {
  entryId?: number;
  answerId?: string | number;
  /** The failed run a notice is about. */
  failureId?: number;
  text: string | null;
}

export interface SubmittedMessage {
  wait(): Promise<SubmittedReply | null>;
}

/** An answer to one member of a group, with the group to ask the next member of. */
export interface QuestionStep {
  outcome: string;
  next: QuestionRecord;
}

export interface ChannelHandlers {
  onMessage(message: IncomingMessage): Promise<string | SubmittedMessage | null>;
  onApprovalDecision(event: ApprovalDecisionEvent): Promise<string>;
  /** Returns the outcome to show, or null when typed text answers no open question. */
  onQuestionAnswer?(event: QuestionAnswerEvent): Promise<string | QuestionStep | null>;
  onScheduleAction?(event: ScheduleActionEvent): Promise<string>;
  onSlashCommand?(
    command: string,
    args: string,
    message: IncomingMessage,
  ): Promise<string | SlashCommandReply | null>;
}

export interface Channel {
  readonly name: string;
  start(handlers: ChannelHandlers): Promise<void>;
  stop(): Promise<void>;
  sendText(chatId: string, text: string): Promise<void>;
  sendApprovalPrompt(
    approval: ApprovalRecord,
    chatId?: string,
    options?: { pendingCount?: number },
  ): Promise<void>;
  sendQuestionPrompt?(question: QuestionRecord, chatId?: string): Promise<void>;
}
