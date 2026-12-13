import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepMerge, loadConfig } from "./config.ts";

describe("config loading and merging", () => {
  it("deep-merges objects and replaces arrays from agent.local.yaml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "model:",
          "  provider: faux",
          "  thinking: off",
          "policy:",
          "  approve: [imessage_send, calendar_create]",
          "  allow_reminder_lists: [Agent, Watch]",
          "macos:",
          "  calendar: true",
          "  mail: false",
        ].join("\n"),
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "model:",
          "  provider: anthropic",
          "policy:",
          "  allow_reminder_lists: [Personal]",
          "macos:",
          "  mail: true",
        ].join("\n"),
      );
      const cfg = loadConfig(dir, {});
      expect(cfg.model.provider).toBe("anthropic");
      expect(cfg.model.thinking).toBe("off");
      expect(cfg.policy.approve).toEqual(["imessage_send", "calendar_create"]);
      expect(cfg.policy.allow_reminder_lists).toEqual(["Personal"]);
      expect(cfg.macos.calendar).toBe(true);
      expect(cfg.macos.mail).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects path traversal in memory core_files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-bad-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "memory:\n  core_files: [../secrets.md]\n");
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deepMerge does not mutate inputs", () => {
    const base = { a: { x: 1, y: 2 }, list: [1, 2] };
    const over = { a: { y: 3 }, list: [9] };
    expect(deepMerge(base, over)).toEqual({ a: { x: 1, y: 3 }, list: [9] });
    expect(base.a.y).toBe(2);
  });

  it("rejects SSH flag injection and path traversal in watch.pull_sources", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-pull-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "watch:\n  pull_sources:\n    - host: a\n      ssh: -oProxyCommand=evil\n      path: ~/dev/watch\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "watch:\n  pull_sources:\n    - host: a\n      ssh: box\n      path: ~/dev/../etc\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects flag-injection launchd labels and relative/traversal disk_paths in system config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-sys-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "system:\n  allowed_launchd_labels: [-evil]\n");
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(join(dir, "agent.yaml"), "system:\n  disk_paths: [relative/path]\n");
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(join(dir, "agent.yaml"), "system:\n  disk_paths: [/Volumes/../etc]\n");
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
