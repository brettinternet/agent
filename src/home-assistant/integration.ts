import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import { checkHttpIntegration, ENV_NAME_RE } from "../integrations/helpers.ts";
import { validateHomelabEndpointUrl } from "../integrations/http.ts";
import {
  createHomeAssistantTools,
  HA_DOMAIN_RE,
  HA_ENTITY_ID_RE,
  HA_SERVICE_REF_RE,
  validateHomeAssistantServiceCall,
} from "./tools.ts";

export const HomeAssistantConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    base_url: z.string().max(2048).default(""),
    allow_insecure_local: z.boolean().default(false),
    token_env: z
      .string()
      .regex(ENV_NAME_RE, "invalid env variable name")
      .default("HOME_ASSISTANT_TOKEN"),
    timeout_ms: z.number().int().min(1000).max(60_000).default(10_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(8_000),
    allowed_domains: z
      .array(z.string().regex(HA_DOMAIN_RE, "invalid Home Assistant domain"))
      .max(64)
      .default([]),
    allow_services: z
      .array(z.string().regex(HA_SERVICE_REF_RE, "must be domain.service"))
      .max(128)
      .default([]),
    allow_entities: z
      .array(z.string().regex(HA_ENTITY_ID_RE, "must be domain.object_id"))
      .max(256)
      .default([]),
  })
  .superRefine((val, ctx) => {
    const trimmedUrl = val.base_url.trim();
    if (val.enabled && !trimmedUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["base_url"],
        message: "home_assistant.base_url is required when home_assistant.enabled is true",
      });
      return;
    }
    if (trimmedUrl) {
      const err = validateHomelabEndpointUrl(
        trimmedUrl,
        val.allow_insecure_local,
        "home_assistant.base_url",
      );
      if (err) {
        ctx.addIssue({ code: "custom", path: ["base_url"], message: err });
      }
    }
  });

export type HomeAssistantConfig = z.infer<typeof HomeAssistantConfigSchema>;

function formatHomeAssistantApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  if (toolName !== "ha_call_service") return null;
  const domain = typeof args.domain === "string" ? args.domain.trim() : "?";
  const service = typeof args.service === "string" ? args.service.trim() : "?";
  const targets: string[] = [];
  if (typeof args.entity_id === "string" && args.entity_id.trim()) {
    targets.push(args.entity_id.trim());
  } else if (Array.isArray(args.entity_id)) {
    for (const item of args.entity_id) {
      if (typeof item === "string" && item.trim()) targets.push(item.trim());
    }
  }
  if (typeof args.area_id === "string" && args.area_id.trim()) {
    targets.push(`area:${args.area_id.trim()}`);
  }
  const targetStr =
    targets.length > 0
      ? ` on ${targets.slice(0, 4).join(", ")}${targets.length > 4 ? ` (+${targets.length - 4} more)` : ""}`
      : "";
  const summary = `Call Home Assistant service ${domain}.${service}${targetStr}`;
  return {
    summary,
    title: summary,
    hostBadge: "home_assistant",
    previewArgs: {
      domain: args.domain,
      service: args.service,
      entity_id: args.entity_id,
      area_id: args.area_id,
      service_data: args.service_data,
    },
  };
}

export const homeAssistantIntegration: AgentExtension<HomeAssistantConfig> = {
  id: "home_assistant",
  kind: "builtin",
  configKey: "home_assistant",
  statusKey: "homeAssistant",
  configSchema: HomeAssistantConfigSchema,
  extension({ config }) {
    return defineExtension({
      name: "home_assistant",
      tools: createHomeAssistantTools({ config }),
    });
  },
  labels: {
    ha_query: { integrity: "trusted", confidentiality: "private" },
    ha_call_service: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  },
  toolGroups: [
    {
      id: "home_assistant",
      summary:
        "Read-only Home Assistant state, summary, presence, and history queries (`ha_query`) and Tier-2 approval-gated allowlisted service calls (`ha_call_service`)",
      tools: ["ha_query", "ha_call_service"],
    },
  ],
  mutatingTools: ["ha_call_service"],
  formatApproval: formatHomeAssistantApproval,
  requireConfiguredForMutation: true,
  validateMutation(toolName, args, { config }) {
    if (toolName !== "ha_call_service" || !config) return { ok: true };
    return validateHomeAssistantServiceCall(config, args);
  },
  doctorChecks({ config, env }) {
    if (!config.enabled) return [];
    let origin = config.base_url;
    try {
      origin = new URL(config.base_url).origin;
    } catch {
      // Keep raw string if somehow invalid
    }
    const scopeDetail = `domains=${config.allowed_domains.length || "all"}, allow_services=${config.allow_services.length}`;
    return checkHttpIntegration({
      name: "home_assistant",
      enabled: config.enabled,
      baseUrl: config.base_url,
      missingBaseUrlDetail:
        "home_assistant.base_url is required when home_assistant.enabled is true",
      tokenEnv: config.token_env,
      missingTokenDetail: `enabled (${origin}) but ${config.token_env} is missing in .env.local`,
      env,
      readyDetail: `configured (${origin}; ${scopeDetail})`,
    });
  },
  statusSummary(config) {
    return {
      enabled: config.enabled,
      allowedDomainsCount: config.allowed_domains.length,
      allowServicesCount: config.allow_services.length,
    };
  },
};
