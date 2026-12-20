import {
  type CodemodeCall,
  type CodemodeError,
  type CodemodeJsonSchema,
  type CodemodeOutputItem,
  CodemodeSandbox,
  CodemodeSourceError,
  type CodemodeStoreWrites,
  type CodemodeTool,
  parseCodemodeSource,
} from "@earendil-works/pi-codemode";
import type { PolicyEvalContext, PolicyGate } from "../policy/gate.ts";
import { hasEgressSink, hasMutationSink } from "../policy/labels.ts";

export const DEFAULT_MAX_CODEMODE_WORKERS = 4;
export const DEFAULT_CODEMODE_TIMEOUT_MS = 15_000;
export const MAX_CODEMODE_TIMEOUT_MS = 60_000;
export const DEFAULT_CODEMODE_MEMORY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CODEMODE_MAX_OUTPUT_CHARS = 32_000;
export const DEFAULT_CODEMODE_MAX_TOOL_CALLS = 25;
export const DEFAULT_CODEMODE_MAX_TOOL_RESULT_CHARS = 16_000;

/**
 * Meta/control-flow tools that must never be bound into read-only codemode scripts
 * even if their base policy tier is `allow`.
 */
export const NON_READONLY_META_TOOLS: ReadonlySet<string> = new Set([
  "query_tools",
  "enable_tools",
  "propose_plan",
  "ask_user",
  "run_deep_task",
  "create_draft",
  "create_handoff",
  "send_visual",
]);

export class WorkerPoolExhaustedError extends Error {
  readonly maxWorkers: number;
  readonly activeWorkers: number;

  constructor(maxWorkers: number, activeWorkers: number) {
    super(
      `Codemode worker pool exhausted (${activeWorkers}/${maxWorkers} workers active). Retry after an active script finishes.`,
    );
    this.name = "WorkerPoolExhaustedError";
    this.maxWorkers = maxWorkers;
    this.activeWorkers = activeWorkers;
  }
}

/**
 * Bounded admission pool for `@earendil-works/pi-codemode` worker threads.
 * Passed to `CodemodeSandbox({ acquireWorker: () => pool.acquire() })` so
 * concurrency slots remain occupied until each Bun worker actually exits.
 */
export class WorkerAdmissionPool {
  readonly maxWorkers: number;
  private active = 0;
  private acquired = 0;

  constructor(maxWorkers = DEFAULT_MAX_CODEMODE_WORKERS) {
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1) {
      throw new RangeError(`maxWorkers must be a positive integer, got ${maxWorkers}`);
    }
    this.maxWorkers = maxWorkers;
  }

  get activeWorkers(): number {
    return this.active;
  }

  get totalAcquired(): number {
    return this.acquired;
  }

  acquire(): () => void {
    if (this.active >= this.maxWorkers) {
      throw new WorkerPoolExhaustedError(this.maxWorkers, this.active);
    }
    this.active += 1;
    this.acquired += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }
}

/** Shared process-wide worker admission pool reused across codemode sandboxes. */
export const DEFAULT_CODEMODE_WORKER_POOL = new WorkerAdmissionPool(DEFAULT_MAX_CODEMODE_WORKERS);

export interface CodemodeBindableTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: CodemodeJsonSchema;
  execute(
    args: Record<string, unknown>,
    context: { readonly signal: AbortSignal },
  ): Promise<unknown> | unknown;
}

export interface BindReadOnlyCodemodeToolsOptions {
  readonly tools: readonly CodemodeBindableTool[];
  readonly policy: PolicyGate;
  readonly evalContext?: PolicyEvalContext;
  readonly excludeTools?: ReadonlySet<string>;
  readonly maxToolCalls?: number;
  readonly maxToolResultChars?: number;
  readonly onToolInvoked?: (toolName: string, args: Record<string, unknown>) => void;
}

export interface BoundReadOnlyCodemodeTools {
  readonly boundTools: CodemodeTool[];
  readonly boundToolNames: readonly string[];
  readonly excludedToolNames: readonly string[];
}

export interface Tier1ReadOnlyCheck {
  readonly allowed: boolean;
  readonly reason?: string;
}

/**
 * Checks whether `toolName` with `args` is strictly Tier-1 read-only under `policy`:
 * - Not a meta/control-flow tool
 * - `policy.evaluate(...)` returns `{ tier: "allow" }`
 * - `policy.getToolLabel(...)` has neither `mutation` nor `egress` sink (fail-closed)
 */
export function checkTier1ReadOnlyTool(
  policy: PolicyGate,
  toolName: string,
  args: Record<string, unknown> = {},
  evalContext?: PolicyEvalContext,
): Tier1ReadOnlyCheck {
  if (NON_READONLY_META_TOOLS.has(toolName)) {
    return {
      allowed: false,
      reason: `Tool "${toolName}" is a control/meta tool and cannot be bound into read-only codemode.`,
    };
  }
  const decision = policy.evaluate(toolName, args, evalContext);
  if (decision.tier !== "allow") {
    return {
      allowed: false,
      reason:
        decision.tier === "deny"
          ? decision.reason
          : `Tool "${toolName}" requires Tier-2 approval and cannot run inside codemode.`,
    };
  }
  const { label } = policy.getToolLabel(toolName, args);
  if (hasMutationSink(label)) {
    return {
      allowed: false,
      reason: `Tool "${toolName}" is labeled as a mutation sink and cannot run inside codemode.`,
    };
  }
  if (hasEgressSink(label)) {
    return {
      allowed: false,
      reason: `Tool "${toolName}" is labeled as an egress sink and cannot run inside codemode.`,
    };
  }
  return { allowed: true };
}

function normalizeScriptArgs(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Tool arguments must be a plain JSON object.");
  }
  return raw as Record<string, unknown>;
}

function boundToolReturnValue(value: unknown, maxChars: number): unknown {
  if (typeof value === "string") {
    if (value.length <= maxChars) return value;
    return `${value.slice(0, maxChars)}\n[... truncated ${value.length - maxChars} chars]`;
  }
  if (value === undefined || value === null) return value;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || serialized.length <= maxChars) {
      return value;
    }
    return `${serialized.slice(0, maxChars)}\n[... truncated ${serialized.length - maxChars} chars]`;
  } catch {
    const text = String(value);
    return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n[... truncated]`;
  }
}

/**
 * Filters `options.tools` to ONLY Tier-1 read-only non-sink tools verified by `PolicyGate`,
 * and wraps every bound tool with call-time PolicyGate + label re-verification and a
 * per-script tool-call cap. Reusable as the Script kernel primitive for BL-70.
 */
export function bindReadOnlyCodemodeTools(
  options: BindReadOnlyCodemodeToolsOptions,
): BoundReadOnlyCodemodeTools {
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_CODEMODE_MAX_TOOL_CALLS;
  const maxToolResultChars = options.maxToolResultChars ?? DEFAULT_CODEMODE_MAX_TOOL_RESULT_CHARS;
  const boundTools: CodemodeTool[] = [];
  const boundToolNames: string[] = [];
  const excludedToolNames: string[] = [];

  // Shared per-binding invocation counter (each execution binds fresh tools or passes a fresh call).
  let callCount = 0;

  for (const tool of options.tools) {
    if (options.excludeTools?.has(tool.name)) {
      excludedToolNames.push(tool.name);
      continue;
    }
    const staticCheck = checkTier1ReadOnlyTool(options.policy, tool.name, {}, options.evalContext);
    if (!staticCheck.allowed) {
      excludedToolNames.push(tool.name);
      continue;
    }

    boundToolNames.push(tool.name);
    boundTools.push({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
      async execute(rawArgs, context) {
        if (callCount >= maxToolCalls) {
          throw new Error(
            `Codemode script exceeded maximum tool call limit (${maxToolCalls} calls).`,
          );
        }
        const args = normalizeScriptArgs(rawArgs);
        const runtimeCheck = checkTier1ReadOnlyTool(
          options.policy,
          tool.name,
          args,
          options.evalContext,
        );
        if (!runtimeCheck.allowed) {
          throw new Error(runtimeCheck.reason ?? `Policy denied tool "${tool.name}" in codemode.`);
        }
        callCount += 1;
        options.onToolInvoked?.(tool.name, args);
        const result = await tool.execute(args, { signal: context.signal });
        return boundToolReturnValue(result, maxToolResultChars);
      },
    });
  }

  return { boundTools, boundToolNames, excludedToolNames };
}

export interface RunCodemodeScriptOptions {
  readonly timeoutMs?: number;
  readonly memoryLimitBytes?: number;
  readonly maxOutputChars?: number;
  readonly workerPool?: WorkerAdmissionPool;
  readonly signal?: AbortSignal;
  readonly store?: Record<string, unknown>;
  readonly globals?: readonly CodemodeTool[];
}

export interface CodemodeScriptRunResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly output: readonly CodemodeOutputItem[];
  readonly outputText: string;
  readonly truncated: boolean;
  readonly calls: readonly CodemodeCall[];
  readonly durationMs: number;
  readonly error?: CodemodeError;
  readonly storeWrites?: CodemodeStoreWrites;
}

function formatBoundedOutput(
  output: readonly CodemodeOutputItem[],
  value: unknown,
  ok: boolean,
  error: CodemodeError | undefined,
  maxOutputChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const sections: string[] = [];

  for (const item of output) {
    if (item.type === "text") {
      sections.push(item.text);
    } else {
      sections.push(`[image:${item.mimeType}:${item.data.length}b]`);
    }
  }

  if (ok && value !== undefined) {
    let renderedValue: string;
    if (typeof value === "string") {
      renderedValue = value;
    } else {
      try {
        renderedValue = JSON.stringify(value, null, 2);
      } catch {
        renderedValue = String(value);
      }
    }
    sections.push(renderedValue);
  } else if (!ok && error) {
    const errPrefix = error.name ? `${error.name}: ` : `${error.kind} error: `;
    sections.push(`${errPrefix}${error.message}`);
  }

  const joined = sections.join("\n").trim();
  if (joined.length <= maxOutputChars) {
    return { text: joined, truncated: false };
  }
  const suffix = `\n[... output truncated at ${maxOutputChars} chars]`;
  const keep = Math.max(0, maxOutputChars - suffix.length);
  return {
    text: `${joined.slice(0, keep)}${suffix}`,
    truncated: true,
  };
}

/**
 * Executes a model-written JavaScript program in `@earendil-works/pi-codemode`'s
 * QuickJS-in-WASM worker thread, enforcing `WorkerAdmissionPool` concurrency,
 * bounded execution time, bounded VM heap memory, and bounded output.
 */
export async function runCodemodeScript(
  code: string,
  tools: readonly CodemodeTool[],
  options: RunCodemodeScriptOptions = {},
): Promise<CodemodeScriptRunResult> {
  const startedAt = performance.now();
  const maxTimeoutMs = Math.min(
    MAX_CODEMODE_TIMEOUT_MS,
    Math.max(50, options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS),
  );
  const memoryLimitBytes = options.memoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_BYTES;
  let maxOutputChars = Math.max(256, options.maxOutputChars ?? DEFAULT_CODEMODE_MAX_OUTPUT_CHARS);
  let effectiveTimeoutMs = maxTimeoutMs;
  let executableCode = code;

  // Support optional `// @options:` header while never allowing a script to raise host caps.
  try {
    const parsed = parseCodemodeSource(code);
    executableCode = parsed.code;
    if (parsed.options.timeoutMs !== undefined) {
      effectiveTimeoutMs = Math.min(maxTimeoutMs, Math.max(50, parsed.options.timeoutMs));
    }
    if (parsed.options.maxOutputTokens !== undefined) {
      // Conservative 4 chars/token upper bound, clamped to host maxOutputChars.
      maxOutputChars = Math.min(maxOutputChars, Math.max(256, parsed.options.maxOutputTokens * 4));
    }
  } catch (err) {
    if (err instanceof CodemodeSourceError) {
      const error: CodemodeError = {
        kind: "script",
        name: "CodemodeSourceError",
        message: err.message,
      };
      const bounded = formatBoundedOutput([], undefined, false, error, maxOutputChars);
      return {
        ok: false,
        output: [],
        outputText: bounded.text,
        truncated: bounded.truncated,
        calls: [],
        durationMs: performance.now() - startedAt,
        error,
      };
    }
    throw err;
  }

  const workerPool = options.workerPool ?? DEFAULT_CODEMODE_WORKER_POOL;
  const sandbox = new CodemodeSandbox({
    tools: [...tools],
    ...(options.globals && options.globals.length > 0 ? { globals: [...options.globals] } : {}),
    timeoutMs: effectiveTimeoutMs,
    memoryLimitBytes,
    acquireWorker: () => workerPool.acquire(),
  });

  try {
    const result = await sandbox.execute(executableCode, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.store ? { store: options.store } : {}),
    });
    const durationMs = performance.now() - startedAt;
    if (result.ok) {
      const bounded = formatBoundedOutput(
        result.output,
        result.value,
        true,
        undefined,
        maxOutputChars,
      );
      return {
        ok: true,
        value: result.value,
        output: result.output,
        outputText: bounded.text,
        truncated: bounded.truncated,
        calls: result.calls,
        durationMs,
        storeWrites: result.storeWrites,
      };
    }
    const bounded = formatBoundedOutput(
      result.output,
      undefined,
      false,
      result.error,
      maxOutputChars,
    );
    return {
      ok: false,
      output: result.output,
      outputText: bounded.text,
      truncated: bounded.truncated,
      calls: result.calls,
      durationMs,
      error: result.error,
    };
  } catch (err) {
    const durationMs = performance.now() - startedAt;
    const error: CodemodeError = {
      kind: "sandbox",
      name: err instanceof Error ? err.name : "Error",
      message: err instanceof Error ? err.message : String(err),
    };
    const bounded = formatBoundedOutput([], undefined, false, error, maxOutputChars);
    return {
      ok: false,
      output: [],
      outputText: bounded.text,
      truncated: bounded.truncated,
      calls: [],
      durationMs,
      error,
    };
  } finally {
    await sandbox.close();
  }
}
