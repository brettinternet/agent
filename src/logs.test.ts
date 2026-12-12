import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgentLogTail, redactLogText } from "./logs.ts";

describe("agent_logs self-diagnosis reader", () => {
  it("reads bounded tail, redacts secret patterns, and rejects symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-logs-"));
    try {
      expect(await readAgentLogTail(dir, "stderr")).toEqual({
        file: "agent.err.log",
        lines: [],
        truncated: false,
      });

      const lines = [
        "line 1 ok",
        "Authorization: Bearer supersecret1234567890",
        "token=123456789:AABBCCDDEEFFGGHHIIJJKKLLMM",
        "key=sk-ant-api03-secretvalue1234567890",
        "line 5 final",
      ];
      await writeFile(join(dir, "agent.err.log"), `${lines.join("\n")}\n`, { mode: 0o600 });

      const tail = await readAgentLogTail(dir, "stderr", 4);
      expect(tail.lines.length).toBe(4);
      expect(tail.truncated).toBe(true);
      const joined = tail.lines.join("\n");
      expect(joined).not.toContain("supersecret1234567890");
      expect(joined).not.toContain("AABBCCDDEEFFGGHHIIJJKKLLMM");
      expect(joined).not.toContain("secretvalue1234567890");
      expect(joined).toContain("[REDACTED]");

      // Symlink must be refused via O_NOFOLLOW.
      await symlink("/etc/hosts", join(dir, "agent.log"));
      await expect(readAgentLogTail(dir, "stdout")).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("redacts multiple token formats cleanly", () => {
    expect(redactLogText("Bearer abcdefgh123456")).toBe("[REDACTED]");
    expect(redactLogText("plain log line")).toBe("plain log line");
  });
});
