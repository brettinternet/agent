import { createHash } from "node:crypto";
import type { Scope } from "@unharness/protocol";

export const MAX_DEVICE_LABEL_LENGTH = 80;
export const MAX_DEVICE_UA_LENGTH = 256;
export const MAX_DEVICE_ORIGIN_LENGTH = 256;
export const MAX_DEVICE_IP_LENGTH = 64;

export interface DevicePairMetadata {
  label?: string | null;
  ip?: string | null;
  country?: string | null;
  userAgent?: string | null;
  origin?: string | null;
}

export interface DeviceSeenMetadata {
  ip?: string | null;
  country?: string | null;
  userAgent?: string | null;
}

export interface StoredDeviceDetails {
  device_id: string;
  device_name: string;
  label: string | null;
  scopes: Scope[];
  credential: "cookie" | "bearer";
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  paired_ip: string | null;
  last_seen_ip: string | null;
  paired_country: string | null;
  last_seen_country: string | null;
  paired_ua: string | null;
  last_seen_ua: string | null;
  paired_origin: string | null;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i];
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    }
  }
  return out;
}

/**
 * Validates and normalizes an operator-supplied device label (`agent pair --name`,
 * `agent devices rename`). Rejects empty strings and values longer than 80 chars.
 */
export function sanitizeDeviceLabel(raw: string): string {
  const cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) {
    throw new Error("Device name must not be empty");
  }
  if (cleaned.length > MAX_DEVICE_LABEL_LENGTH) {
    throw new Error(`Device name must be at most ${MAX_DEVICE_LABEL_LENGTH} characters`);
  }
  return cleaned;
}

/** Sanitizes an untrusted HTTP header for storage and structured logs (no control chars, bounded). */
export function sanitizeMetadataValue(
  raw: string | null | undefined,
  maxLen: number,
): string | null {
  if (!raw) return null;
  const cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

/** Accepts 2-character Cloudflare ISO/special country codes (`US`, `DE`, `T1`, etc.). */
export function sanitizeCountryCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toUpperCase();
  if (!/^[A-Z0-9]{2}$/.test(cleaned) || cleaned === "XX") {
    return null;
  }
  return cleaned;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Formats a concise human-readable client summary from a raw `User-Agent` header
 * (for `agent devices` and pairing audit logs).
 */
export function summarizeUserAgent(ua: string | null | undefined): string {
  const clean = sanitizeMetadataValue(ua, MAX_DEVICE_UA_LENGTH);
  if (!clean) return "unknown";

  const cliMatch =
    /^(curl\/[\w.-]+|Wget\/[\w.-]+|Bun\/[\w.-]+|python-requests\/[\w.-]+|python-httpx\/[\w.-]+|node-fetch\/[\w.-]+|undici\/[\w.-]+|Unharness[\w./-]*)/i.exec(
      clean,
    );
  if (cliMatch?.[1]) {
    return cliMatch[1];
  }

  let browser = "";
  if (/EdgA?\/|EdgiOS\//i.test(clean)) {
    browser = "Edge";
  } else if (/FxiOS\/|Firefox\//i.test(clean)) {
    browser = "Firefox";
  } else if (/CriOS\/|Chrome\//i.test(clean)) {
    browser = "Chrome";
  } else if (/Safari\//i.test(clean)) {
    browser = "Safari";
  }

  let platform = "";
  if (/iPhone/i.test(clean)) {
    platform = "iOS (iPhone)";
  } else if (/iPad/i.test(clean)) {
    platform = "iPadOS";
  } else if (/Android/i.test(clean)) {
    platform = "Android";
  } else if (/Macintosh|Mac OS X/i.test(clean)) {
    platform = "macOS";
  } else if (/Windows/i.test(clean)) {
    platform = "Windows";
  } else if (/Linux/i.test(clean)) {
    platform = "Linux";
  }

  if (browser && platform) return `${browser} / ${platform}`;
  if (browser) return browser;
  if (platform) return platform;
  return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
}

/** Combines operator label and client-supplied device name into a clear display label. */
export function formatDeviceDisplayName(
  device: Pick<StoredDeviceDetails, "label" | "device_name">,
): string {
  const label = device.label?.trim();
  const name = device.device_name.trim();
  if (label && name && label.toLowerCase() !== name.toLowerCase()) {
    return `${label} (${name})`;
  }
  return label || name || "(unnamed)";
}
