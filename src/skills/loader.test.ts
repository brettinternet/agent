import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSkillTools, SkillCatalog } from "./loader.ts";

describe("SkillCatalog and skill_read", () => {
  it("loads only explicitly allowlisted skills, follows symlinks, and rejects unlisted names", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-skills-"));
    try {
      const skillsDir = join(dir, "skills");
      const externalTarget = join(dir, "dotfiles", "user-voice");
      await mkdir(skillsDir, { recursive: true });
      await mkdir(externalTarget, { recursive: true });
      await mkdir(join(skillsDir, "unlisted-skill"), { recursive: true });

      await writeFile(
        join(externalTarget, "SKILL.md"),
        [
          "---",
          "name: user-voice",
          "description: Draft human-facing external communication in a plain voice.",
          "---",
          "",
          "# User Voice",
          "",
          "Lead with the point.",
        ].join("\n"),
      );
      await symlink(externalTarget, join(skillsDir, "user-voice"));
      await writeFile(
        join(skillsDir, "unlisted-skill", "SKILL.md"),
        "---\nname: unlisted-skill\ndescription: Secret\n---\n\nDo not expose.",
      );

      const catalog = new SkillCatalog(dir, {
        dirs: [skillsDir],
        allow: ["user-voice"],
        max_chars: 12_000,
      });

      expect(catalog.list().map((s) => s.id)).toEqual(["user-voice"]);
      expect(catalog.renderPromptSection()).toContain("`user-voice`");
      expect(catalog.renderPromptSection()).not.toContain("unlisted-skill");
      expect(catalog.read("unlisted-skill")).toBeNull();
      expect(catalog.read("../user-voice")).toBeNull();

      const doc = catalog.read("user-voice");
      expect(doc?.content).toBe("# User Voice\n\nLead with the point.");
      expect(doc?.truncated).toBe(false);

      // Picks up live edits without recreating the catalog
      await writeFile(
        join(externalTarget, "SKILL.md"),
        "---\nname: user-voice\ndescription: Updated\n---\n\nUpdated rule.",
      );
      expect(catalog.read("user-voice")?.content).toBe("Updated rule.");

      const tools = createSkillTools(catalog);
      expect(tools.length).toBe(1);
      expect(tools[0]?.name).toBe("skill_read");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stays fail-closed when allow is empty and truncates oversized skill files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-skills-empty-"));
    try {
      const skillsDir = join(dir, "skills");
      await mkdir(join(skillsDir, "big"), { recursive: true });
      await writeFile(join(skillsDir, "big", "SKILL.md"), "A".repeat(1200));

      const emptyCatalog = new SkillCatalog(dir, {
        dirs: [skillsDir],
        allow: [],
        max_chars: 12_000,
      });
      expect(emptyCatalog.list()).toEqual([]);
      expect(emptyCatalog.renderPromptSection()).toBe("");
      expect(createSkillTools(emptyCatalog)).toEqual([]);

      const cappedCatalog = new SkillCatalog(dir, {
        dirs: [skillsDir],
        allow: ["big"],
        max_chars: 500,
      });
      const doc = cappedCatalog.read("big");
      expect(doc?.truncated).toBe(true);
      expect(doc?.content).toContain("[Truncated at 500 chars]");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
