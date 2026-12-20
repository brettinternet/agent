import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { Conversation, ToolRegistration } from "@earendil-works/pi-durable";
import { CARD_ARTIFACT_MIME_TYPE } from "@unharness/protocol";
import {
  type ArtifactStore,
  MAX_INLINE_PREVIEW_BYTES,
  truncateUtf8Bytes,
} from "../artifacts/store.ts";
import { formatDirectApprovalOutput } from "../direct-tool-format.ts";
import type { SessionEventBus } from "../events/bus.ts";
import { DEFAULT_SESSION_ID, type MessagePart } from "../events/types.ts";
import type { ApprovalRecord, PolicyEvalContext, PolicyGate } from "../policy/gate.ts";
import type { ContentLabel } from "../policy/labels.ts";

export interface ResolveApprovalResult {
  ok: boolean;
  message: string;
  reply?: string | null;
}

export interface ResolveAllApprovalsResult {
  ok: boolean;
  count: number;
  message: string;
  reply?: string | null;
  resolvedIds: string[];
}

export function extractToolResultText(result: {
  content?: ReadonlyArray<{ type: string; text?: string }>;
}): string {
  return (result.content ?? [])
    .filter(
      (part): part is { type: "text"; text: string } =>
        part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n");
}

export interface DirectToolExecutorDeps {
  readonly policy: Pick<
    PolicyGate,
    | "evaluate"
    | "consumeApproved"
    | "getConversationLabels"
    | "getToolLabel"
    | "recordContextLabel"
    | "resolve"
    | "listPending"
    | "get"
  >;
  readonly events: Pick<SessionEventBus, "emitDurable">;
  readonly artifacts: Pick<ArtifactStore, "put">;
  readonly toolsByName: ReadonlyMap<string, ToolRegistration>;
  readonly getConversation: (sessionId: string) => Conversation;
  readonly getSessionArtifactLabels: (sessionId: string, extra?: ContentLabel) => ContentLabel;
  readonly askForFallbackTool: (
    requestId: string,
    prompt: string,
    sessionId: string,
  ) => Promise<string | null>;
  readonly onApprovalResolved?: (sessionId: string) => Promise<void>;
  readonly now: () => number;
}

export interface DirectToolExecutor {
  executeApproved(resolved: ApprovalRecord): Promise<ResolveApprovalResult>;
  resolveApproval(id: string, decision: "approved" | "denied"): Promise<ResolveApprovalResult>;
  resolveAllApprovals(
    decision: "approved" | "denied",
    sessionId?: string,
  ): Promise<ResolveAllApprovalsResult>;
}

export function createDirectToolExecutor(deps: DirectToolExecutorDeps): DirectToolExecutor {
  async function executeApproved(resolved: ApprovalRecord): Promise<ResolveApprovalResult> {
    const id = resolved.id;
    const targetSessionId = resolved.sessionId || DEFAULT_SESSION_ID;
    const targetConv = deps.getConversation(targetSessionId);
    const tool = deps.toolsByName.get(resolved.toolName);
    if (!tool) {
      return {
        ok: false,
        message: `Approved ${id}, but tool ${resolved.toolName} is not registered on this host.`,
      };
    }

    // Execute standalone tools directly in host code (zero LLM round-trips) while still
    // enforcing schema validation, deny policy, single-use SHA-256 grant consumption,
    // and durable passive transcript logging.
    if (tool.execute.length <= 1) {
      let parsedArgs: Record<string, unknown>;
      try {
        const parsed = JSON.parse(resolved.argsJson) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("Approval arguments must be a JSON object");
        }
        parsedArgs = parsed as Record<string, unknown>;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { ok: false, message: `Invalid stored arguments for ${id}: ${msg}` };
      }

      const evalContext: PolicyEvalContext = {
        contextLabels: deps.policy.getConversationLabels(targetConv.id),
        conversationId: String(targetConv.id),
        runMode: "interactive",
      };
      const policyCheck = deps.policy.evaluate(resolved.toolName, parsedArgs, evalContext, {
        sessionId: targetSessionId,
      });
      if (policyCheck.tier === "deny") {
        return { ok: false, message: policyCheck.reason };
      }

      let validatedArgs: unknown;
      try {
        const prepared = tool.prepareArguments ? tool.prepareArguments(parsedArgs) : parsedArgs;
        validatedArgs = validateToolArguments(tool, {
          type: "toolCall",
          id: resolved.id,
          name: tool.name,
          arguments: prepared as never,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { ok: false, message: `Validation failed for ${id}: ${msg}` };
      }

      const consumed = deps.policy.consumeApproved(
        resolved.toolName,
        parsedArgs,
        deps.now(),
        targetSessionId,
      );
      if (!consumed) {
        return {
          ok: false,
          message: `Approval ${id} could not be consumed (expired or already used).`,
        };
      }

      deps.events.emitDurable(
        {
          type: "tool.started",
          toolCallId: resolved.id,
          name: resolved.toolName,
          label: resolved.summary,
          argsPreview:
            resolved.argsJson.length > 240
              ? `${resolved.argsJson.slice(0, 239)}…`
              : resolved.argsJson,
          approvalId: resolved.id,
        },
        targetSessionId,
      );
      try {
        const result = await tool.execute(
          validatedArgs as never,
          { conversationId: targetConv.id, sessionId: targetSessionId } as never,
          context,
        );
        const toolErrored = Boolean(
          typeof result === "object" &&
            result !== null &&
            (result as { isError?: unknown }).isError === true,
        );
        const rawOutput = extractToolResultText(result);
        const formatted = formatDirectApprovalOutput(
          resolved.toolName,
          resolved.summary,
          rawOutput,
        );
        const reply = formatted.reply;
        const messageId = `msg_appr_${resolved.id}`;
        const messageParts: MessagePart[] = [{ type: "text", text: reply }];
        let artifactId: string | undefined;

        const approvedToolLabel = deps.policy.getToolLabel(
          resolved.toolName,
          parsedArgs,
          rawOutput,
        );
        deps.policy.recordContextLabel(
          targetConv.id,
          approvedToolLabel.label,
          approvedToolLabel.sourceTag,
        );
        const approvedArtLabels = deps.getSessionArtifactLabels(
          targetSessionId,
          approvedToolLabel.label,
        );
        if (formatted.mode === "card") {
          try {
            const cardInlinePreview =
              Buffer.byteLength(formatted.cardJson, "utf8") <= MAX_INLINE_PREVIEW_BYTES
                ? formatted.cardJson
                : null;
            const cardRecord = await deps.artifacts.put({
              sessionId: targetSessionId,
              kind: "card",
              title: formatted.cardTitle,
              mimeType: CARD_ARTIFACT_MIME_TYPE,
              data: formatted.cardJson,
              inlinePreview: cardInlinePreview,
              integrity: approvedArtLabels.integrity,
              confidentiality: approvedArtLabels.confidentiality,
            });
            artifactId = cardRecord.id;
            deps.events.emitDurable(
              {
                type: "artifact.created",
                artifactId: cardRecord.id,
                messageId,
                toolCallId: resolved.id,
                kind: cardRecord.kind,
                title: cardRecord.title,
                mimeType: cardRecord.mimeType,
                byteSize: cardRecord.sizeBytes,
                etag: cardRecord.etag,
                ...(cardRecord.inlinePreview !== null
                  ? { inlinePreview: cardRecord.inlinePreview }
                  : {}),
              },
              targetSessionId,
            );
            messageParts.push({ type: "artifact", artifactId: cardRecord.id });
          } catch {
            // Do not block approved tool completion if artifact persistence fails.
          }

          if (Buffer.byteLength(formatted.rawJsonText, "utf8") > MAX_INLINE_PREVIEW_BYTES) {
            try {
              const rawTitle = formatted.provenance?.host
                ? `${resolved.toolName} raw output (${formatted.provenance.host})`
                : `${resolved.toolName} raw output`;
              const rawRecord = await deps.artifacts.put({
                sessionId: targetSessionId,
                kind: "json",
                title: rawTitle,
                mimeType: "application/json; charset=utf-8",
                data: formatted.rawJsonText,
                inlinePreview: formatted.rawJsonText,
                integrity: approvedArtLabels.integrity,
                confidentiality: approvedArtLabels.confidentiality,
              });
              artifactId = rawRecord.id;
              deps.events.emitDurable(
                {
                  type: "artifact.created",
                  artifactId: rawRecord.id,
                  toolCallId: resolved.id,
                  kind: rawRecord.kind,
                  title: rawRecord.title,
                  mimeType: rawRecord.mimeType,
                  byteSize: rawRecord.sizeBytes,
                  etag: rawRecord.etag,
                  ...(rawRecord.inlinePreview !== null
                    ? { inlinePreview: rawRecord.inlinePreview }
                    : {}),
                },
                targetSessionId,
              );
            } catch {
              // Do not block approved tool completion if artifact persistence fails.
            }
          }
        } else if (formatted.mode === "json_artifact") {
          try {
            const jsonRecord = await deps.artifacts.put({
              sessionId: targetSessionId,
              kind: "json",
              title: formatted.artifactTitle,
              mimeType: "application/json; charset=utf-8",
              data: formatted.rawJsonText,
              inlinePreview: formatted.rawJsonText,
              integrity: approvedArtLabels.integrity,
              confidentiality: approvedArtLabels.confidentiality,
            });
            artifactId = jsonRecord.id;
            deps.events.emitDurable(
              {
                type: "artifact.created",
                artifactId: jsonRecord.id,
                messageId,
                toolCallId: resolved.id,
                kind: jsonRecord.kind,
                title: jsonRecord.title,
                mimeType: jsonRecord.mimeType,
                byteSize: jsonRecord.sizeBytes,
                etag: jsonRecord.etag,
                ...(jsonRecord.inlinePreview !== null
                  ? { inlinePreview: jsonRecord.inlinePreview }
                  : {}),
              },
              targetSessionId,
            );
            messageParts.push({ type: "artifact", artifactId: jsonRecord.id });
          } catch {
            // Do not block approved tool completion if artifact persistence fails.
          }
        } else if (Buffer.byteLength(rawOutput, "utf8") > MAX_INLINE_PREVIEW_BYTES) {
          try {
            const isJson =
              formatted.mode === "formatted_text" && formatted.rawJsonText !== undefined;
            const data = isJson ? formatted.rawJsonText : rawOutput;
            const record = await deps.artifacts.put({
              sessionId: targetSessionId,
              kind: isJson ? "json" : "text",
              title: formatted.provenance?.host
                ? `${resolved.toolName} output (${formatted.provenance.host})`
                : `${resolved.toolName} output`,
              mimeType: isJson ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
              data,
              inlinePreview: data,
              integrity: approvedArtLabels.integrity,
              confidentiality: approvedArtLabels.confidentiality,
            });
            artifactId = record.id;
            deps.events.emitDurable(
              {
                type: "artifact.created",
                artifactId: record.id,
                toolCallId: resolved.id,
                kind: record.kind,
                title: record.title,
                mimeType: record.mimeType,
                byteSize: record.sizeBytes,
                etag: record.etag,
                ...(record.inlinePreview !== null ? { inlinePreview: record.inlinePreview } : {}),
              },
              targetSessionId,
            );
          } catch {
            // Do not block approved tool completion if artifact persistence fails.
          }
        }
        deps.events.emitDurable(
          {
            type: "tool.completed",
            toolCallId: resolved.id,
            name: resolved.toolName,
            status: toolErrored ? "error" : "ok",
            summary: truncateUtf8Bytes(reply, MAX_INLINE_PREVIEW_BYTES),
            approvalId: resolved.id,
            ...(artifactId ? { artifactId } : {}),
          },
          targetSessionId,
        );
        deps.events.emitDurable(
          {
            type: "message.created",
            messageId,
            role: "assistant",
            origin: "user",
            parts: messageParts,
          },
          targetSessionId,
        );
        const passiveBody = rawOutput.length > 2000 ? `${rawOutput.slice(0, 1999)}…` : rawOutput;
        await targetConv.submit(
          {
            type: "write",
            requestId: `approval-result:${resolved.id}`,
            entry: {
              kind: "agent.approval_result",
              model: [
                {
                  role: "user",
                  content: `[Operator approved and host executed ${resolved.id} (${resolved.toolName}): ${resolved.summary} — result already delivered to user]\n${passiveBody || "(empty result)"}`,
                  timestamp: deps.now(),
                },
              ],
            },
          },
          context,
        );
        return {
          ok: !toolErrored,
          message: toolErrored
            ? `Approved ${id} (${resolved.toolName}), but execution halted with an error.`
            : `Approved ${id} (${resolved.toolName}).`,
          reply,
        };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        deps.events.emitDurable(
          {
            type: "tool.completed",
            toolCallId: resolved.id,
            name: resolved.toolName,
            status: "error",
            summary: truncateUtf8Bytes(errMsg, MAX_INLINE_PREVIEW_BYTES),
            approvalId: resolved.id,
          },
          targetSessionId,
        );
        await targetConv
          .submit(
            {
              type: "write",
              requestId: `approval-result:${resolved.id}`,
              entry: {
                kind: "agent.approval_result",
                model: [
                  {
                    role: "user",
                    content: `[Operator approved ${resolved.id} (${resolved.toolName}), but direct host execution failed: ${errMsg}]`,
                    timestamp: deps.now(),
                  },
                ],
              },
            },
            context,
          )
          .catch(() => {});
        return {
          ok: false,
          message: `Approved ${id} (${resolved.toolName}), but execution failed: ${errMsg}`,
          reply: `Failed (${resolved.toolName}): ${errMsg}`,
        };
      }
    }

    // Fallback for tools requiring Harness ToolExecutionApi (e.g. reminder/deep/history tasks).
    const reply = await deps.askForFallbackTool(
      `approval:${id}`,
      `Operator approved ${id}: ${resolved.toolName} with exact arguments ${resolved.argsJson}. Execute that exact tool call now and report the result briefly.`,
      targetSessionId,
    );
    return {
      ok: true,
      message: `Approved ${id} (${resolved.toolName}).`,
      reply,
    };
  }

  async function resolveApproval(
    id: string,
    decision: "approved" | "denied",
  ): Promise<ResolveApprovalResult> {
    const resolved = deps.policy.resolve(id, decision);
    if (!resolved) {
      return { ok: false, message: `Approval ${id} is not pending or has expired.` };
    }
    const targetSessionId = resolved.sessionId || DEFAULT_SESSION_ID;
    deps.events.emitDurable(
      {
        type: "approval.resolved",
        sessionId: targetSessionId,
        approvalId: resolved.id,
        decision,
        resolvedAt: resolved.resolvedAt ?? deps.now(),
      },
      targetSessionId,
    );
    await deps.onApprovalResolved?.(targetSessionId).catch(() => {});
    if (decision === "denied") {
      return { ok: true, message: `Denied ${id} (${resolved.toolName}).` };
    }
    return executeApproved(resolved);
  }

  async function resolveAllApprovals(
    decision: "approved" | "denied",
    sessionId?: string,
  ): Promise<ResolveAllApprovalsResult> {
    const pending = deps.policy.listPending(deps.now(), sessionId);
    if (pending.length === 0) {
      return { ok: false, count: 0, message: "No pending approvals.", resolvedIds: [] };
    }
    const resolvedIds: string[] = [];
    const replyLines: string[] = [];
    let succeeded = 0;
    let failed = 0;
    for (const item of pending) {
      const res = await resolveApproval(item.id, decision);
      if (res.ok) {
        succeeded += 1;
        resolvedIds.push(item.id);
      } else {
        failed += 1;
        // Still track as resolved if it was approved and attempted (consumed/denied).
        if (deps.policy.get(item.id)?.status !== "pending") {
          resolvedIds.push(item.id);
        }
      }
      if (decision === "approved") {
        replyLines.push(`- ${res.reply ?? res.message}`);
      }
    }
    if (decision === "denied") {
      return {
        ok: failed === 0,
        count: resolvedIds.length,
        message: `Denied ${resolvedIds.length} approval${resolvedIds.length === 1 ? "" : "s"}.`,
        resolvedIds,
      };
    }
    const message =
      failed === 0
        ? `Approved and ran ${succeeded} approval${succeeded === 1 ? "" : "s"}.`
        : `Approved ${pending.length} approvals (${succeeded} succeeded, ${failed} failed).`;
    return {
      ok: failed === 0,
      count: resolvedIds.length,
      message,
      reply: replyLines.length > 0 ? replyLines.join("\n") : null,
      resolvedIds,
    };
  }

  return {
    executeApproved,
    resolveApproval,
    resolveAllApprovals,
  };
}
