import { existsSync } from "node:fs";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension } from "../extensions/types.ts";
import { OptionalEnvNameSchema } from "../integrations/helpers.ts";
import { validateHomelabEndpointUrl } from "../integrations/http.ts";
import { createHomelabTools, HOMELAB_SUBSYSTEMS, validateHomelabStatusFilePath } from "./tools.ts";

const HomelabHttpEndpointSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: OptionalEnvNameSchema,
});

const DockerContainerPatternSchema = z.string().trim().min(1).max(128);

export const HomelabDockerConfigSchema = HomelabHttpEndpointSchema.extend({
  allow_logs: z.boolean().default(false),
  allowed_containers: z.array(DockerContainerPatternSchema).max(100).default([]),
  deny_containers: z
    .array(DockerContainerPatternSchema)
    .max(100)
    .default(["agent", "vaultwarden", "vaultwarden-backup"]),
  max_log_lines: z.number().int().min(1).max(500).default(200),
  max_log_chars: z.number().int().min(500).max(32_000).default(10_000),
});

export const HomelabHealthchecksProjectSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "healthchecks project name must match ^[a-zA-Z0-9._-]+$"),
  api_key_env: OptionalEnvNameSchema.refine(
    (value) => value.length > 0,
    "healthchecks project api_key_env is required",
  ),
});

export const HomelabHealthchecksConfigSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  api_key_env: OptionalEnvNameSchema.default("HEALTHCHECKS_API_KEY"),
  projects: z.array(HomelabHealthchecksProjectSchema).max(20).default([]),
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

export const HomelabHostLogSourceSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[a-z][a-z0-9_-]{0,31}$/, "host_logs source name must match ^[a-z][a-z0-9_-]{0,31}$"),
    path: z.string().trim().min(1).max(512),
    kind: z.enum(["file", "dir"]).default("file"),
    default_match: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const HomelabHostLogsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    sources: z.array(HomelabHostLogSourceSchema).max(20).default([]),
    max_lines: z.number().int().min(1).max(500).default(200),
    max_chars: z.number().int().min(500).max(32_000).default(12_000),
    max_list_files: z.number().int().min(1).max(50).default(20),
  })
  .strict();

export const HomelabConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().min(1000).max(60_000).default(8_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(8_000),
    docker: HomelabDockerConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "",
      allow_logs: false,
      allowed_containers: [],
      deny_containers: ["agent", "vaultwarden", "vaultwarden-backup"],
      max_log_lines: 200,
      max_log_chars: 10_000,
    }),
    healthchecks: HomelabHealthchecksConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      api_key_env: "HEALTHCHECKS_API_KEY",
      projects: [],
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
    host_logs: HomelabHostLogsConfigSchema.default({
      enabled: false,
      sources: [],
      max_lines: 200,
      max_chars: 12_000,
      max_list_files: 20,
    }),
  })
  .superRefine((val, ctx) => {
    for (const key of ["docker", "scrutiny", "adguard", "healthchecks"] as const) {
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

    const seenHcProjects = new Set<string>();
    for (let i = 0; i < val.healthchecks.projects.length; i++) {
      const proj = val.healthchecks.projects[i];
      if (!proj) continue;
      const lower = proj.name.toLowerCase();
      if (seenHcProjects.has(lower)) {
        ctx.addIssue({
          code: "custom",
          path: ["healthchecks", "projects", i, "name"],
          message: `duplicate healthchecks project name: "${proj.name}"`,
        });
      }
      seenHcProjects.add(lower);
    }

    const seenHostLogSources = new Set<string>();
    for (let i = 0; i < val.host_logs.sources.length; i++) {
      const src = val.host_logs.sources[i];
      if (!src) continue;
      const lower = src.name.toLowerCase();
      if (seenHostLogSources.has(lower)) {
        ctx.addIssue({
          code: "custom",
          path: ["host_logs", "sources", i, "name"],
          message: `duplicate host_logs source name: "${src.name}"`,
        });
      }
      seenHostLogSources.add(lower);
      const pathErr = validateHomelabStatusFilePath(src.path);
      if (pathErr) {
        ctx.addIssue({
          code: "custom",
          path: ["host_logs", "sources", i, "path"],
          message: pathErr.replace(
            "homelab.restic.status_file",
            `homelab.host_logs.sources[${i}].path`,
          ),
        });
      }
    }
  });

export type HomelabConfig = z.infer<typeof HomelabConfigSchema>;

export const homelabIntegration: AgentExtension<HomelabConfig> = {
  id: "homelab",
  kind: "builtin",
  configKey: "homelab",
  configSchema: HomelabConfigSchema,
  extension({ config }) {
    return defineExtension({
      name: "homelab",
      tools: createHomelabTools({ config }),
    });
  },
  labels: {
    homelab_health: { integrity: "trusted", confidentiality: "private" },
    homelab_healthcheck_detail: { integrity: "trusted", confidentiality: "private" },
    homelab_docker_logs: { integrity: "untrusted", confidentiality: "private" },
    homelab_host_logs: { integrity: "untrusted", confidentiality: "private" },
  },
  toolGroups: [
    {
      id: "homelab",
      summary:
        "Strictly read-only homelab infrastructure health probes (`homelab_health`: Docker socket proxy containers/restarts, Scrutiny SMART drives, Restic backup freshness, AdGuard DNS summary, Healthchecks; `homelab_healthcheck_detail` for check flips/pings, opt-in `homelab_docker_logs` for allowlisted container logs, opt-in `homelab_host_logs` for allowlisted read-only host log files/directories)",
      tools: [
        "homelab_health",
        "homelab_healthcheck_detail",
        "homelab_docker_logs",
        "homelab_host_logs",
      ],
    },
  ],
  doctorChecks({ config, env }) {
    if (!config.enabled) return [];
    const enabledSubs: string[] = [];
    const warnings: string[] = [];

    for (const sub of HOMELAB_SUBSYSTEMS) {
      const cfg = config[sub];
      if (!cfg.enabled) continue;
      enabledSubs.push(sub);
      if (sub === "healthchecks") {
        if (config.healthchecks.projects.length > 0) {
          for (const proj of config.healthchecks.projects) {
            if (!env[proj.api_key_env]?.trim()) {
              warnings.push(`healthchecks(${proj.name}): ${proj.api_key_env} not set`);
            }
          }
        } else if (
          config.healthchecks.api_key_env &&
          !env[config.healthchecks.api_key_env]?.trim()
        ) {
          warnings.push(`healthchecks: ${config.healthchecks.api_key_env} not set`);
        }
        continue;
      }
      const credentialEnv = config[sub].token_env;
      if (credentialEnv && !env[credentialEnv]?.trim()) {
        warnings.push(`${sub}: ${credentialEnv} not set`);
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

    if (config.docker.enabled && config.docker.allow_logs) {
      if (config.docker.allowed_containers.length === 0) {
        warnings.push("docker: allow_logs is on but allowed_containers is empty (fail-closed)");
      }
    }

    if (config.host_logs.enabled) {
      if (config.host_logs.sources.length === 0) {
        warnings.push("host_logs: enabled but sources is empty (fail-closed)");
      } else {
        for (const src of config.host_logs.sources) {
          if (!existsSync(src.path)) {
            warnings.push(`host_logs(${src.name}): path does not exist`);
          }
        }
      }
    }

    if (enabledSubs.length === 0) {
      return [
        {
          name: "homelab",
          status: "warn",
          detail:
            "enabled but no subsystems (docker, scrutiny, restic, adguard, healthchecks) are enabled",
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
