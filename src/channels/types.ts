import type { ApprovalRecord } from "../policy/gate.ts";

export interface IncomingMessage {
  channel: string;
  requestId: string;
  senderId: string;
  chatId: string;
  text: string;
  receivedAt: number;
}

export interface ApprovalDecisionEvent {
  approvalId: string;
  decision: "approved" | "denied";
  actorId: string;
  chatId: string;
}

export interface ChannelHandlers {
  onMessage(message: IncomingMessage): Promise<string | null>;
  onApprovalDecision(event: ApprovalDecisionEvent): Promise<string>;
  onSlashCommand?(command: string, args: string, message: IncomingMessage): Promise<string | null>;
}

export interface Channel {
  readonly name: string;
  start(handlers: ChannelHandlers): Promise<void>;
  stop(): Promise<void>;
  sendText(chatId: string, text: string): Promise<void>;
  sendApprovalPrompt(approval: ApprovalRecord, chatId?: string): Promise<void>;
}
