import { describe, expect, it } from "bun:test";
import {
  gracefulRestart,
  LAUNCHD_EXIT_TIMEOUT_SECONDS,
  type LaunchctlResult,
  renderLaunchAgentPlist,
  SERVICE_LABEL,
} from "./service.ts";

describe("launchd service plist generator", () => {
  it("renders a valid KeepAlive/RunAtLoad plist invoking varlock directly with ExitTimeOut and private logs", () => {
    const xml = renderLaunchAgentPlist({
      repoRoot: "/Users/example/dev/agent",
      logDir: "/Users/example/dev/agent/.local/logs",
      miseBin: "/opt/homebrew/bin/mise",
      pathEnv: "/opt/homebrew/bin:/usr/bin:/bin",
    });
    expect(xml).toContain(`<string>${SERVICE_LABEL}</string>`);
    expect(xml).toContain("<string>varlock</string>\n    <string>run</string>");
    expect(xml).not.toContain("<string>task</string>\n    <string>start</string>");
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(xml).toContain(
      `<key>ExitTimeOut</key>\n  <integer>${LAUNCHD_EXIT_TIMEOUT_SECONDS}</integer>`,
    );
    expect(xml).toContain("<key>Umask</key>\n  <integer>63</integer>");
    expect(xml).toContain("/Users/example/dev/agent/.local/logs/agent.err.log");
  });

  it("prepends the native .app executable and sets AssociatedBundleIdentifiers when provided", () => {
    const xml = renderLaunchAgentPlist({
      repoRoot: "/Users/example/dev/agent",
      logDir: "/Users/example/dev/agent/.local/logs",
      miseBin: "/opt/homebrew/bin/mise",
      pathEnv: "/opt/homebrew/bin:/usr/bin:/bin",
      appExecutable: "/Users/example/Applications/Example Agent.app/Contents/MacOS/Example Agent",
      bundleId: SERVICE_LABEL,
    });
    expect(xml).toContain(
      `<key>AssociatedBundleIdentifiers</key>\n  <string>${SERVICE_LABEL}</string>`,
    );
    expect(xml).toContain(
      "<key>ProgramArguments</key>\n  <array>\n    <string>/Users/example/Applications/Example Agent.app/Contents/MacOS/Example Agent</string>\n    <string>/opt/homebrew/bin/mise</string>",
    );
  });
});

describe("gracefulRestart", () => {
  it("sends SIGTERM, waits for drain, kicks past ThrottleInterval without -k, and confirms new PID", async () => {
    const calls: string[][] = [];
    const printResponses: LaunchctlResult[] = [
      { code: 0, stdout: "state = running\npid = 101\n", stderr: "" },
      { code: 0, stdout: "state = running\npid = 101\n", stderr: "" },
      { code: 0, stdout: "state = waiting\nlast exit code = 0\n", stderr: "" },
      { code: 0, stdout: "state = running\npid = 202\n", stderr: "" },
    ];
    let nowMs = 0;
    const result = await gracefulRestart({
      serviceTarget: "gui/501/com.local.agent",
      domain: "gui/501",
      plist: "/tmp/com.local.agent.plist",
      plistExists: true,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      runLaunchctl: (args) => {
        calls.push(args);
        if (args[0] === "print") {
          return (
            printResponses.shift() ?? {
              code: 0,
              stdout: "state = running\npid = 202\n",
              stderr: "",
            }
          );
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(result).toEqual({ ok: true, oldPid: 101, newPid: 202, forced: false });
    expect(calls).toContainEqual(["kill", "SIGTERM", "gui/501/com.local.agent"]);
    expect(calls).toContainEqual(["kickstart", "gui/501/com.local.agent"]);
    expect(calls).not.toContainEqual(["kickstart", "-k", "gui/501/com.local.agent"]);
  });

  it("falls back to kickstart -k only if the old PID does not exit within drainTimeoutMs", async () => {
    const calls: string[][] = [];
    let forced = false;
    let nowMs = 0;
    const result = await gracefulRestart({
      serviceTarget: "gui/501/com.local.agent",
      domain: "gui/501",
      plist: "/tmp/com.local.agent.plist",
      plistExists: true,
      drainTimeoutMs: 500,
      pollIntervalMs: 250,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      runLaunchctl: (args) => {
        calls.push(args);
        if (args[0] === "kickstart" && args[1] === "-k") {
          forced = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "print") {
          return forced
            ? { code: 0, stdout: "state = running\npid = 303\n", stderr: "" }
            : { code: 0, stdout: "state = running\npid = 101\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(result).toEqual({ ok: true, oldPid: 101, newPid: 303, forced: true });
    expect(calls).toContainEqual(["kill", "SIGTERM", "gui/501/com.local.agent"]);
    expect(calls).toContainEqual(["kickstart", "-k", "gui/501/com.local.agent"]);
  });
});
