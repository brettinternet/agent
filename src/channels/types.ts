import type { ImageContent } from "@earendil-works/pi-ai";
import type { ApprovalRecord } from "../policy/gate.ts";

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
  onSlashCommand?(command: string, args: string, message: IncomingMessage): Promise<string | null>;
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
}
