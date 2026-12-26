import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import {
  checkHttpIntegration,
  ENV_NAME_RE,
  trimApprovalText,
  validateIntegrationHttpUrl,
} from "../integrations/helpers.ts";
import { createSparkyFitnessTools, SPARKYFITNESS_MUTATING_TOOLS } from "./tools.ts";

export function validateSparkyFitnessBaseUrl(
  rawUrl: string,
  allowInsecureLocal: boolean,
): string | null {
  return validateIntegrationHttpUrl(rawUrl, allowInsecureLocal, "SparkyFitness base_url");
}

export const SparkyFitnessConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    base_url: z.string().max(2048).default(""),
    allow_insecure_local: z.boolean().default(false),
    allow_mutations: z.boolean().default(false),
    api_key_env: z
      .string()
      .regex(ENV_NAME_RE, "invalid env variable name")
      .default("SPARKYFITNESS_API_KEY"),
    timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
    max_output_chars: z.number().int().min(500).max(24_000).default(12_000),
  })
  .superRefine((val, ctx) => {
    const trimmed = val.base_url.trim();
    if (!trimmed) return;
    const err = validateSparkyFitnessBaseUrl(trimmed, val.allow_insecure_local);
    if (err) {
      ctx.addIssue({ code: "custom", path: ["base_url"], message: err });
    }
  });

export type SparkyFitnessConfig = z.infer<typeof SparkyFitnessConfigSchema>;

function formatSparkyFitnessApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  switch (toolName) {
    case "sparkyfitness_log_entry": {
      const type = trimApprovalText(String(args.type ?? "?"), 32);
      const val = String(args.value ?? "?");
      const date = typeof args.date === "string" && args.date.trim() ? ` on ${args.date}` : "";
      return {
        summary: `Log SparkyFitness ${type} entry (${val})${date}`,
        title: `Log SparkyFitness ${trimApprovalText(String(args.type ?? "entry"), 24)} (${String(args.value ?? "?")})`,
        hostBadge: "sparkyfitness",
        previewArgs: {
          type: args.type,
          value: args.value,
          date: args.date,
          timestamp: args.timestamp,
        },
      };
    }
    case "sparkyfitness_log_workout": {
      const activity = trimApprovalText(String(args.activity_type ?? "?"), 80);
      const mins = String(args.duration_minutes ?? "?");
      const date = typeof args.date === "string" && args.date.trim() ? ` on ${args.date}` : "";
      return {
        summary: `Log SparkyFitness workout "${activity}" (${mins}m)${date}`,
        title: `Log SparkyFitness workout "${trimApprovalText(String(args.activity_type ?? "?"), 64)}"`,
        hostBadge: "sparkyfitness",
        previewArgs: {
          activity_type: args.activity_type,
          duration_minutes: args.duration_minutes,
          date: args.date,
          calories_burned: args.calories_burned,
          distance_km: args.distance_km,
          source_id: args.source_id,
        },
      };
    }
    case "sparkyfitness_log_food": {
      const meal = trimApprovalText(String(args.meal_type ?? "Meal"), 24);
      const label =
        typeof args.food_name === "string" && args.food_name.trim()
          ? `"${trimApprovalText(args.food_name, 72)}"`
          : args.food_id
            ? `food ${trimApprovalText(String(args.food_id), 48)}`
            : "?";
      const cals = typeof args.calories === "number" ? ` (${Math.round(args.calories)} kcal)` : "";
      const date = typeof args.date === "string" && args.date.trim() ? ` on ${args.date}` : "";
      return {
        summary: `Log SparkyFitness ${meal}: ${label}${cals}${date}`,
        title: `Log SparkyFitness ${meal}: ${label}`,
        hostBadge: "sparkyfitness",
        previewArgs: {
          meal_type: args.meal_type,
          date: args.date,
          food_name: args.food_name,
          food_id: args.food_id,
          calories: args.calories,
          protein: args.protein,
          carbs: args.carbs,
          fat: args.fat,
          quantity: args.quantity,
          unit: args.unit,
          notes: args.notes,
        },
      };
    }
    default:
      return null;
  }
}

export const sparkyFitnessIntegration: AgentExtension<SparkyFitnessConfig> = {
  id: "sparkyfitness",
  kind: "builtin",
  configKey: "sparkyfitness",
  configSchema: SparkyFitnessConfigSchema,
  applyEnvOverrides(config, env) {
    if (env.SPARKYFITNESS_BASE_URL?.trim()) {
      const sparkyUrl = env.SPARKYFITNESS_BASE_URL.trim();
      const err = validateSparkyFitnessBaseUrl(sparkyUrl, config.allow_insecure_local);
      if (err) {
        throw new Error(`Invalid SPARKYFITNESS_BASE_URL: ${err}`);
      }
      config.base_url = sparkyUrl;
    }
  },
  extension({ config }) {
    return defineExtension({
      name: "sparkyfitness",
      tools: createSparkyFitnessTools(config),
    });
  },
  labels: {
    sparkyfitness_nutrition_summary: { integrity: "trusted", confidentiality: "private" },
    sparkyfitness_workout_summary: { integrity: "trusted", confidentiality: "private" },
    sparkyfitness_goals_summary: { integrity: "trusted", confidentiality: "private" },
    sparkyfitness_food_search: { integrity: "untrusted", confidentiality: "private" },
    sparkyfitness_log_entry: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    sparkyfitness_log_workout: {
      integrity: "trusted",
      confidentiality: "private",
      sink: "mutation",
    },
    sparkyfitness_log_food: {
      integrity: "trusted",
      confidentiality: "private",
      sink: "mutation",
    },
  },
  toolGroups: [
    {
      id: "sparkyfitness",
      summary:
        "Read SparkyFitness nutrition, workout, and goal summaries, search foods/barcodes, and optionally log food entries, health entries, or workouts with Tier-2 approval",
      tools: [
        "sparkyfitness_nutrition_summary",
        "sparkyfitness_workout_summary",
        "sparkyfitness_goals_summary",
        "sparkyfitness_food_search",
        "sparkyfitness_log_entry",
        "sparkyfitness_log_workout",
        "sparkyfitness_log_food",
      ],
    },
  ],
  mutatingTools: SPARKYFITNESS_MUTATING_TOOLS,
  formatApproval: formatSparkyFitnessApproval,
  doctorChecks({ config, env }) {
    return checkHttpIntegration({
      name: "sparkyfitness",
      enabled: config.enabled,
      baseUrl: config.base_url,
      missingBaseUrlDetail:
        "enabled but sparkyfitness.base_url (or SPARKYFITNESS_BASE_URL) is not configured",
      tokenEnv: config.api_key_env,
      env,
      readyDetail: `ready (api key via ${config.api_key_env}; mutations=${config.allow_mutations ? "approval-gated" : "disabled"})`,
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
