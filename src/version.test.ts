import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentVersion } from "./version.ts";

describe("resolveAgentVersion", () => {
  const dirs: string[] = [];

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "agent-version-test-"));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefers AGENT_VERSION and AGENT_GIT_SHA env overrides", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, ".version"), "agent abc1234\n", "utf8");
    expect(resolveAgentVersion({ appRoot: dir, env: { AGENT_VERSION: "1.2.3" } })).toBe("1.2.3");
    expect(resolveAgentVersion({ appRoot: dir, env: { AGENT_GIT_SHA: "deadbeef" } })).toBe(
      "deadbeef",
    );
  });

  test("reads .version file and strips leading agent prefix", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, ".version"), "agent a1b2c3d\n", "utf8");
    expect(resolveAgentVersion({ appRoot: dir, env: {} })).toBe("a1b2c3d");
  });

  test("falls back to dev outside a git checkout without .version", () => {
    const dir = makeTempDir();
    expect(resolveAgentVersion({ appRoot: dir, env: {} })).toBe("dev");
  });
});
