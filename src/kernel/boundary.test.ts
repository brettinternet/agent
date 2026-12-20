import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const KERNEL_DIR = import.meta.dir;
const SRC_DIR = resolve(KERNEL_DIR, "..");

const FORBIDDEN_PREFIXES = [
  "channels/",
  "extensions/",
  "github/",
  "herdr/",
  "home-assistant/",
  "homelab/",
  "integrations/",
  "macos/",
  "mcp/",
  "mealie/",
  "media/",
  "memory/",
  "reader/",
  "reading/",
  "repos/",
  "schedules/",
  "skills/",
  "sparkyfitness/",
  "system/",
  "watch/",
  "web/",
] as const;

const FORBIDDEN_FILES = new Set(["reminders.ts", "reminders-extension.ts", "service.ts"]);

function collectKernelSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectKernelSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files.sort();
}

function extractModuleSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const staticImportRe =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const match of source.matchAll(staticImportRe)) {
    if (match[1]) specifiers.push(match[1]);
  }
  const dynamicImportRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(dynamicImportRe)) {
    if (match[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

describe("src/kernel/ import boundary", () => {
  test("src/kernel/ contains facade, runtime, sessions, prefix, and direct-tools modules", () => {
    const files = collectKernelSourceFiles(KERNEL_DIR).map((f) =>
      relative(KERNEL_DIR, f).replaceAll("\\", "/"),
    );
    expect(files).toEqual([
      "direct-tools.ts",
      "facade.ts",
      "prefix.ts",
      "runtime.ts",
      "sessions.ts",
    ]);
  });

  test("src/kernel/ imports no extension, channel, or composition-root module", () => {
    const violations: string[] = [];
    for (const file of collectKernelSourceFiles(KERNEL_DIR)) {
      const source = readFileSync(file, "utf8");
      const specifiers = extractModuleSpecifiers(source);
      for (const spec of specifiers) {
        if (!spec.startsWith(".")) continue;
        const resolved = resolve(dirname(file), spec);
        const relToSrc = relative(SRC_DIR, resolved).replaceAll("\\", "/");
        if (
          FORBIDDEN_FILES.has(relToSrc) ||
          FORBIDDEN_PREFIXES.some((prefix) => relToSrc.startsWith(prefix))
        ) {
          violations.push(`${relative(SRC_DIR, file)} -> ${spec} (${relToSrc})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
