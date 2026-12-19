import { defineExtension, section } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, MutationValidation } from "../extensions/types.ts";
import { createMemoryTools } from "./tools.ts";

export const MemoryConfigSchema = z.object({
  core_files: z
    .array(z.string().regex(/^[a-zA-Z0-9._-]+\.md$/))
    .default(["profile.md", "preferences.md", "projects.md", "people.md", "notifications.md"]),
  max_core_chars: z.number().int().positive().max(32_000).default(4000),
});

export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

/**
 * Detects whether a `memory_save` payload (or its triggering turn's source hosts)
 * references a `restricted` host via `tenant`, `tags`, `source_ref`, or `sourceHosts`.
 */
export function findRestrictedHostInMemoryArgs(
  args: Record<string, unknown>,
  restrictedHosts: ReadonlySet<string>,
  sourceHosts?: readonly string[],
): string | null {
  if (restrictedHosts.size === 0) return null;

  const tenant = typeof args.tenant === "string" ? args.tenant.trim() : "";
  if (tenant && restrictedHosts.has(tenant.toLowerCase())) {
    return tenant;
  }

  if (Array.isArray(args.tags)) {
    for (const tag of args.tags) {
      if (typeof tag === "string") {
        const trimmed = tag.trim();
        if (trimmed && restrictedHosts.has(trimmed.toLowerCase())) {
          return trimmed;
        }
      }
    }
  }

  const sourceRef = typeof args.source_ref === "string" ? args.source_ref.trim().toLowerCase() : "";
  if (sourceRef) {
    for (const host of restrictedHosts) {
      if (
        sourceRef === host ||
        sourceRef.startsWith(`${host}:`) ||
        sourceRef.startsWith(`${host}/`) ||
        sourceRef.endsWith(`:${host}`) ||
        sourceRef.includes(`:${host}:`) ||
        sourceRef.includes(`:${host}/`) ||
        sourceRef.includes(`host=${host}`)
      ) {
        return host;
      }
    }
  }

  if (sourceHosts) {
    for (const host of sourceHosts) {
      const trimmed = host.trim();
      if (trimmed && restrictedHosts.has(trimmed.toLowerCase())) {
        return trimmed;
      }
    }
  }

  return null;
}

export const memoryExtension: AgentExtension<MemoryConfig> = {
  id: "memory",
  kind: "builtin",
  configKey: "memory",
  configSchema: MemoryConfigSchema,
  extension(ctx) {
    const memory = ctx.memory;
    if (!memory) {
      return defineExtension({ name: "memory", tools: [] });
    }
    return defineExtension({
      name: "memory",
      tools: createMemoryTools(memory, {
        restrictedHosts: ctx.restrictedHosts,
        transcriptIndex: ctx.transcriptIndex,
      }),
      sections: [section("memory", () => memory.renderCoreContext())],
    });
  },
  labels: {
    memory_search: { integrity: "trusted", confidentiality: "private" },
    memory_read_core: { integrity: "trusted", confidentiality: "private" },
    memory_save: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    memory_forget: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    memory_update_core: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    history_recall: { integrity: "trusted", confidentiality: "private" },
    history_read: { integrity: "trusted", confidentiality: "private" },
  },
  toolGroups: [
    {
      id: "memory_admin",
      summary: "Save/forget durable memories and read/edit core profile files",
      tools: ["memory_save", "memory_forget", "memory_read_core", "memory_update_core"],
    },
  ],
  validateMutation(toolName, args, ctx): MutationValidation {
    if (toolName !== "memory_save") return { ok: true };
    const restrictedHosts = ctx.restrictedHosts;
    if (!restrictedHosts || restrictedHosts.size === 0) return { ok: true };
    if (args.provenance !== "external_observed") return { ok: true };
    const restrictedHost = findRestrictedHostInMemoryArgs(args, restrictedHosts, ctx.sourceHosts);
    if (restrictedHost) {
      return {
        ok: false,
        reason: `Saving external_observed memory from restricted host "${restrictedHost}" is blocked by host trust policy. Only user_stated memories may be persisted for restricted hosts.`,
      };
    }
    return { ok: true };
  },
};
