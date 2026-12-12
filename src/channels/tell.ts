import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { AgentConfig } from "../config.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";

export type TellLevel = "low" | "normal" | "high" | "urgent";

export interface TellAlertOptions {
  title?: string;
  level?: TellLevel;
  body: string;
}

/**
 * Outbound proactive notification bridge delegating to `../tell` (`tell notify`).
 * Keeps notification routing, presence-aware desktop cascades, and redaction in Tell.
 */
export class TellNotifier {
  private readonly enabled: boolean;
  private readonly defaultLevel: TellLevel;
  private readonly runner: CommandRunner;

  constructor(config: AgentConfig["channels"]["tell"], runner: CommandRunner = bunCommandRunner) {
    this.enabled = config.enabled;
    this.defaultLevel = config.default_level;
    this.runner = runner;
  }

  async notify(options: TellAlertOptions): Promise<{ delivered: boolean; reason?: string }> {
    if (!this.enabled) return { delivered: false, reason: "tell disabled" };
    const body = options.body.trim().slice(0, 1000);
    if (!body) return { delivered: false, reason: "empty message" };

    const argv = ["tell", "notify", "--level", options.level ?? this.defaultLevel];
    if (options.title?.trim()) {
      argv.push("--title", options.title.trim().slice(0, 100));
    }
    argv.push("-");

    try {
      const result = await this.runner.exec(argv, { stdin: body, timeoutMs: 10_000 });
      if (result.exitCode === 0) return { delivered: true };
      return { delivered: false, reason: `tell exited ${result.exitCode}` };
    } catch {
      return { delivered: false, reason: "tell unavailable" };
    }
  }
}

export function createTellTools(notifier: TellNotifier) {
  const sendAlert = defineTool({
    name: "tell_notify",
    description:
      "Send a proactive alert notification to the operator via Tell (respects Tell's configured desktop/Pushover/cascade routing). Use sparingly for important or time-sensitive alerts.",
    parameters: Type.Object(
      {
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
        body: Type.String({ minLength: 1, maxLength: 1000 }),
        level: Type.Optional(
          Type.Union([
            Type.Literal("low"),
            Type.Literal("normal"),
            Type.Literal("high"),
            Type.Literal("urgent"),
          ]),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const result = await notifier.notify({
        title: args.title,
        body: args.body,
        level: args.level,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  });

  return [sendAlert];
}
