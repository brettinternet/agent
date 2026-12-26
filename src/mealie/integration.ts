import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import {
  checkHttpIntegration,
  ENV_NAME_RE,
  trimApprovalText,
  validateIntegrationHttpUrl,
} from "../integrations/helpers.ts";
import { createMealieTools, MEALIE_MUTATING_TOOLS } from "./tools.ts";

export function validateMealieBaseUrl(rawUrl: string, allowInsecureLocal: boolean): string | null {
  return validateIntegrationHttpUrl(rawUrl, allowInsecureLocal, "Mealie base_url");
}

export const MealieConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    base_url: z.string().max(2048).default(""),
    allow_insecure_local: z.boolean().default(false),
    allow_mutations: z.boolean().default(false),
    token_env: z
      .string()
      .regex(ENV_NAME_RE, "invalid env variable name")
      .default("MEALIE_API_TOKEN"),
    timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
    max_output_chars: z.number().int().min(500).max(24_000).default(12_000),
  })
  .superRefine((val, ctx) => {
    const trimmed = val.base_url.trim();
    if (!trimmed) return;
    const err = validateMealieBaseUrl(trimmed, val.allow_insecure_local);
    if (err) {
      ctx.addIssue({ code: "custom", path: ["base_url"], message: err });
    }
  });

export type MealieConfig = z.infer<typeof MealieConfigSchema>;

function formatMealieApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  switch (toolName) {
    case "mealie_mealplan_add": {
      const date = String(args.date ?? "?");
      const entryType = String(args.entry_type ?? "?");
      const target =
        typeof args.title === "string" && args.title.trim()
          ? `"${trimApprovalText(args.title, 80)}"`
          : args.recipe_id
            ? `recipe ${trimApprovalText(String(args.recipe_id), 64)}`
            : "?";
      return {
        summary: `Add Mealie ${entryType} meal plan on ${date}: ${target}`,
        title: `Add Mealie ${trimApprovalText(String(args.entry_type ?? "meal"), 24)} on ${trimApprovalText(String(args.date ?? "?"), 16)}`,
        hostBadge: "mealie",
        previewArgs: {
          date: args.date,
          entry_type: args.entry_type,
          recipe_id: args.recipe_id,
          title: args.title,
          text: args.text,
        },
      };
    }
    case "mealie_shopping_item_add": {
      const qty = typeof args.quantity === "number" ? `${args.quantity}x ` : "";
      return {
        summary: `Add Mealie shopping item ${qty}"${trimApprovalText(String(args.note ?? "?"), 100)}" to list ${trimApprovalText(String(args.list_id ?? "?"), 64)}`,
        title: `Add Mealie shopping item "${trimApprovalText(String(args.note ?? "?"), 64)}"`,
        hostBadge: "mealie",
        previewArgs: {
          list_id: args.list_id,
          note: args.note,
          quantity: args.quantity,
        },
      };
    }
    case "mealie_mealplan_delete": {
      const id = trimApprovalText(String(args.mealplan_id ?? "?"), 64);
      return {
        summary: `Delete Mealie meal plan entry #${id}`,
        title: `Delete Mealie meal plan #${id}`,
        hostBadge: "mealie",
        warnings: ["Deletes an existing Mealie household meal plan entry."],
        previewArgs: { mealplan_id: args.mealplan_id },
      };
    }
    case "mealie_recipe_import_url": {
      const url = trimApprovalText(String(args.url ?? "?"), 100);
      return {
        summary: `Import recipe into Mealie from ${url}`,
        title: "Import Mealie recipe from URL",
        hostBadge: "mealie",
        previewArgs: {
          url: args.url,
          include_tags: args.include_tags,
        },
      };
    }
    default:
      return null;
  }
}

export const mealieIntegration: AgentExtension<MealieConfig> = {
  id: "mealie",
  kind: "builtin",
  configKey: "mealie",
  configSchema: MealieConfigSchema,
  applyEnvOverrides(config, env) {
    if (env.MEALIE_BASE_URL?.trim()) {
      const mealieUrl = env.MEALIE_BASE_URL.trim();
      const err = validateMealieBaseUrl(mealieUrl, config.allow_insecure_local);
      if (err) {
        throw new Error(`Invalid MEALIE_BASE_URL: ${err}`);
      }
      config.base_url = mealieUrl;
    }
  },
  extension({ config }) {
    return defineExtension({
      name: "mealie",
      tools: createMealieTools(config),
    });
  },
  labels: {
    mealie_recipes_search: { integrity: "trusted", confidentiality: "private" },
    mealie_recipe_get: { integrity: "trusted", confidentiality: "private" },
    mealie_mealplans_list: { integrity: "trusted", confidentiality: "private" },
    mealie_shopping_lists: { integrity: "trusted", confidentiality: "private" },
    mealie_mealplan_add: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    mealie_mealplan_delete: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    mealie_recipe_import_url: {
      integrity: "trusted",
      confidentiality: "private",
      sink: "mutation",
    },
    mealie_shopping_item_add: {
      integrity: "trusted",
      confidentiality: "private",
      sink: "mutation",
    },
  },
  toolGroups: [
    {
      id: "mealie",
      summary:
        "Search Mealie recipes, read recipe ingredients, import recipes by URL, inspect/add/delete meal plans, and inspect shopping lists",
      tools: [
        "mealie_recipes_search",
        "mealie_recipe_get",
        "mealie_mealplans_list",
        "mealie_shopping_lists",
        "mealie_mealplan_add",
        "mealie_mealplan_delete",
        "mealie_recipe_import_url",
        "mealie_shopping_item_add",
      ],
    },
  ],
  mutatingTools: MEALIE_MUTATING_TOOLS,
  formatApproval: formatMealieApproval,
  doctorChecks({ config, env }) {
    return checkHttpIntegration({
      name: "mealie",
      enabled: config.enabled,
      baseUrl: config.base_url,
      missingBaseUrlDetail: "enabled but mealie.base_url (or MEALIE_BASE_URL) is not configured",
      tokenEnv: config.token_env,
      env,
      readyDetail: `ready (token via ${config.token_env}; mutations=${config.allow_mutations ? "approval-gated" : "disabled"})`,
    });
  },
  statusSummary(config) {
    return {
      enabled: config.enabled,
      allowMutations: config.allow_mutations,
      configured: Boolean(config.base_url.trim()),
    };
  },
};
