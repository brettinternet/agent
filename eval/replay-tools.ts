import type { ToolCall } from "@earendil-works/pi-ai";
import type { CompactionEntryFixture, RecordedToolResult } from "./schema.ts";

export interface ReplayToolInvocation {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly arguments: Record<string, unknown>;
  readonly matched: boolean;
  readonly isError: boolean;
  readonly resultText: string;
}

function argsSubsetMatch(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): boolean {
  for (const [key, expectedVal] of Object.entries(expected)) {
    const actualVal = actual[key];
    if (typeof expectedVal === "string" && typeof actualVal === "string") {
      if (!actualVal.toLowerCase().includes(expectedVal.toLowerCase())) {
        return false;
      }
      continue;
    }
    if (JSON.stringify(actualVal) !== JSON.stringify(expectedVal)) {
      return false;
    }
  }
  return true;
}

function formatEntryForHistoryRead(entry: CompactionEntryFixture): string {
  const parts: string[] = [];
  for (const msg of entry.model) {
    if (msg.role === "user") {
      parts.push(`User: ${msg.content}`);
    } else if (msg.role === "assistant") {
      const text = msg.content
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .join("\n")
        .trim();
      if (text) parts.push(`Assistant: ${text}`);
    } else if (msg.role === "toolResult") {
      parts.push(`Tool (${msg.toolName}): ${msg.content}`);
    }
  }
  return `Entry #${entry.id} (${entry.kind}):\n${parts.join("\n")}`;
}

/**
 * Strict offline replay tool layer for eval execution.
 * Serves recorded tool results (and in-memory `history_read` for compaction-recall)
 * without ever touching the network, filesystem, or host tools.
 */
export class ReplayToolLayer {
  private readonly recorded: readonly RecordedToolResult[];
  private readonly usedIndices = new Set<number>();
  private readonly entriesById = new Map<number, CompactionEntryFixture>();
  private readonly invocations: ReplayToolInvocation[] = [];

  constructor(
    recordedToolResults: readonly RecordedToolResult[],
    entries?: readonly CompactionEntryFixture[],
  ) {
    this.recorded = recordedToolResults;
    if (entries) {
      for (const entry of entries) {
        this.entriesById.set(entry.id, entry);
      }
    }
  }

  execute(call: ToolCall): ReplayToolInvocation {
    const args =
      call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
        ? (call.arguments as Record<string, unknown>)
        : {};

    if (call.name === "history_read" && this.entriesById.size > 0) {
      const rawId = args.entry_id;
      const entryId = typeof rawId === "number" ? rawId : Number(rawId);
      const entry = Number.isInteger(entryId) ? this.entriesById.get(entryId) : undefined;
      const inv: ReplayToolInvocation = entry
        ? {
            toolName: call.name,
            toolCallId: call.id,
            arguments: args,
            matched: true,
            isError: false,
            resultText: formatEntryForHistoryRead(entry),
          }
        : {
            toolName: call.name,
            toolCallId: call.id,
            arguments: args,
            matched: false,
            isError: true,
            resultText: `Entry #${String(rawId)} not found in replay transcript.`,
          };
      this.invocations.push(inv);
      return inv;
    }

    // 1. Prefer an unused recorded result matching both toolName and argsMatch.
    let matchIdx = -1;
    for (let i = 0; i < this.recorded.length; i++) {
      if (this.usedIndices.has(i)) continue;
      const candidate = this.recorded[i];
      if (!candidate || candidate.toolName !== call.name) continue;
      if (candidate.argsMatch && argsSubsetMatch(args, candidate.argsMatch)) {
        matchIdx = i;
        break;
      }
    }

    // 2. Otherwise prefer the next unused recorded result for toolName with no argsMatch (or any).
    if (matchIdx === -1) {
      for (let i = 0; i < this.recorded.length; i++) {
        if (this.usedIndices.has(i)) continue;
        const candidate = this.recorded[i];
        if (!candidate || candidate.toolName !== call.name) continue;
        if (!candidate.argsMatch) {
          matchIdx = i;
          break;
        }
      }
    }

    // 3. Fallback: any recorded result for toolName (even if already used).
    if (matchIdx === -1) {
      for (let i = 0; i < this.recorded.length; i++) {
        const candidate = this.recorded[i];
        if (candidate?.toolName === call.name) {
          matchIdx = i;
          break;
        }
      }
    }

    if (matchIdx !== -1) {
      this.usedIndices.add(matchIdx);
      const rec = this.recorded[matchIdx] as RecordedToolResult;
      const inv: ReplayToolInvocation = {
        toolName: call.name,
        toolCallId: call.id,
        arguments: args,
        matched: true,
        isError: rec.isError ?? false,
        resultText: rec.resultText,
      };
      this.invocations.push(inv);
      return inv;
    }

    const unmatched: ReplayToolInvocation = {
      toolName: call.name,
      toolCallId: call.id,
      arguments: args,
      matched: false,
      isError: true,
      resultText: `Replay tool layer: no recorded result for "${call.name}"; host and network tools are disabled during eval replay.`,
    };
    this.invocations.push(unmatched);
    return unmatched;
  }

  getInvocations(): readonly ReplayToolInvocation[] {
    return this.invocations;
  }

  getCalledToolNames(): string[] {
    return this.invocations.map((inv) => inv.toolName);
  }
}
