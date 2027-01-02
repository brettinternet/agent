import type { Database } from "bun:sqlite";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import { GenerationTask, hook } from "@earendil-works/pi-durable";
import { classifyProviderError } from "./provider-error.ts";
import { formatProviderLabel } from "./provider-wait.ts";
import { isBudgetExceededMessage } from "./telemetry/spend-guard.ts";

export type ProviderOutageKind = "out_of_credits" | "key_rejected";

export interface ProviderOutage {
  readonly provider: string;
  readonly kind: ProviderOutageKind;
  readonly since: number;
}

export interface ProviderAlert {
  readonly state: "started" | "ended";
  readonly outage: ProviderOutage;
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
 */
export class ProviderHealth {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly listeners = new Set<() => void>();
  private handler: ProviderAlertHandler | null = null;

  constructor(
    db: Database,
    private readonly usedByRuns: (provider: string) => boolean,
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

  /** Ends an outage when an agent run gets its answer. */
  createGenerationHook() {
    return hook(GenerationTask, {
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
      };
      void Promise.resolve()
        .then(() => handler(alert))
        .catch(() => {});
    }
  }
}

/** What the session shows in the app while the outage lasts. */
export function outageSessionError(outage: ProviderOutage) {
  const provider = formatProviderLabel(outage.provider);
  const credits = outage.kind === "out_of_credits";
  return {
    kind: credits ? ("quota_exceeded" as const) : ("auth_required" as const),
    message: credits ? `${provider} is out of credits.` : `${provider} rejected the API key.`,
    hint: credits
      ? `Add credits to your ${provider} account to resume work.`
      : `Check the ${provider} API key or sign-in to resume work.`,
    recoverable: true,
    updated_at: new Date(outage.since).toISOString(),
  };
}

export function formatProviderAlert(alert: ProviderAlert): { title: string; body: string } {
  const provider = formatProviderLabel(alert.outage.provider);
  if (alert.state === "ended") {
    return { title: `${provider} works again`, body: `${provider} accepts model calls again.` };
  }
  const { message, hint } = outageSessionError(alert.outage);
  return {
    title: message.slice(0, -1),
    body: `${message} Replies and other work that needs this model are stopped. Reminders still arrive as plain text, urgent events are still delivered, and automations without a model keep running. ${hint}`,
  };
}
