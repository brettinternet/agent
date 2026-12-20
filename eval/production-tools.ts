import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tool } from "@earendil-works/pi-ai";
import { AgentConfigSchema } from "../src/config.ts";
import { openService } from "../src/service.ts";
import { createEvalFauxModels } from "./faux-model.ts";

let cachedProductionTools: readonly Tool[] | null = null;

function isStubReplayTool(tool: Tool): boolean {
  return tool.description.startsWith('Replayed tool "');
}

/**
 * Loads the authentic production interactive tool surface directly from
 * `openService` with all built-in `AgentExtension` modules enabled against
 * non-routable placeholder endpoints (zero network or host side effects).
 */
export async function loadProductionToolSurface(): Promise<readonly Tool[]> {
  if (cachedProductionTools) {
    return cachedProductionTools;
  }

  const rawDir = await mkdtemp(join(tmpdir(), "agent-eval-prod-tools-"));
  const dir = await realpath(rawDir);
  await chmod(dir, 0o700);

  try {
    const config = AgentConfigSchema.parse({
      schema_version: 2,
      extensions: {
        home_assistant: {
          enabled: true,
          base_url: "https://ha.example.invalid",
          token: "placeholder",
        },
        mealie: {
          enabled: true,
          base_url: "https://mealie.example.invalid",
          api_token: "placeholder",
        },
        sparkyfitness: {
          enabled: true,
          base_url: "https://sparky.example.invalid",
          api_key: "placeholder",
        },
        homelab: {
          enabled: true,
          docker: {
            enabled: true,
            base_url: "https://docker.example.invalid",
            token: "placeholder",
          },
          healthchecks: {
            enabled: true,
            base_url: "https://hc.example.invalid",
            api_key: "placeholder",
          },
        },
        github: {
          enabled: true,
          token: "placeholder",
          allowed_owners: ["example"],
        },
        miniflux: {
          enabled: true,
          base_url: "https://miniflux.example.invalid",
          api_token: "placeholder",
        },
        linkding: {
          enabled: true,
          base_url: "https://linkding.example.invalid",
          api_token: "placeholder",
        },
        media: {
          enabled: true,
          plex: {
            enabled: true,
            base_url: "https://plex.example.invalid",
            token: "placeholder",
          },
          tautulli: {
            enabled: true,
            base_url: "https://tautulli.example.invalid",
            api_key: "placeholder",
          },
          seerr: {
            enabled: true,
            base_url: "https://seerr.example.invalid",
            api_key: "placeholder",
          },
        },
        web: { enabled: true, search_enabled: true },
        reminders: { enabled: true },
        schedules: { enabled: true },
        calendar: { enabled: true },
        notes: { enabled: true, vault_path: dir },
        comms: { enabled: true },
        watch: { enabled: true },
        herdr: { enabled: true },
        repos: { enabled: true, roots: [dir] },
        system: { enabled: true },
        skills: { enabled: true },
        visuals: { enabled: true },
        macos: { enabled: true },
        reader: { enabled: true },
        memory: { enabled: true },
      },
    });

    const service = await openService({
      directory: dir,
      config,
      buildModels: () => createEvalFauxModels("faux-1").models,
      model: { provider: "faux", modelId: "faux-1" },
      platform: "darwin",
    });

    try {
      const agent = await service.root.agent(BACKGROUND_CONTEXT);
      const tools: Tool[] = agent.tools
        .map((t) => ({
          name: t.name,
          description: t.description,
          parameters: JSON.parse(JSON.stringify(t.parameters)) as Tool["parameters"],
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      cachedProductionTools = tools;
      return tools;
    } finally {
      await service.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function findMatchingBuiltinTool(
  toolName: string,
  byName: ReadonlyMap<string, Tool>,
): Tool | undefined {
  const direct = byName.get(toolName);
  if (direct) return direct;
  if (!toolName.startsWith("mcp_")) return undefined;
  // Match bridged remote MCP tools (e.g. `mcp_mac_host_herdr_snapshot` -> `herdr_snapshot`)
  // by longest matching built-in suffix so replayed MCP tools carry authentic descriptions/schemas.
  let best: Tool | undefined;
  for (const [candidateName, candidateTool] of byName) {
    if (toolName.endsWith(`_${candidateName}`)) {
      if (!best || candidateName.length > best.name.length) {
        best = candidateTool;
      }
    }
  }
  return best;
}

/**
 * Hydrates a stub replay tool from `eval/capture.ts` with its real production
 * description and JSON schema when available.
 */
export function hydrateReplayTool(tool: Tool, productionTools: readonly Tool[]): Tool {
  if (!isStubReplayTool(tool)) return tool;
  const byName = new Map(productionTools.map((t) => [t.name, t]));
  const match = findMatchingBuiltinTool(tool.name, byName);
  if (!match) return tool;
  if (match.name === tool.name) {
    return match;
  }
  return {
    name: tool.name,
    description: `[Bridged MCP tool] ${match.description}`,
    parameters: JSON.parse(JSON.stringify(match.parameters)) as Tool["parameters"],
  };
}

/**
 * Merges case-specific tools (such as recorded remote MCP tools) onto the
 * production tool surface while preserving real production schemas over
 * minimal `eval/capture.ts` stubs.
 */
export function mergeWithProductionToolSurface(
  caseTools: readonly Tool[],
  productionTools: readonly Tool[],
): Tool[] {
  const byName = new Map<string, Tool>();
  for (const tool of productionTools) {
    byName.set(tool.name, tool);
  }
  for (const tool of caseTools) {
    if (tool.name === "enable_tools") continue;
    const hydrated = hydrateReplayTool(tool, productionTools);
    const existing = byName.get(hydrated.name);
    if (!existing || !isStubReplayTool(hydrated)) {
      byName.set(hydrated.name, hydrated);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
