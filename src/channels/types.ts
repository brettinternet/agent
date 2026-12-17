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
  optionIndex: number;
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
  text: string | null;
}

export interface SubmittedMessage {
  wait(): Promise<SubmittedReply | null>;
}

export interface ChannelHandlers {
  onMessage(message: IncomingMessage): Promise<string | SubmittedMessage | null>;
  onApprovalDecision(event: ApprovalDecisionEvent): Promise<string>;
  onQuestionAnswer?(event: QuestionAnswerEvent): Promise<string>;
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
