import { describe, expect, it } from "bun:test";
import { renderLaunchAgentPlist, SERVICE_LABEL } from "./service.ts";

describe("launchd service plist generator", () => {
  it("renders a valid KeepAlive/RunAtLoad plist with owner-only umask and private logs", () => {
    const xml = renderLaunchAgentPlist({
      repoRoot: "/Users/example/dev/agent",
      logDir: "/Users/example/dev/agent/.local/logs",
      miseBin: "/opt/homebrew/bin/mise",
      pathEnv: "/opt/homebrew/bin:/usr/bin:/bin",
    });
    expect(xml).toContain(`<string>${SERVICE_LABEL}</string>`);
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(xml).toContain("<key>Umask</key>\n  <integer>63</integer>");
    expect(xml).toContain("/Users/example/dev/agent/.local/logs/agent.err.log");
  });
});
