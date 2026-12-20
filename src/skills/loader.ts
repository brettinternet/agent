import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { resolveLocalPath } from "../config-primitives.ts";
import type { BuiltinSkill } from "../extensions/types.ts";
import type { SkillsConfig } from "./extension.ts";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const SAFE_SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_DESCRIPTION_CHARS = 240;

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
