import { z } from "zod";
import { isLoopbackHost } from "./http.ts";
import type { IntegrationDoctorCheck } from "./types.ts";

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const OptionalEnvNameSchema = z
  .string()
  .refine((v) => v === "" || ENV_NAME_RE.test(v), "invalid env variable name")
  .default("");

export function validateIntegrationHttpUrl(
  rawUrl: string,
  allowInsecureLocal: boolean,
  label: string,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `${label} must be a valid URL`;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return `${label} must use https:// or http://`;
  }
  if (parsed.username || parsed.password) {
    return `${label} must not contain embedded credentials`;
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureLocal) {
    return `${label} using http:// requires a loopback host or allow_insecure_local: true`;
  }
  if (parsed.search || parsed.hash) {
    return `${label} must not contain query parameters or fragments`;
  }
  return null;
}

export function trimApprovalText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

export interface HttpIntegrationDoctorOptions {
  readonly name: string;
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly missingBaseUrlDetail: string;
  readonly tokenEnv: string;
  readonly missingTokenDetail?: string;
  readonly env: Record<string, string | undefined>;
  readonly readyDetail: string;
}

/** Shared doctor check for standard enabled + base_url + token_env HTTP integrations. */
export function checkHttpIntegration(
  options: HttpIntegrationDoctorOptions,
): IntegrationDoctorCheck[] {
  if (!options.enabled) return [];
  const trimmedUrl = options.baseUrl.trim();
  if (!trimmedUrl) {
    return [
      {
        name: options.name,
        status: "fail",
        detail: options.missingBaseUrlDetail,
      },
    ];
  }
  const hasToken = Boolean(options.env[options.tokenEnv]?.trim());
  if (!hasToken) {
    return [
      {
        name: options.name,
        status: "fail",
        detail:
          options.missingTokenDetail ?? `enabled but ${options.tokenEnv} is not set in .env.local`,
      },
    ];
  }
  return [
    {
      name: options.name,
      status: "pass",
      detail: options.readyDetail,
    },
  ];
}
