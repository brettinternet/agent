import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";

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
const FORBIDDEN_RUNTIME_FILES = new Set([...FORBIDDEN_FILES, "config.ts"]);

interface ModuleEdge {
  readonly specifier: string;
  readonly isTypeOnly: boolean;
  readonly dynamicNonLiteral?: boolean;
}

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

function extractModuleEdges(filePath: string, source: string): ModuleEdge[] {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const edges: ModuleEdge[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let isTypeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) {
          isTypeOnly = true;
        } else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          isTypeOnly = true;
        }
      }
      edges.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      let isTypeOnly = node.isTypeOnly;
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
      edges.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1;
      if (isDynamicImport || isRequire) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) {
          edges.push({ specifier: arg.text, isTypeOnly: false });
        } else if (isDynamicImport) {
          edges.push({ specifier: "<non-literal>", isTypeOnly: false, dynamicNonLiteral: true });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return edges;
}

function resolveRelativeSourceFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return base;
}

function isForbiddenTarget(relToSrc: string, runtimeFiles: ReadonlySet<string>): boolean {
  return (
    runtimeFiles.has(relToSrc) || FORBIDDEN_PREFIXES.some((prefix) => relToSrc.startsWith(prefix))
  );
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

  test("src/kernel/ directly imports no extension, channel, or composition-root module", () => {
    const violations: string[] = [];
    for (const file of collectKernelSourceFiles(KERNEL_DIR)) {
      const source = readFileSync(file, "utf8");
      for (const edge of extractModuleEdges(file, source)) {
        if (edge.dynamicNonLiteral) {
          violations.push(`${relative(SRC_DIR, file)} -> non-literal dynamic import()`);
          continue;
        }
        const resolved = resolveRelativeSourceFile(file, edge.specifier);
        if (!resolved) continue;
        const relToSrc = relative(SRC_DIR, resolved).replaceAll("\\", "/");
        if (isForbiddenTarget(relToSrc, FORBIDDEN_FILES)) {
          violations.push(`${relative(SRC_DIR, file)} -> ${edge.specifier} (${relToSrc})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("src/kernel/ transitively imports no extension, channel, config-loader, or composition-root module at runtime", () => {
    const violations: string[] = [];
    const visited = new Set<string>();
    const queue: Array<{ file: string; trail: string[] }> = collectKernelSourceFiles(
      KERNEL_DIR,
    ).map((file) => ({
      file,
      trail: [relative(SRC_DIR, file).replaceAll("\\", "/")],
    }));

    while (queue.length > 0) {
      const next = queue.shift();
      if (!next || visited.has(next.file)) continue;
      visited.add(next.file);

      if (!existsSync(next.file)) continue;
      const source = readFileSync(next.file, "utf8");
      for (const edge of extractModuleEdges(next.file, source)) {
        if (edge.isTypeOnly) continue;
        if (edge.dynamicNonLiteral) {
          violations.push(`${next.trail.join(" -> ")} -> non-literal dynamic import()`);
          continue;
        }
        const resolved = resolveRelativeSourceFile(next.file, edge.specifier);
        if (!resolved) continue;
        const relToSrc = relative(SRC_DIR, resolved).replaceAll("\\", "/");
        if (relToSrc.startsWith("..")) continue;
        const nextTrail = [...next.trail, relToSrc];
        if (isForbiddenTarget(relToSrc, FORBIDDEN_RUNTIME_FILES)) {
          violations.push(nextTrail.join(" -> "));
          continue;
        }
        if (!visited.has(resolved)) {
          queue.push({ file: resolved, trail: nextTrail });
        }
      }
    }

    // Sanity check: the transitive walk must actually traverse beyond the 5 kernel files.
    expect(visited.size).toBeGreaterThan(10);
    expect(violations).toEqual([]);
  });
});
