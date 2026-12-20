import { resolve } from "node:path";
import { z } from "zod";

export const HOST_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const TRUST_PROFILES = ["standard", "restricted"] as const;
export type TrustProfile = (typeof TRUST_PROFILES)[number];
export const TrustProfileSchema = z.enum(TRUST_PROFILES);

export const HostConfigSchema = z.object({
  trust_profile: TrustProfileSchema.default("standard"),
});
export type HostConfig = z.infer<typeof HostConfigSchema>;

export interface HostTrustEntry {
  readonly host: string;
  readonly trustProfile?: TrustProfile;
  readonly source: string;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function resolveLocalPath(rootDir: string, configured: string): string | null {
  const trimmed = configured.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("~/")) {
    const home = process.env.HOME;
    if (!home) throw new Error("HOME is not set");
    return resolve(home, trimmed.slice(2));
  }
  return resolve(rootDir, trimmed);
}

export function isValidTimezone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function defaultHostTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimezone(tz)) return tz;
  } catch {
    // Fall back to UTC if host timezone lookup fails.
  }
  return "UTC";
}
