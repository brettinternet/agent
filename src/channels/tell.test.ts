import { describe, expect, it } from "bun:test";
import { AgentConfigSchema } from "../config.ts";
import type { CommandExecOptions, CommandResult, CommandRunner } from "../macos/runner.ts";
import {
  createTellTools,
  normalizeTellLevel,
  TellNotifier,
  validatePushoverTag,
  validateTellUrl,
} from "./tell.ts";

interface RecordedCall {
  argv: readonly string[];
  options: CommandExecOptions | undefined;
}

function createFakeRunner(
  handler: (argv: readonly string[], options?: CommandExecOptions) => Promise<CommandResult>,
): { runner: CommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    runner: {
      async exec(argv, options) {
        calls.push({ argv, options });
        return handler(argv, options);
      },
    },
  };
}

describe("Tell level config & normalization", () => {
  it("accepts low|normal|high|critical and normalizes legacy urgent to critical", () => {
    for (const level of ["low", "normal", "high", "critical"] as const) {
      const cfg = AgentConfigSchema.parse({ channels: { tell: { default_level: level } } });
      expect(cfg.channels.tell.default_level).toBe(level);
    }

    const legacy = AgentConfigSchema.parse({ channels: { tell: { default_level: "urgent" } } });
    expect(legacy.channels.tell.default_level).toBe("critical");
    expect(normalizeTellLevel("urgent")).toBe("critical");
  });

  it("rejects unknown Tell levels in config", () => {
    expect(() =>
      AgentConfigSchema.parse({ channels: { tell: { default_level: "emergency" } } }),
    ).toThrow();
  });
});

describe("TellNotifier.notify", () => {
  it("constructs argv with --json, rich options, normalized level, and stdin body", async () => {
    const { runner, calls } = createFakeRunner(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        schema_version: 1,
        outcome: "accepted",
        route: "pushover",
        receipt: "rcpt_abc123",
      }),
      stderr: "",
    }));

    const notifier = new TellNotifier({ enabled: true, default_level: "normal" }, runner);
    const res = await notifier.notify({
      title: "Build failed",
      body: "<copy>Check CI logs</copy>",
      level: "urgent",
      type: "failure",
      url: "https://example.com/builds/42",
      pushover_tag: "inc-0123_abc.1",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual([
      "tell",
      "--json",
      "notify",
      "--level",
      "critical",
      "--title",
      "Build failed",
      "--type",
      "failure",
      "--url",
      "https://example.com/builds/42",
      "--pushover-tag",
      "inc-0123_abc.1",
      "-",
    ]);
    expect(calls[0]?.options?.stdin).toBe("Check CI logs");
    expect(calls[0]?.options?.timeoutMs).toBe(10_000);
    expect(res).toEqual({
      delivered: true,
      outcome: "accepted",
      route: "pushover",
      receipt: "rcpt_abc123",
    });
  });

  it("extracts receipt metadata from attempts array when not at top level", async () => {
    const { runner } = createFakeRunner(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        schema_version: 1,
        outcome: "accepted",
        route: "pushover",
        attempts: [
          { label: "desktop", route: "desktop", outcome: "skipped", reason: "away" },
          {
            label: "pushover",
            route: "pushover",
            outcome: "accepted",
            receipt: "rcpt_attempt_99",
          },
        ],
      }),
      stderr: "",
    }));

    const notifier = new TellNotifier({ enabled: true, default_level: "high" }, runner);
    const res = await notifier.notify({ body: "Escalated alert" });

    expect(res).toEqual({
      delivered: true,
      outcome: "accepted",
      route: "pushover",
      receipt: "rcpt_attempt_99",
    });
  });

  it("handles exit code 5 as uncertain delivery while preserving receipt metadata", async () => {
    const { runner } = createFakeRunner(async () => ({
      exitCode: 5,
      stdout: JSON.stringify({
        outcome: "uncertain",
        route: "pushover",
        receipt: "rcpt_maybe_5",
        reason: "provider timed out after request",
      }),
      stderr: "",
    }));

    const notifier = new TellNotifier({ enabled: true, default_level: "critical" }, runner);
    const res = await notifier.notify({ body: "Disk full" });

    expect(res).toEqual({
      delivered: false,
      outcome: "uncertain",
      route: "pushover",
      receipt: "rcpt_maybe_5",
      reason: "provider timed out after request",
    });
  });

  it("handles non-zero exit codes with non-JSON stdout and runner exceptions", async () => {
    const { runner: failRunner } = createFakeRunner(async () => ({
      exitCode: 2,
      stdout: "not json",
      stderr: "bad config",
    }));
    const failNotifier = new TellNotifier({ enabled: true, default_level: "normal" }, failRunner);
    expect(await failNotifier.notify({ body: "Hello" })).toEqual({
      delivered: false,
      reason: "tell exited 2",
    });

    const { runner: throwRunner } = createFakeRunner(async () => {
      throw new Error("ENOENT");
    });
    const throwNotifier = new TellNotifier({ enabled: true, default_level: "normal" }, throwRunner);
    expect(await throwNotifier.notify({ body: "Hello" })).toEqual({
      delivered: false,
      reason: "tell unavailable",
    });
  });

  it("rejects unsafe URLs without invoking tell", async () => {
    const { runner, calls } = createFakeRunner(async () => ({
      exitCode: 0,
      stdout: "{}",
      stderr: "",
    }));
    const notifier = new TellNotifier({ enabled: true, default_level: "normal" }, runner);

    const badUrls = [
      "",
      "   ",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>hi</h1>",
      "ftp://example.com/file",
      "https://example.com/a\nb",
      "https://example.com/has space",
      `https://example.com/${"a".repeat(1025)}`,
    ];

    for (const url of badUrls) {
      expect(validateTellUrl(url)).toBeNull();
      const res = await notifier.notify({ body: "Alert", url });
      expect(res.delivered).toBe(false);
      expect(res.reason).toContain("invalid url");
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects unsafe pushover_tag values without invoking tell", async () => {
    const { runner, calls } = createFakeRunner(async () => ({
      exitCode: 0,
      stdout: "{}",
      stderr: "",
    }));
    const notifier = new TellNotifier({ enabled: true, default_level: "normal" }, runner);

    const badTags = [
      "",
      "has space",
      "bad;rm -rf",
      "bad/slash",
      "--flag-injection",
      "-short",
      "a".repeat(65),
    ];

    for (const tag of badTags) {
      expect(validatePushoverTag(tag)).toBeNull();
      const res = await notifier.notify({ body: "Alert", pushover_tag: tag });
      expect(res.delivered).toBe(false);
      expect(res.reason).toContain("invalid pushover_tag");
    }
    expect(calls).toHaveLength(0);
  });

  it("returns disabled without invoking tell when disabled", async () => {
    const { runner, calls } = createFakeRunner(async () => ({
      exitCode: 0,
      stdout: "{}",
      stderr: "",
    }));
    const notifier = new TellNotifier({ enabled: false, default_level: "normal" }, runner);
    expect(await notifier.notify({ body: "Hello" })).toEqual({
      delivered: false,
      reason: "tell disabled",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("TellNotifier.cancelPushoverTag", () => {
  it("invokes tell pushover cancel --tag <tag> via argv with bounded timeout", async () => {
    const { runner, calls } = createFakeRunner(async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
    }));
    const notifier = new TellNotifier({ enabled: true, default_level: "normal" }, runner);

    const res = await notifier.cancelPushoverTag("inc-0123abcd");
    expect(res).toEqual({ cancelled: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(["tell", "pushover", "cancel", "--tag", "inc-0123abcd"]);
    expect(calls[0]?.options?.timeoutMs).toBe(10_000);
  });

  it("rejects invalid tags without invoking tell", async () => {
    const { runner, calls } = createFakeRunner(async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
    }));
    const notifier = new TellNotifier({ enabled: true, default_level: "normal" }, runner);

    for (const tag of ["", "--help", "bad tag", "a;b", "x".repeat(65)]) {
      const res = await notifier.cancelPushoverTag(tag);
      expect(res.cancelled).toBe(false);
      expect(res.reason).toContain("invalid pushover_tag");
    }
    expect(calls).toHaveLength(0);
  });

  it("reports non-zero exit, runner errors, and disabled state", async () => {
    const { runner: failRunner } = createFakeRunner(async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "error",
    }));
    const failNotifier = new TellNotifier({ enabled: true, default_level: "normal" }, failRunner);
    expect(await failNotifier.cancelPushoverTag("inc-1")).toEqual({
      cancelled: false,
      reason: "tell exited 1",
    });

    const { runner: throwRunner } = createFakeRunner(async () => {
      throw new Error("spawn failed");
    });
    const throwNotifier = new TellNotifier({ enabled: true, default_level: "normal" }, throwRunner);
    expect(await throwNotifier.cancelPushoverTag("inc-1")).toEqual({
      cancelled: false,
      reason: "tell unavailable",
    });

    const disabled = new TellNotifier({ enabled: false, default_level: "normal" }, failRunner);
    expect(await disabled.cancelPushoverTag("inc-1")).toEqual({
      cancelled: false,
      reason: "tell disabled",
    });
  });
});

describe("createTellTools", () => {
  it("exposes tell_notify and tell_cancel_alert wired to TellNotifier", async () => {
    const { runner, calls } = createFakeRunner(async (argv) => {
      if (argv[2] === "notify") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            outcome: "accepted",
            route: "pushover",
            receipt: "rcpt_tool_1",
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const notifier = new TellNotifier({ enabled: true, default_level: "normal" }, runner);
    const [notifyTool, cancelTool] = createTellTools(notifier);
    expect(notifyTool.name).toBe("tell_notify");
    expect(cancelTool.name).toBe("tell_cancel_alert");

    const notifyOut = await notifyTool.execute(
      {
        title: "Incident",
        body: "Service degraded",
        level: "critical",
        type: "warning",
        url: "https://example.com/incidents/7",
        pushover_tag: "inc-7",
      },
      {} as never,
      {} as never,
    );
    const notifyPart = notifyOut.content?.[0];
    const notifyText = notifyPart?.type === "text" ? notifyPart.text : "";
    expect(JSON.parse(notifyText)).toEqual({
      delivered: true,
      outcome: "accepted",
      route: "pushover",
      receipt: "rcpt_tool_1",
    });

    const cancelOut = await cancelTool.execute({ pushover_tag: "inc-7" }, {} as never, {} as never);
    const cancelPart = cancelOut.content?.[0];
    const cancelText = cancelPart?.type === "text" ? cancelPart.text : "";
    expect(JSON.parse(cancelText)).toEqual({ cancelled: true });

    expect(calls).toHaveLength(2);
    expect(calls[1]?.argv).toEqual(["tell", "pushover", "cancel", "--tag", "inc-7"]);
  });
});
