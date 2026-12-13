import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureMacosAppBundle, renderAppInfoPlist, validateAppName } from "./app-bundle.ts";

describe("macOS native .app bundle wrapper", () => {
  it("rejects unsafe app names with path separators or traversal", () => {
    expect(validateAppName("Example Agent")).toBe("Example Agent");
    expect(() => validateAppName("../evil")).toThrow(/Invalid macOS app name/);
    expect(() => validateAppName("foo/bar")).toThrow(/Invalid macOS app name/);
    expect(() => validateAppName("bad..name")).toThrow(/Invalid macOS app name/);
    expect(() => validateAppName("")).toThrow(/Invalid macOS app name/);
  });

  it("renders background-only Info.plist with matching executable and bundle id", () => {
    const xml = renderAppInfoPlist({
      appName: "Example Agent",
      bundleId: "com.local.agent",
    });
    expect(xml).toContain("<key>CFBundleExecutable</key>\n  <string>Example Agent</string>");
    expect(xml).toContain("<key>CFBundleIdentifier</key>\n  <string>com.local.agent</string>");
    expect(xml).toContain("<key>LSBackgroundOnly</key>\n  <true/>");
  });

  if (process.platform === "darwin") {
    it("compiles, signs, reuses unchanged bundle, runs child, and forwards SIGTERM", async () => {
      const appsDir = await mkdtemp(join(tmpdir(), "agent-app-bundle-test-"));
      try {
        const first = ensureMacosAppBundle({
          appName: "Example Agent",
          bundleId: "com.local.agent.test",
          applicationsDir: appsDir,
        });
        expect(first.rebuilt).toBe(true);

        // Second call must skip recompiling so ad-hoc TCC grants stay valid.
        const second = ensureMacosAppBundle({
          appName: "Example Agent",
          bundleId: "com.local.agent.test",
          applicationsDir: appsDir,
        });
        expect(second.rebuilt).toBe(false);

        // Verify launcher executes a child and propagates stdout + exit code.
        const echo = Bun.spawnSync([first.executablePath, "/bin/echo", "hello-agent"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(echo.exitCode).toBe(0);
        expect(new TextDecoder().decode(echo.stdout).trim()).toBe("hello-agent");

        // Verify SIGTERM is forwarded to the child process so graceful drain works.
        const proc = Bun.spawn(
          [
            first.executablePath,
            "/bin/sh",
            "-c",
            'trap "echo caught-term; exit 0" TERM; echo ready; while :; do sleep 0.05; done',
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const reader = proc.stdout.getReader();
        const firstChunk = await reader.read();
        expect(new TextDecoder().decode(firstChunk.value)).toContain("ready");
        proc.kill("SIGTERM");
        const exitCode = await proc.exited;
        const rest = await reader.read();
        const trailing = rest.value ? new TextDecoder().decode(rest.value) : "";
        expect(exitCode).toBe(0);
        expect(trailing).toContain("caught-term");
      } finally {
        await rm(appsDir, { recursive: true, force: true });
      }
    });
  }
});
