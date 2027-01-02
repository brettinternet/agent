import type { Database } from "bun:sqlite";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Message,
  Model,
  Models,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
  type ConversationId,
  GenerationTask,
  hook,
  type ModelRef,
} from "@earendil-works/pi-durable";
import { type FallbackModel, formatModelChoiceLabel } from "./models.ts";
import { classifyProviderError } from "./provider-error.ts";
import { createFailedAssistantMessage, formatProviderLabel } from "./provider-wait.ts";
import { isBudgetExceededMessage } from "./telemetry/spend-guard.ts";

/** How often work tries a refusing provider again while a backup answers. */
const RETRY_INTERVAL_MS = 15 * 60_000;

export type ProviderOutageKind = "out_of_credits" | "key_rejected";

export interface ProviderOutage {
  readonly provider: string;
  readonly kind: ProviderOutageKind;
  readonly since: number;
}

export interface ProviderAlert {
  readonly state: "started" | "ended";
  readonly outage: ProviderOutage;
  /** The model that answers meanwhile. */
  readonly backup: Model<string> | null;
}

export type ProviderAlertHandler = (alert: ProviderAlert) => void | Promise<void>;

interface OutageRow {
  provider: string;
  kind: ProviderOutageKind;
  since: number;
  /** `AssistantMessage.timestamp` of the newest refused call: when that call started. */
  refused_at: number;
  ended: number;
  announced: number;
}

/**
 * Remembers which providers refuse every call (out of credits, key rejected), across restarts, by
 * watching the outcome of each model call. One row is one outage: it is announced once, and once
 * more when calls work again.
 *
 * Only a full agent run that gets its answer ends an outage: a chat reply, a schedule, reminder,
 * inbox, watch or deep worker run. Small calls (triage, titles, compaction) ask for little and can
 * still pass on a nearly empty account, so they end an outage only for a provider that no agent run
 * can use, which would otherwise never recover. A call that started before the last refusal proves
 * nothing.
 *
 * While a provider refuses, `withBackup` answers its calls with the first usable fallback on another
 * provider, and lets one agent run per `RETRY_INTERVAL_MS` try the refusing provider first.
 */
export class ProviderHealth {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly listeners = new Set<() => void>();
  private handler: ProviderAlertHandler | null = null;
  private models: Models | null = null;
  /** The conversation behind each agent run's request, by its last message. */
  private readonly runs = new WeakMap<Message, ConversationId>();
  /** Latest try of a refusing provider. A run that got through keeps it until its answer. */
  private readonly retries = new Map<string, { at: number; conversation?: ConversationId }>();
  /** Fallback providers that are not signed in or failed for good, so no message promises them. */
  private readonly unusable = new Set<string>();

  constructor(
    db: Database,
    private readonly chosenForRuns: (provider: string) => boolean,
    private readonly fallbacks: readonly FallbackModel[] = [],
    now: () => number = Date.now,
    log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  ) {
    this.db = db;
    this.now = now;
    this.log = log;
    db.exec(`CREATE TABLE IF NOT EXISTS provider_outages (
      provider TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      since INTEGER NOT NULL,
      refused_at INTEGER NOT NULL,
      ended INTEGER NOT NULL,
      announced INTEGER NOT NULL
    )`);
  }

  get(provider: string): ProviderOutage | null {
    const row = this.row(provider);
    return row && !row.ended ? { provider: row.provider, kind: row.kind, since: row.since } : null;
  }

  /** Called whenever an outage starts, changes kind, or ends. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Registers the one alert sender and hands it whatever was not announced yet. */
  onAlert(handler: ProviderAlertHandler): void {
    this.handler = handler;
    this.announce();
  }

  /** The model expected to answer calls for `ref`: the backup during an outage, else `ref`. */
  answeringModel(ref: ModelRef): ModelRef {
    const backup = this.get(ref.provider) && this.backupFor(ref.provider);
    return backup ? { provider: backup.provider, modelId: backup.id } : ref;
  }

  /** The first fallback on another provider that is not refusing calls. */
  backupFor(provider: string): Model<string> | null {
    const usable = this.backups(provider).find(
      ({ model }) => !this.get(model.provider) && !this.unusable.has(model.provider),
    );
    return usable?.model ?? null;
  }

  /** Recognizes agent runs among the calls, and ends an outage when one gets its answer. */
  createGenerationHook() {
    return hook(GenerationTask, {
      beforeRequest: ({ messages }, api) => {
        const last = messages.at(-1);
        if (last) this.runs.set(last, api.conversationId);
        return undefined;
      },
      afterResponse: (message) => {
        if (message.stopReason !== "stop" && message.stopReason !== "length") return;
        try {
          this.succeeded(message);
        } catch {
          // As below: bookkeeping must never fail the run.
        }
      },
    });
  }

  /** Watches every `streamSimple` and `completeSimple` call for refusals. */
  observe(inner: Models): Models {
    const record = (message: AssistantMessage) => {
      try {
        if (message.stopReason === "error") {
          if (isBudgetExceededMessage(message.errorMessage)) return;
          const kind = classifyProviderError(message.errorMessage);
          if (kind === "out_of_credits" || kind === "key_rejected") this.refused(message, kind);
        } else if (
          message.stopReason !== "aborted" &&
          this.get(message.provider) &&
          !this.usedByRuns(message.provider)
        ) {
          this.succeeded(message);
        }
      } catch {
        // Health bookkeeping must never fail a model call (e.g. database closing).
      }
    };
    return new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "streamSimple") {
          return (...args: Parameters<Models["streamSimple"]>) => {
            const stream = target.streamSimple(...args);
            void stream.result().then(record, () => {});
            return stream;
          };
        }
        if (prop === "completeSimple") {
          return async (...args: Parameters<Models["completeSimple"]>) => {
            const message = await target.completeSimple(...args);
            record(message);
            return message;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /**
   * Answers calls to a refusing provider with a backup, including the call that discovers the
   * outage. Nothing is repeated once a call has streamed content.
   */
  withBackup(inner: Models): Models {
    this.models = inner;
    for (const provider of new Set(this.fallbacks.map((fallback) => fallback.provider))) {
      void inner.checkAuth(provider).then(
        (auth) => this.setUsable(provider, auth !== undefined),
        () => {},
      );
    }
    const hasBackup = (model: Model<string>) => this.backups(model.provider).length > 0;
    const streamSimple = (
      model: Model<string>,
      context: Context,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream => {
      if (!hasBackup(model)) return inner.streamSimple(model, context, options);
      const outer = new AssistantMessageEventStream();
      this.answer(inner, model, context, options, outer).catch((error) => {
        const text = error instanceof Error ? error.message : String(error);
        const failed = createFailedAssistantMessage(model, "error", text, this.now());
        outer.push({ type: "error", reason: "error", error: failed });
      });
      return outer;
    };
    return new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "streamSimple") return streamSimple;
        if (prop === "completeSimple") {
          return (...args: Parameters<typeof streamSimple>) =>
            hasBackup(args[0]) ? streamSimple(...args).result() : inner.completeSimple(...args);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  private async answer(
    inner: Models,
    model: Model<string>,
    context: Context,
    options: SimpleStreamOptions | undefined,
    outer: AssistantMessageEventStream,
  ): Promise<void> {
    const last = context.messages.at(-1);
    const conversation = last && this.runs.get(last);

    /** Forwards the answer, or returns the error of a call that streamed nothing. */
    const attempt = async (target: Model<string>, targetOptions?: SimpleStreamOptions) => {
      const stream = inner.streamSimple(target, context, targetOptions);
      let start: AssistantMessageEvent | null = null;
      let streamed = false;
      for await (const event of stream) {
        if (event.type === "start") {
          start = event;
          continue;
        }
        if (event.type === "error" && !streamed) {
          await stream.result(); // `observe` has recorded a refusal by then.
          return event;
        }
        if (start) outer.push(start);
        start = null;
        streamed = true;
        outer.push(event);
      }
      outer.end(await stream.result());
      return null;
    };

    // When nobody answers, the error of the requested model is the one to report.
    let failure: Extract<AssistantMessageEvent, { type: "error" }> | null = null;
    if (this.mayCall(model.provider, conversation)) {
      failure = await attempt(model, options);
      if (!failure) return;
      if (failure.reason === "aborted" || !this.get(model.provider)) {
        outer.push(failure);
        return;
      }
      this.retryFailed(model.provider);
    }
    for (const backup of this.backups(model.provider)) {
      const { provider } = backup.model;
      if (!this.mayCall(provider, conversation)) continue;
      const error = await attempt(
        backup.model,
        backupOptions(backup, options, conversation !== undefined),
      );
      if (!error) {
        this.setUsable(provider, true);
        return;
      }
      const refused = this.get(provider) !== null;
      // A missing sign-in or unknown model is no reason to stop here; an overflow is, as the run
      // then compacts and asks again, and so is anything that waiting can solve.
      const unusable =
        classifyProviderError(error.error.errorMessage) === "other" &&
        !isContextOverflow(error.error);
      if (error.reason === "aborted" || !(refused || unusable)) {
        outer.push(error);
        return;
      }
      if (refused) this.retryFailed(provider);
      else this.setUsable(provider, false);
    }
    failure ??= await attempt(model, options);
    if (failure) outer.push(failure);
  }

  private setUsable(provider: string, usable: boolean): void {
    if (this.unusable.has(provider) !== usable) return;
    if (usable) this.unusable.delete(provider);
    else this.unusable.add(provider);
    for (const listener of this.listeners) listener();
  }

  private backups(provider: string) {
    return this.fallbacks.flatMap((fallback) => {
      if (fallback.provider === provider) return [];
      const model = this.models?.getModel(fallback.provider, fallback.modelId);
      return model ? [{ ...fallback, model }] : [];
    });
  }

  /** Whether a call may go to this provider now; for a refusing one this claims the retry. */
  private mayCall(provider: string, conversation: ConversationId | undefined): boolean {
    const row = this.row(provider);
    if (!row || row.ended) return true;
    const retry = this.retries.get(provider);
    if (conversation === undefined) {
      if (this.usedByRuns(provider)) return false;
    } else if (retry?.conversation === conversation) {
      return true;
    }
    const now = this.now();
    if (now - Math.max(row.refused_at, retry?.at ?? 0) < RETRY_INTERVAL_MS) return false;
    this.retries.set(provider, { at: now, conversation });
    return true;
  }

  private retryFailed(provider: string): void {
    const retry = this.retries.get(provider);
    if (retry) this.retries.set(provider, { at: retry.at });
  }

  /** Runs also use a fallback's provider while it stands in for theirs. */
  private usedByRuns(provider: string): boolean {
    if (this.chosenForRuns(provider)) return true;
    if (!this.fallbacks.some((fallback) => fallback.provider === provider)) return false;
    const others = this.db
      .prepare("SELECT provider FROM provider_outages WHERE ended = 0 AND provider <> ?")
      .all(provider) as Array<{ provider: string }>;
    return others.some((other) => this.chosenForRuns(other.provider));
  }

  private row(provider: string): OutageRow | null {
    return this.db
      .prepare("SELECT * FROM provider_outages WHERE provider = ?")
      .get(provider) as OutageRow | null;
  }

  private refused(message: AssistantMessage, kind: ProviderOutageKind): void {
    const { provider, timestamp } = message;
    const row = this.row(provider);
    if (row && !row.ended) {
      this.db
        .prepare("UPDATE provider_outages SET kind = ?, refused_at = ? WHERE provider = ?")
        .run(kind, Math.max(row.refused_at, timestamp), provider);
      if (row.kind !== kind) this.changed();
      return;
    }
    // A recovery nobody heard about yet means the old outage never ended for the user.
    this.db
      .prepare("INSERT OR REPLACE INTO provider_outages VALUES (?, ?, ?, ?, 0, ?)")
      .run(provider, kind, row?.since ?? this.now(), timestamp, row ? 1 : 0);
    const cause = kind === "out_of_credits" ? "out of credits" : "API key rejected";
    this.log(`provider-outage: ${formatProviderLabel(provider)} refuses model calls (${cause})`);
    this.changed();
  }

  private succeeded({ provider, timestamp }: AssistantMessage): void {
    const row = this.row(provider);
    if (!row || row.ended || timestamp < row.refused_at) return;
    this.retries.delete(provider);
    if (row.announced) {
      this.db
        .prepare("UPDATE provider_outages SET ended = 1, announced = 0 WHERE provider = ?")
        .run(provider);
    } else {
      this.db.prepare("DELETE FROM provider_outages WHERE provider = ?").run(provider);
    }
    this.log(`provider-outage: ${formatProviderLabel(provider)} model calls work again`);
    this.changed();
  }

  private changed(): void {
    this.announce();
    for (const listener of this.listeners) listener();
  }

  /** Marks before sending, so a restart never repeats an alert. */
  private announce(): void {
    const handler = this.handler;
    if (!handler) return;
    const pending = this.db
      .prepare("SELECT * FROM provider_outages WHERE announced = 0")
      .all() as OutageRow[];
    for (const row of pending) {
      this.db
        .prepare(
          row.ended
            ? "DELETE FROM provider_outages WHERE provider = ?"
            : "UPDATE provider_outages SET announced = 1 WHERE provider = ?",
        )
        .run(row.provider);
      const alert: ProviderAlert = {
        state: row.ended ? "ended" : "started",
        outage: { provider: row.provider, kind: row.kind, since: row.since },
        backup: this.backupFor(row.provider),
      };
      void Promise.resolve()
        .then(() => handler(alert))
        .catch(() => {});
    }
  }
}

function backupOptions(
  backup: FallbackModel & { readonly model: Model<string> },
  options: SimpleStreamOptions | undefined,
  isRun: boolean,
): SimpleStreamOptions {
  const { model } = backup;
  // Small calls leave room for a short answer only, so the backup must not think more than they ask.
  const asked = (isRun ? backup.thinkingLevel : undefined) ?? options?.reasoning ?? "off";
  const level = asked === "off" ? "off" : clampThinkingLevel(model, asked);
  const caps = [options?.maxTokens, backup.maxTokens].filter((cap) => cap !== undefined);
  if (caps.length > 0 && model.maxTokens > 0) caps.push(model.maxTokens);
  return {
    ...options,
    reasoning: level === "off" ? undefined : level,
    maxTokens: caps.length > 0 ? Math.min(...caps) : undefined,
  };
}

/** What the session shows in the app while the outage lasts. */
export function outageSessionError(outage: ProviderOutage, backup: Model<string> | null) {
  const provider = formatProviderLabel(outage.provider);
  const credits = outage.kind === "out_of_credits";
  const fix = credits
    ? `Add credits to your ${provider} account`
    : `Check the ${provider} API key or sign-in`;
  return {
    kind: credits ? ("quota_exceeded" as const) : ("auth_required" as const),
    message: credits ? `${provider} is out of credits.` : `${provider} rejected the API key.`,
    hint: backup
      ? `${formatBackup(backup)} answers in the meantime. ${fix} to switch back.`
      : `${fix} to resume work.`,
    recoverable: true,
    updated_at: new Date(outage.since).toISOString(),
  };
}

function formatBackup(model: Model<string>): string {
  const label = formatModelChoiceLabel({ provider: model.provider, modelId: model.id }, model);
  return `${label} on ${formatProviderLabel(model.provider)}`;
}

export function formatProviderAlert(alert: ProviderAlert): { title: string; body: string } {
  const provider = formatProviderLabel(alert.outage.provider);
  if (alert.state === "ended") {
    return { title: `${provider} works again`, body: `${provider} accepts model calls again.` };
  }
  const { message, hint } = outageSessionError(alert.outage, alert.backup);
  const title = message.slice(0, -1);
  if (alert.backup) return { title, body: `${message} ${hint}` };
  return {
    title,
    body: `${message} Replies and other work that needs this model are stopped. Reminders still arrive as plain text, urgent events are still delivered, and automations without a model keep running. ${hint}`,
  };
}
