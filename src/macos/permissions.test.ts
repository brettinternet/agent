import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildMacosPermissionTargets,
  PERMISSIONS_SERVICE_LABEL,
  renderPermissionsLaunchAgentPlist,
  runMacosPermissionProbes,
} from "./permissions.ts";
import type { CommandRunner } from "./runner.ts";

describe("macOS permission warm-up", () => {
  it("selects only enabled macOS integrations by default and all when includeAll is set", () => {
    const cfg = {
      app_name: "Personal Agent",
      calendar: true,
      reminders: true,
      contacts: false,
      notes: false,
      mail: false,
      imessage_read: false,
      imessage_send: false,
      notes_vault_dir: "",
    };

    const enabled = buildMacosPermissionTargets(cfg);
    expect(enabled.map((t) => t.id)).toEqual(["calendar", "reminders"]);

    const all = buildMacosPermissionTargets(cfg, { includeAll: true });
    expect(all.map((t) => t.id)).toEqual([
      "calendar",
      "reminders",
      "contacts",
      "notes",
      "mail",
      "messages",
      "imessage_read",
    ]);
  });

  it("classifies granted, TCC denied (-1743), timeout errors, and filesystem probes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-perms-test-"));
    const vaultDir = join(dir, "vault");
    try {
      await mkdir(vaultDir, { recursive: true });
      await writeFile(join(vaultDir, "index.md"), "# Index\n");

      const calls: string[][] = [];
      const mockRunner: CommandRunner = {
        async exec(argv) {
          calls.push([...argv]);
          const script = argv[4] ?? "";
          if (script.includes('Application("Calendar")')) {
            return { exitCode: 0, stdout: JSON.stringify({ count: 3 }), stderr: "" };
          }
          if (script.includes('Application("Reminders")')) {
            return {
              exitCode: 1,
              stdout: "",
              stderr:
                "execution error: Error: Not authorized to send Apple events to Reminders. (-1743)",
            };
          }
          throw new Error("Command timed out after 60000ms: /usr/bin/osascript");
        },
      };

      const targets = buildMacosPermissionTargets(
        {
          app_name: "Personal Agent",
          calendar: true,
          reminders: true,
          contacts: true,
          notes: false,
          mail: false,
          imessage_read: true,
          imessage_send: false,
          notes_vault_dir: vaultDir,
        },
        { rootDir: dir, chatDbPath: join(dir, "missing-chat.db") },
      );

      const results = await runMacosPermissionProbes(targets, { runner: mockRunner });
      expect(calls.length).toBe(3);
      expect(calls.every((argv) => argv[0] === "/usr/bin/osascript")).toBe(true);

      const byId = Object.fromEntries(results.map((r) => [r.id, r]));
      expect(byId.calendar?.status).toBe("granted");
      expect(byId.calendar?.detail).toContain("3 item(s)");
      expect(byId.reminders?.status).toBe("denied");
      expect(byId.reminders?.detail).toContain("Automation");
      expect(byId.contacts?.status).toBe("error");
      expect(byId.contacts?.detail).toContain("Allow");
      expect(byId.imessage_read?.status).toBe("missing");
      expect(byId.notes_vault?.status).toBe("granted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("renders a one-shot launchd plist matching the service mise binary and owner-only umask", () => {
    const xml = renderPermissionsLaunchAgentPlist({
      repoRoot: "/Users/example/dev/agent",
      miseBin: "/Users/example/.local/bin/mise",
      pathEnv: "/Users/example/.local/bin:/usr/bin:/bin",
      outputPath: "/tmp/agent-perms/result.json",
      stderrPath: "/tmp/agent-perms/stderr.log",
      includeAll: true,
    });

    expect(xml).toContain(`<string>${PERMISSIONS_SERVICE_LABEL}</string>`);
    expect(xml).toContain("<string>/Users/example/.local/bin/mise</string>");
    expect(xml).toContain("<string>--direct</string>");
    expect(xml).toContain("<string>--all</string>");
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain("<key>KeepAlive</key>\n  <false/>");
    expect(xml).toContain("<key>Umask</key>\n  <integer>63</integer>");
  });

  it("prepends the .app executable and sets AssociatedBundleIdentifiers when provided", () => {
    const xml = renderPermissionsLaunchAgentPlist({
      repoRoot: "/Users/example/dev/agent",
      miseBin: "/Users/example/.local/bin/mise",
      pathEnv: "/Users/example/.local/bin:/usr/bin:/bin",
      outputPath: "/tmp/agent-perms/result.json",
      stderrPath: "/tmp/agent-perms/stderr.log",
      appExecutable: "/Users/example/Applications/Example Agent.app/Contents/MacOS/Example Agent",
      bundleId: "com.local.agent",
    });

    expect(xml).toContain(
      "<key>AssociatedBundleIdentifiers</key>\n  <string>com.local.agent</string>",
    );
    expect(xml).toContain(
      "<key>ProgramArguments</key>\n  <array>\n    <string>/Users/example/Applications/Example Agent.app/Contents/MacOS/Example Agent</string>\n    <string>/Users/example/.local/bin/mise</string>",
    );
  });
});
