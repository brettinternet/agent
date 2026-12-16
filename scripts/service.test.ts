import { describe, expect, it } from "bun:test";
import {
  DEFAULT_LINUX_BRIDGE_GROUPS,
  detectInstalledMode,
  gracefulRestart,
  LAUNCHD_EXIT_TIMEOUT_SECONDS,
  type LaunchctlResult,
  parseServiceInstallArgs,
  parseSystemctlShowStatus,
  renderLaunchAgentPlist,
  renderSystemdBridgeUnit,
  SERVICE_LABEL,
  SYSTEMD_BRIDGE_UNIT,
  systemdUnitPath,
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
    expect(detectInstalledMode(xml)).toBe("daemon");
  });

  it("renders bridge mode preserving the signed .app TCC identity and passing socket/group/inbox args", () => {
    const xml = renderLaunchAgentPlist({
      repoRoot: "/Users/example/dev/agent",
      logDir: "/Users/example/dev/agent/.local/logs",
      miseBin: "/opt/homebrew/bin/mise",
      pathEnv: "/opt/homebrew/bin:/usr/bin:/bin",
      appExecutable: "/Users/example/Applications/Example Agent.app/Contents/MacOS/Example Agent",
      bundleId: SERVICE_LABEL,
      mode: "bridge",
      bridge: {
        socketPath: "/Users/example/dev/agent/.state/host-mcp-bridge.sock",
        groups: ["macos", "herdr", "repos"],
        stateDbPath: "/Users/example/dev/agent/.state/host-mcp-bridge.sqlite",
        allowTools: ["host_time", "git_inspect"],
        inboxUrl: "https://agent.example.ts.net",
        watchHerdr: true,
      },
    });
    expect(xml).toContain(`<key>Label</key>\n  <string>${SERVICE_LABEL}</string>`);
    expect(xml).toContain(
      `<key>AssociatedBundleIdentifiers</key>\n  <string>${SERVICE_LABEL}</string>`,
    );
    expect(xml).toContain(
      "<string>/Users/example/Applications/Example Agent.app/Contents/MacOS/Example Agent</string>",
    );
    expect(xml).toContain("<string>varlock</string>\n    <string>run</string>");
    expect(xml).toContain("<string>scripts/host-mcp-bridge.ts</string>");
    expect(xml).toContain(
      "<string>--listen-socket</string>\n    <string>/Users/example/dev/agent/.state/host-mcp-bridge.sock</string>",
    );
    expect(xml).toContain("<string>--groups</string>\n    <string>macos,herdr,repos</string>");
    expect(xml).toContain(
      "<string>--state-db</string>\n    <string>/Users/example/dev/agent/.state/host-mcp-bridge.sqlite</string>",
    );
    expect(xml).toContain(
      "<string>--allow-tools</string>\n    <string>host_time,git_inspect</string>",
    );
    expect(xml).toContain(
      "<string>--inbox-url</string>\n    <string>https://agent.example.ts.net</string>",
    );
    expect(xml).toContain("<string>--watch-herdr</string>");
    expect(xml).not.toContain("<string>src/main.ts</string>");
    expect(detectInstalledMode(xml)).toBe("bridge");

    expect(() =>
      renderLaunchAgentPlist({
        repoRoot: "/Users/example/dev/agent",
        logDir: "/Users/example/dev/agent/.local/logs",
        miseBin: "/opt/homebrew/bin/mise",
        pathEnv: "/opt/homebrew/bin:/usr/bin:/bin",
        mode: "bridge",
        bridge: { socketPath: "/Users/example/dev/agent/.state/bridge.sock", groups: [] },
      }),
    ).toThrow(/at least one allowlisted tool group/);
  });

  it("parses service install CLI flags for daemon and bridge modes", () => {
    expect(parseServiceInstallArgs([], {}).mode).toBe("daemon");
    const parsed = parseServiceInstallArgs(
      [
        "--mode",
        "bridge",
        "--groups",
        "macos,repos",
        "--socket",
        "/Users/example/dev/agent/.state/bridge.sock",
        "--inbox-url",
        "https://agent.example.ts.net",
      ],
      {},
    );
    expect(parsed).toEqual({
      mode: "bridge",
      socketPath: "/Users/example/dev/agent/.state/bridge.sock",
      groups: ["macos", "repos"],
      allowTools: null,
      stateDbPath: null,
      inboxUrl: "https://agent.example.ts.net",
      watchHerdr: false,
    });
    expect(() => parseServiceInstallArgs(["--mode", "invalid"], {})).toThrow(/Invalid --mode/);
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

describe("Linux systemd user unit for Host MCP Bridge", () => {
  it("renders a hardened systemd user unit with UMask=0077, varlock, herdr,repos, and Agent Inbox forwarding", () => {
    expect(DEFAULT_LINUX_BRIDGE_GROUPS).toEqual(["herdr", "repos"]);
    expect(systemdUnitPath("/home/example")).toBe(
      `/home/example/.config/systemd/user/${SYSTEMD_BRIDGE_UNIT}`,
    );
    expect(systemdUnitPath("/home/example", "/srv/xdg-config")).toBe(
      `/srv/xdg-config/systemd/user/${SYSTEMD_BRIDGE_UNIT}`,
    );

    const unit = renderSystemdBridgeUnit({
      repoRoot: "/home/example/dev/agent",
      miseBin: "/home/example/.local/bin/mise",
      pathEnv: "/home/example/.local/bin:/usr/local/bin:/usr/bin:/bin",
      homeDir: "/home/example",
      bridge: {
        socketPath: "/home/example/dev/agent/.state/host-mcp-bridge.sock",
        groups: ["herdr", "repos"],
        stateDbPath: "/home/example/dev/agent/.state/host-mcp-bridge.sqlite",
        inboxUrl: "http://127.0.0.1:8766",
        watchHerdr: true,
      },
    });

    expect(unit).toContain("[Unit]\nDescription=Agent Host MCP Bridge");
    expect(unit).toContain("UMask=0077");
    expect(unit).toContain("KillSignal=SIGTERM");
    expect(unit).toContain(`TimeoutStopSec=${LAUNCHD_EXIT_TIMEOUT_SECONDS}`);
    expect(unit).toContain("NoNewPrivileges=true");
    expect(unit).toContain("PrivateTmp=true");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain(
      "ExecStart=/home/example/.local/bin/mise exec varlock -- varlock run -p /home/example/dev/agent/.env.schema -p /home/example/dev/agent/.env.local -- /home/example/.local/bin/mise exec -- bun scripts/host-mcp-bridge.ts --listen-socket /home/example/dev/agent/.state/host-mcp-bridge.sock --groups herdr,repos --root /home/example/dev/agent --state-db /home/example/dev/agent/.state/host-mcp-bridge.sqlite --inbox-url http://127.0.0.1:8766 --watch-herdr",
    );
    expect(unit).toContain("WantedBy=default.target");

    // Escapes whitespace and `%` specifiers cleanly and rejects control characters.
    const spaced = renderSystemdBridgeUnit({
      repoRoot: "/home/example/my%agent dir",
      miseBin: "/usr/local/bin/mise",
      pathEnv: "/usr/bin:/bin",
      homeDir: "/home/example",
      bridge: {
        socketPath: "/run/user/1000/agent bridge.sock",
        groups: ["herdr"],
      },
    });
    expect(spaced).toContain("WorkingDirectory=/home/example/my%%agent dir");
    expect(spaced).toContain('"/run/user/1000/agent bridge.sock"');

    // Fails closed on empty groups, empty socket path, or newline injection.
    expect(() =>
      renderSystemdBridgeUnit({
        repoRoot: "/home/example/dev/agent",
        miseBin: "/usr/local/bin/mise",
        pathEnv: "/usr/bin:/bin",
        bridge: { socketPath: "/tmp/b.sock", groups: [] },
      }),
    ).toThrow(/at least one allowlisted tool group/);
    expect(() =>
      renderSystemdBridgeUnit({
        repoRoot: "/home/example/dev/agent",
        miseBin: "/usr/local/bin/mise",
        pathEnv: "/usr/bin:/bin",
        bridge: { socketPath: "  ", groups: ["herdr"] },
      }),
    ).toThrow(/socketPath/);
    expect(() =>
      renderSystemdBridgeUnit({
        repoRoot: "/home/example/dev/agent\nExecStartPost=/bin/evil",
        miseBin: "/usr/local/bin/mise",
        pathEnv: "/usr/bin:/bin",
        bridge: { socketPath: "/tmp/b.sock", groups: ["herdr"] },
      }),
    ).toThrow(/control characters/);
  });

  it("parses systemctl --user show output for running and inactive states", () => {
    expect(
      parseSystemctlShowStatus({
        code: 0,
        stdout: [
          "LoadState=loaded",
          "ActiveState=active",
          "SubState=running",
          "MainPID=4242",
          "Result=success",
        ].join("\n"),
        stderr: "",
      }),
    ).toEqual({
      loaded: true,
      active: true,
      running: true,
      pid: 4242,
      result: "success",
    });

    expect(
      parseSystemctlShowStatus({
        code: 0,
        stdout: [
          "LoadState=not-found",
          "ActiveState=inactive",
          "SubState=dead",
          "MainPID=0",
          "Result=success",
        ].join("\n"),
        stderr: "",
      }),
    ).toEqual({
      loaded: false,
      active: false,
      running: false,
      pid: null,
      result: "success",
    });

    expect(parseSystemctlShowStatus({ code: 1, stdout: "", stderr: "Failed to connect" })).toEqual({
      loaded: false,
      active: false,
      running: false,
      pid: null,
      result: null,
    });
  });
});
