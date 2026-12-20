import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { resolveLocalPath } from "../config-primitives.ts";
import type { BuiltinSkill } from "../extensions/types.ts";
import type { SkillsConfig } from "./extension.ts";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const SAFE_SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_SCRIPT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_DESCRIPTION_CHARS = 240;
export const MAX_SKILL_SCRIPT_BYTES = 128 * 1024;

export const SKILL_SCRIPT_REF_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface ParsedSkillScriptRef {
  readonly ref: string;
  readonly skillId: string;
  readonly scriptName: string;
}

/**
 * Parses and normalizes a `<skill>/<script>` reference.
 * Strips an optional trailing `.js` or `.mjs` suffix from the script segment so
 * `my-skill/check` and `my-skill/check.js` normalize to the same canonical ref.
 */
export function parseSkillScriptRef(raw: string): ParsedSkillScriptRef | null {
  const trimmed = raw.trim();
  if (!SKILL_SCRIPT_REF_RE.test(trimmed)) return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash !== trimmed.lastIndexOf("/")) return null;
  const skillId = trimmed.slice(0, slash);
  const rawScript = trimmed.slice(slash + 1);
  if (
    !SAFE_SKILL_NAME_RE.test(skillId) ||
    skillId.includes("..") ||
    !SAFE_SCRIPT_NAME_RE.test(rawScript) ||
    rawScript.includes("..")
  ) {
    return null;
  }
  const scriptName = rawScript.replace(/\.(?:m?js)$/i, "");
  if (!SAFE_SCRIPT_NAME_RE.test(scriptName) || scriptName.includes("..")) {
    return null;
  }
  return {
    ref: `${skillId}/${scriptName}`,
    skillId,
    scriptName,
  };
}

export interface SkillScriptEntry {
  readonly ref: string;
  readonly skillId: string;
  readonly scriptName: string;
  readonly path: string;
}

export interface SkillScriptSource extends SkillScriptEntry {
  readonly code: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface SkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly path: string;
}

export interface SkillDocument {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly truncated: boolean;
}

function parseSkillFile(
  raw: string,
  fallbackName: string,
): { name: string; description: string; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  let name = fallbackName;
  let description = "";
  let body = normalized;

  const match = FRONTMATTER_RE.exec(normalized);
  if (match) {
    body = normalized.slice(match[0].length);
    try {
      const parsed = Bun.YAML.parse(match[1] ?? "");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.name === "string" && record.name.trim()) {
          name = record.name.trim();
        }
        if (typeof record.description === "string" && record.description.trim()) {
          description = record.description.replace(/\s+/g, " ").trim();
        }
      }
    } catch {
      // Fall back to filename/body when frontmatter YAML is malformed.
    }
  }

  if (description.length > MAX_DESCRIPTION_CHARS) {
    description = `${description.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…`;
  }

  return { name, description, body: body.trim() };
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Fail-closed read-only catalog of explicitly allowlisted `SKILL.md` files.
 * Only skill directory names listed in `config.allow` are discovered or readable.
 */
export class SkillCatalog {
  private readonly skills = new Map<string, SkillSummary>();
  private readonly builtinContents = new Map<string, string>();
  private readonly maxChars: number;

  constructor(rootDir: string, config: SkillsConfig, builtinSkills: readonly BuiltinSkill[] = []) {
    this.maxChars = config.max_chars;

    for (const skill of builtinSkills) {
      if (!SAFE_SKILL_NAME_RE.test(skill.id) || skill.id.includes("..")) continue;
      if (this.skills.has(skill.id)) continue;
      const description =
        skill.description.length > MAX_DESCRIPTION_CHARS
          ? `${skill.description.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…`
          : skill.description;
      this.skills.set(skill.id, {
        id: skill.id,
        name: skill.name,
        description,
        path: `builtin:${skill.id}`,
      });
      this.builtinContents.set(skill.id, skill.content);
    }

    const dirs: string[] = [];
    for (const rawDir of config.dirs) {
      const resolved = resolveLocalPath(rootDir, rawDir);
      if (resolved && existsSync(resolved)) {
        dirs.push(resolved);
      }
    }

    if (dirs.length === 0 || config.allow.length === 0) return;

    for (const allowed of config.allow) {
      if (!SAFE_SKILL_NAME_RE.test(allowed) || allowed.includes("..")) continue;
      if (this.skills.has(allowed)) continue;

      for (const dir of dirs) {
        const candidate = join(dir, allowed, "SKILL.md");
        if (!isRegularFile(candidate)) continue;
        try {
          const raw = readFileSync(candidate, "utf8");
          const parsed = parseSkillFile(raw, allowed);
          this.skills.set(allowed, {
            id: allowed,
            name: parsed.name,
            description: parsed.description,
            path: candidate,
          });
          break;
        } catch {
          // Skip unreadable files rather than crashing startup.
        }
      }
    }
  }

  list(): readonly SkillSummary[] {
    return [...this.skills.values()];
  }

  has(name: string): boolean {
    return this.skills.has(name);
  }

  getSkillDir(name: string): string | null {
    const entry = this.skills.get(name.trim());
    if (!entry || entry.path.startsWith("builtin:")) return null;
    return dirname(entry.path);
  }

  private resolveContainedScriptPath(scriptsDir: string, fileName: string): string | null {
    try {
      const realScriptsDir = realpathSync(scriptsDir);
      const candidate = join(scriptsDir, fileName);
      if (!isRegularFile(candidate)) return null;
      const realCandidate = realpathSync(candidate);
      const rel = relative(realScriptsDir, realCandidate);
      if (!rel || rel.startsWith("..") || rel.includes(sep)) return null;
      return realCandidate;
    } catch {
      return null;
    }
  }

  listScripts(skillId?: string): readonly SkillScriptEntry[] {
    const targets = skillId
      ? (() => {
          const entry = this.skills.get(skillId.trim());
          return entry ? [entry] : [];
        })()
      : [...this.skills.values()];
    const out: SkillScriptEntry[] = [];
    for (const entry of targets) {
      if (entry.path.startsWith("builtin:")) continue;
      const scriptsDir = join(dirname(entry.path), "scripts");
      if (!existsSync(scriptsDir)) continue;
      let files: string[];
      try {
        files = readdirSync(scriptsDir).sort();
      } catch {
        continue;
      }
      const seen = new Set<string>();
      for (const file of files) {
        if (!/\.(?:m?js)$/i.test(file)) continue;
        const scriptName = file.replace(/\.(?:m?js)$/i, "");
        if (!SAFE_SCRIPT_NAME_RE.test(scriptName) || scriptName.includes("..")) continue;
        if (seen.has(scriptName)) continue;
        const resolved = this.resolveContainedScriptPath(scriptsDir, file);
        if (!resolved) continue;
        seen.add(scriptName);
        out.push({
          ref: `${entry.id}/${scriptName}`,
          skillId: entry.id,
          scriptName,
          path: resolved,
        });
      }
    }
    return out;
  }

  readScript(ref: string): SkillScriptSource | null {
    const parsed = parseSkillScriptRef(ref);
    if (!parsed) return null;
    const skillDir = this.getSkillDir(parsed.skillId);
    if (!skillDir) return null;
    const scriptsDir = join(skillDir, "scripts");
    if (!existsSync(scriptsDir)) return null;

    const candidates = [`${parsed.scriptName}.js`, `${parsed.scriptName}.mjs`];
    let resolvedPath: string | null = null;
    for (const fileName of candidates) {
      const candidate = this.resolveContainedScriptPath(scriptsDir, fileName);
      if (candidate) {
        resolvedPath = candidate;
        break;
      }
    }
    if (!resolvedPath) return null;

    let bytes: Buffer;
    try {
      const st = statSync(resolvedPath);
      if (!st.isFile() || st.size > MAX_SKILL_SCRIPT_BYTES) return null;
      bytes = readFileSync(resolvedPath);
    } catch {
      return null;
    }
    if (bytes.byteLength > MAX_SKILL_SCRIPT_BYTES) return null;

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      ref: parsed.ref,
      skillId: parsed.skillId,
      scriptName: parsed.scriptName,
      path: resolvedPath,
      code: bytes.toString("utf8"),
      sha256,
      sizeBytes: bytes.byteLength,
    };
  }

  read(name: string): SkillDocument | null {
    const entry = this.skills.get(name.trim());
    if (!entry) return null;

    const builtinBody = this.builtinContents.get(entry.id);
    if (builtinBody !== undefined) {
      const trimmed = builtinBody.trim();
      const truncated = trimmed.length > this.maxChars;
      const content = truncated
        ? `${trimmed.slice(0, this.maxChars).trimEnd()}\n\n[Truncated at ${this.maxChars} chars]`
        : trimmed;
      return {
        id: entry.id,
        name: entry.name,
        description: entry.description,
        content,
        truncated,
      };
    }

    if (!isRegularFile(entry.path)) return null;

    const raw = readFileSync(entry.path, "utf8");
    const parsed = parseSkillFile(raw, entry.id);
    const truncated = parsed.body.length > this.maxChars;
    const content = truncated
      ? `${parsed.body.slice(0, this.maxChars).trimEnd()}\n\n[Truncated at ${this.maxChars} chars]`
      : parsed.body;

    return {
      id: entry.id,
      name: parsed.name,
      description: parsed.description,
      content,
      truncated,
    };
  }

  renderPromptSection(): string {
    const items = this.list();
    if (items.length === 0) return "";
    const lines = [
      "Available skills (call `skill_read` with the skill name before applying one):",
      ...items.map((item) =>
        item.description ? `- \`${item.id}\`: ${item.description}` : `- \`${item.id}\``,
      ),
    ];
    return lines.join("\n");
  }
}

export function createSkillTools(catalog: SkillCatalog) {
  if (catalog.list().length === 0) return [];

  const readSkill = defineTool({
    name: "skill_read",
    description:
      "Read the full instructions for an allowlisted skill by name (see Available skills in system context).",
    parameters: Type.Object(
      {
        name: Type.String({
          minLength: 1,
          maxLength: 64,
          description: "Allowlisted skill name from Available skills (e.g. 'user-voice').",
        }),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const doc = catalog.read(args.name);
      if (!doc) {
        const available = catalog
          .list()
          .map((s) => s.id)
          .join(", ");
        return {
          content: [
            {
              type: "text",
              text: `Skill "${args.name}" is not available. Allowlisted skills: ${available || "none"}.`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: doc.content,
          },
        ],
      };
    },
  });

  return [readSkill];
}
