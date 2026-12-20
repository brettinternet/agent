import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export type SensitivePathRule =
  | { kind: "directory"; path: string }
  | { kind: "basename"; name: string }
  | { kind: "path-suffix"; path: string }
  | { kind: "basename-prefix"; prefix: string }
  | { kind: "extension"; extension: string };

/** Sensitive workspace/repository paths blocked from inspection and redacted from listings. */
export const SENSITIVE_PATH_RULES: readonly SensitivePathRule[] = [
  { kind: "directory", path: ".ssh" },
  { kind: "directory", path: ".git" },
  { kind: "directory", path: ".codex" },
  { kind: "directory", path: ".claude" },
  { kind: "directory", path: ".pi/agent" },
  { kind: "directory", path: ".state" },
  { kind: "directory", path: "Library/Keychains" },
  { kind: "basename", name: "auth.json" },
  { kind: "basename", name: "credentials.json" },
  { kind: "basename", name: "agent.local.yaml" },
  { kind: "basename", name: "SOUL.local.md" },
  { kind: "basename", name: ".netrc" },
  { kind: "basename", name: ".npmrc" },
  { kind: "basename", name: ".pypirc" },
  { kind: "basename", name: "id_rsa" },
  { kind: "basename", name: "id_dsa" },
  { kind: "basename", name: "id_ecdsa" },
  { kind: "basename", name: "id_ed25519" },
  { kind: "path-suffix", path: ".aws/credentials" },
  { kind: "path-suffix", path: "gcloud/application_default_credentials.json" },
  { kind: "path-suffix", path: ".docker/config.json" },
  { kind: "basename-prefix", prefix: ".env" },
  { kind: "extension", extension: ".key" },
  { kind: "extension", extension: ".pem" },
  { kind: "extension", extension: ".p12" },
  { kind: "extension", extension: ".pfx" },
];

function normalizedParts(filePath: string): string[] {
  return filePath
    .split(sep)
    .flatMap((part) => part.split("/"))
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

/** Returns true if a relative path matches any sensitive path rule. */
export function isSensitiveRelativePath(filePath: string): boolean {
  const parts = normalizedParts(filePath);
  const name = parts.at(-1);
  if (!name) return false;
  const normalizedPath = parts.join("/");

  return SENSITIVE_PATH_RULES.some((rule) => {
    switch (rule.kind) {
      case "directory": {
        const directory = rule.path.toLowerCase();
        return (
          normalizedPath === directory ||
          normalizedPath.includes(`/${directory}/`) ||
          normalizedPath.endsWith(`/${directory}`) ||
          normalizedPath.startsWith(`${directory}/`)
        );
      }
      case "basename":
        return name === rule.name.toLowerCase();
      case "path-suffix": {
        const suffix = rule.path.toLowerCase();
        return normalizedPath === suffix || normalizedPath.endsWith(`/${suffix}`);
      }
      case "basename-prefix": {
        const prefix = rule.prefix.toLowerCase();
        return name === prefix || name.startsWith(`${prefix}.`);
      }
      case "extension":
        return name.endsWith(rule.extension.toLowerCase());
      default:
        return false;
    }
  });
}

function canonicalTarget(candidate: string, baseDir: string): string | undefined {
  const absolutePath = isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
  let existingPath = absolutePath;
  while (!lstatSync(existingPath, { throwIfNoEntry: false })) {
    const parent = dirname(existingPath);
    if (parent === existingPath) return undefined;
    existingPath = parent;
  }
  try {
    return resolve(realpathSync(existingPath), relative(existingPath, absolutePath));
  } catch {
    return undefined;
  }
}

/** Verifies `candidate` resolves canonically inside `root` (blocks symlink escapes). */
export function isPathInsideRoot(candidate: string, root: string): boolean {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    return false;
  }
  const canonical = canonicalTarget(candidate, canonicalRoot);
  if (!canonical) return false;
  const rel = relative(canonicalRoot, canonical);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Checks both the requested and canonical paths against sensitive rules inside `root`. */
export function isSensitivePathInRoot(candidate: string, root: string): boolean {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    return true;
  }
  const absolutePath = isAbsolute(candidate) ? candidate : resolve(canonicalRoot, candidate);
  const requestedRel = relative(canonicalRoot, absolutePath);
  if (
    !requestedRel.startsWith("..") &&
    !isAbsolute(requestedRel) &&
    isSensitiveRelativePath(requestedRel)
  ) {
    return true;
  }

  const canonical = canonicalTarget(candidate, canonicalRoot);
  if (!canonical) return false;
  const canonicalRel = relative(canonicalRoot, canonical);
  return (
    !canonicalRel.startsWith("..") &&
    !isAbsolute(canonicalRel) &&
    isSensitiveRelativePath(canonicalRel)
  );
}
