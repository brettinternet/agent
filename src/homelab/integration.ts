import { existsSync } from "node:fs";
import { z } from "zod";
import { OptionalEnvNameSchema } from "../integrations/helpers.ts";
import { validateHomelabEndpointUrl } from "../integrations/http.ts";
import type { IntegrationModule } from "../integrations/types.ts";
import { createHomelabTools, HOMELAB_SUBSYSTEMS, validateHomelabStatusFilePath } from "./tools.ts";

const HomelabHttpEndpointSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: OptionalEnvNameSchema,
});

export const HomelabResticConfigSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: OptionalEnvNameSchema,
  status_file: z.string().max(512).default(""),
  max_age_hours: z.number().positive().max(720).default(36),
});

export const HomelabAdguardConfigSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: OptionalEnvNameSchema,
  username_env: OptionalEnvNameSchema.default("ADGUARD_USERNAME"),
  password_env: OptionalEnvNameSchema.default("ADGUARD_PASSWORD"),
});

export const HomelabConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().min(1000).max(60_000).default(8_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(8_000),
    docker: HomelabHttpEndpointSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
    }),
    scrutiny: HomelabHttpEndpointSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
    }),
    restic: HomelabResticConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
      status_file: "",
      max_age_hours: 36,
    }),
    adguard: HomelabAdguardConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
      username_env: "ADGUARD_USERNAME",
      password_env: "ADGUARD_PASSWORD",
    }),
  })
  .superRefine((val, ctx) => {
    for (const key of ["docker", "scrutiny", "adguard"] as const) {
      const sub = val[key];
      const trimmedUrl = sub.base_url.trim();
      if (sub.enabled && !trimmedUrl) {
        ctx.addIssue({
          code: "custom",
          path: [key, "base_url"],
          message: `homelab.${key}.base_url is required when homelab.${key}.enabled is true`,
        });
      } else if (trimmedUrl) {
        const err = validateHomelabEndpointUrl(
          trimmedUrl,
          sub.allow_insecure_local,
          `homelab.${key}.base_url`,
        );
        if (err) {
          ctx.addIssue({ code: "custom", path: [key, "base_url"], message: err });
        }
      }
    }

    const resticUrl = val.restic.base_url.trim();
    const resticFile = val.restic.status_file.trim();
    if (val.restic.enabled && !resticUrl && !resticFile) {
      ctx.addIssue({
        code: "custom",
        path: ["restic", "base_url"],
        message: "homelab.restic requires either base_url or status_file when enabled",
      });
    }
    if (resticUrl && resticFile) {
      ctx.addIssue({
        code: "custom",
        path: ["restic", "status_file"],
        message: "homelab.restic cannot set both base_url and status_file",
      });
    }
    if (resticUrl) {
      const err = validateHomelabEndpointUrl(
        resticUrl,
        val.restic.allow_insecure_local,
        "homelab.restic.base_url",
      );
      if (err) {
        ctx.addIssue({ code: "custom", path: ["restic", "base_url"], message: err });
      }
    }
    if (resticFile) {
      const err = validateHomelabStatusFilePath(resticFile);
      if (err) {
        ctx.addIssue({ code: "custom", path: ["restic", "status_file"], message: err });
      }
    }
  });

export type HomelabConfig = z.infer<typeof HomelabConfigSchema>;

export const homelabIntegration: IntegrationModule<HomelabConfig> = {
  id: "homelab",
  configKey: "homelab",
  configSchema: HomelabConfigSchema,
  toolGroups: [
    {
      id: "homelab",
      summary:
        "Strictly read-only homelab infrastructure health probes (`homelab_health`: Docker socket proxy containers/restarts, Scrutiny SMART drives, Restic backup freshness, AdGuard DNS summary)",
      tools: ["homelab_health"],
    },
  ],
  createTools({ config }) {
    return createHomelabTools({ config });
  },
  doctorCheck({ config, env }) {
    if (!config.enabled) return [];
    const enabledSubs: string[] = [];
    const warnings: string[] = [];

    for (const sub of HOMELAB_SUBSYSTEMS) {
      const cfg = config[sub];
      if (!cfg.enabled) continue;
      enabledSubs.push(sub);
      if (cfg.token_env && !env[cfg.token_env]?.trim()) {
        warnings.push(`${sub}: ${cfg.token_env} not set`);
      }
    }
    if (config.adguard.enabled && !config.adguard.token_env) {
      const userEnv = config.adguard.username_env;
      const passEnv = config.adguard.password_env;
      const hasUser = Boolean(userEnv && env[userEnv]?.trim());
      const hasPass = Boolean(passEnv && env[passEnv]?.trim());
      if (hasUser !== hasPass) {
        warnings.push(`adguard: both ${userEnv} and ${passEnv} must be set for Basic Auth`);
      }
    }
    if (config.restic.enabled && config.restic.status_file.trim()) {
      if (!existsSync(config.restic.status_file.trim())) {
        warnings.push("restic: status_file does not exist yet");
      }
    }

    if (enabledSubs.length === 0) {
      return [
        {
          name: "homelab",
          status: "warn",
          detail: "enabled but no subsystems (docker, scrutiny, restic, adguard) are enabled",
        },
      ];
    }
    if (warnings.length > 0) {
      return [
        {
          name: "homelab",
          status: "warn",
          detail: `subsystems=${enabledSubs.join(",")} (${warnings.join("; ")})`,
        },
      ];
    }
    return [
      {
        name: "homelab",
        status: "pass",
        detail: `configured (read-only; subsystems=${enabledSubs.join(",")})`,
      },
    ];
  },
  statusSummary(config) {
    return {
      enabled: config.enabled,
      enabledSubsystems: HOMELAB_SUBSYSTEMS.filter((sub) => config[sub].enabled),
    };
  },
};
