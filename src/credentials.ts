import { randomUUID } from "node:crypto";
import { constants, lstatSync, readFileSync } from "node:fs";
import { type FileHandle, open, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Credential, CredentialStore, OAuthCredential } from "@earendil-works/pi-ai";

export const STORED_OAUTH_PROVIDERS = ["openai", "openai-codex"] as const;
export type StoredOAuthProvider = (typeof STORED_OAUTH_PROVIDERS)[number];

const STORED_OAUTH_PROVIDER_SET = new Set<string>(STORED_OAUTH_PROVIDERS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AUTH_FILE_BYTES = 65_536;

interface AuthEnvelopeV2 {
  version: 2;
  deviceId?: string;
  providers: Partial<Record<StoredOAuthProvider, OAuthCredential>>;
}

export function isStoredOAuthProvider(provider: string): provider is StoredOAuthProvider {
  return STORED_OAUTH_PROVIDER_SET.has(provider);
}

function isValidOAuthCredential(value: unknown): value is OAuthCredential {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.type === "oauth" &&
    typeof rec.access === "string" &&
    rec.access.length > 0 &&
    typeof rec.refresh === "string" &&
    rec.refresh.length > 0 &&
    typeof rec.expires === "number" &&
    Number.isFinite(rec.expires)
  );
}

function parseAuthEnvelope(raw: unknown): AuthEnvelopeV2 {
  if (raw === null || raw === undefined) {
    return { version: 2, providers: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid OAuth credential");
  }
  const obj = raw as Record<string, unknown>;

  // Backward compatibility: legacy single-credential auth.json stored openai-codex directly.
  if (obj.type === "oauth") {
    if (!isValidOAuthCredential(obj)) {
      throw new Error("Invalid OAuth credential");
    }
    return { version: 2, providers: { "openai-codex": obj } };
  }

  if (
    obj.version !== 2 ||
    typeof obj.providers !== "object" ||
    obj.providers === null ||
    Array.isArray(obj.providers)
  ) {
    throw new Error("Invalid OAuth credential");
  }

  let deviceId: string | undefined;
  if (obj.deviceId !== undefined) {
    if (typeof obj.deviceId !== "string" || !UUID_RE.test(obj.deviceId)) {
      throw new Error("Invalid OAuth credential");
    }
    deviceId = obj.deviceId.toLowerCase();
  }

  const providers: Partial<Record<StoredOAuthProvider, OAuthCredential>> = {};
  for (const [provider, cred] of Object.entries(obj.providers as Record<string, unknown>)) {
    if (cred === undefined || cred === null) continue;
    if (!isStoredOAuthProvider(provider) || !isValidOAuthCredential(cred)) {
      throw new Error("Invalid OAuth credential");
    }
    providers[provider] = cred;
  }

  return {
    version: 2,
    ...(deviceId ? { deviceId } : {}),
    providers,
  };
}

export interface StoredOAuthInspection {
  readonly providers: ReadonlySet<StoredOAuthProvider>;
  readonly error?: string;
}

/**
 * Read-only inspection of `.state/auth.json` without acquiring the exclusive daemon lock.
 * Used by `doctor` and readiness checks. Never exposes token material.
 */
export function inspectStoredOAuthProviders(stateDir: string): StoredOAuthInspection {
  const path = join(stateDir, "auth.json");
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { providers: new Set() };
    }
    return {
      providers: new Set(),
      error: error instanceof Error ? error.message : "Failed to inspect auth.json",
    };
  }
  const uid = process.getuid?.();
  if (
    info.isSymbolicLink() ||
    !info.isFile() ||
    info.nlink !== 1 ||
    (uid !== undefined && info.uid !== uid) ||
    (info.mode & 0o077) !== 0 ||
    info.size > MAX_AUTH_FILE_BYTES
  ) {
    return { providers: new Set(), error: "Unsafe auth.json permissions or file type" };
  }
  try {
    const parsed = parseAuthEnvelope(JSON.parse(readFileSync(path, "utf8")));
    const providers = new Set<StoredOAuthProvider>();
    for (const key of STORED_OAUTH_PROVIDERS) {
      if (parsed.providers[key]) providers.add(key);
    }
    return { providers };
  } catch (error) {
    return {
      providers: new Set(),
      error: error instanceof Error ? error.message : "Invalid auth.json",
    };
  }
}

// Only constructed by openStore under its process-wide ownership lock.
export function credentialsForOwnedStore(directory: string) {
  const path = join(directory, "auth.json");
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;

  function serial<T>(operation: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error("Credential store is closed"));
    const next = tail.then(operation);
    tail = next.catch(() => {});
    return next;
  }

  async function loadEnvelope(): Promise<AuthEnvelopeV2> {
    let file: FileHandle;
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 2, providers: {} };
      }
      throw error;
    }
    try {
      const info = await file.stat();
      const uid = process.getuid?.();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        (uid !== undefined && info.uid !== uid) ||
        (info.mode & 0o077) !== 0 ||
        info.size > MAX_AUTH_FILE_BYTES
      ) {
        throw new Error("Unsafe credential file");
      }
      const value = JSON.parse(await file.readFile("utf8"));
      return parseAuthEnvelope(value);
    } finally {
      await file.close();
    }
  }

  async function saveEnvelope(envelope: AuthEnvelopeV2): Promise<void> {
    const validated = parseAuthEnvelope(envelope);
    const encoded = JSON.stringify(validated);
    if (Buffer.byteLength(encoded) > MAX_AUTH_FILE_BYTES) {
      throw new Error("Invalid OAuth credential");
    }
    const temporary = `${path}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(encoded);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  }

  const credentials: CredentialStore = {
    read: (provider, options) =>
      serial(async () => {
        options?.signal?.throwIfAborted();
        if (!isStoredOAuthProvider(provider)) return undefined;
        const envelope = await loadEnvelope();
        return envelope.providers[provider];
      }),
    list: (options) =>
      serial(async () => {
        options?.signal?.throwIfAborted();
        const envelope = await loadEnvelope();
        return STORED_OAUTH_PROVIDERS.filter((provider) =>
          Boolean(envelope.providers[provider]),
        ).map((providerId) => ({ providerId, type: "oauth" as const }));
      }),
    modify: (provider, update, options) =>
      serial(async () => {
        options?.signal?.throwIfAborted();
        if (!isStoredOAuthProvider(provider)) {
          throw new Error("Unsupported stored provider");
        }
        const envelope = await loadEnvelope();
        const current = envelope.providers[provider];
        const changed: Credential | undefined = await update(current);
        options?.signal?.throwIfAborted();
        if (changed !== undefined) {
          if (changed.type !== "oauth" || !isValidOAuthCredential(changed)) {
            throw new Error("OAuth credential required");
          }
          envelope.providers[provider] = changed;
          await saveEnvelope(envelope);
        }
        return changed ?? current;
      }),
    delete: (provider, options) =>
      serial(async () => {
        options?.signal?.throwIfAborted();
        if (!isStoredOAuthProvider(provider)) return;
        const envelope = await loadEnvelope();
        if (envelope.providers[provider] !== undefined) {
          delete envelope.providers[provider];
          await saveEnvelope(envelope);
        }
      }),
  };

  async function ensureDeviceId(): Promise<string> {
    return serial(async () => {
      const envelope = await loadEnvelope();
      if (envelope.deviceId) return envelope.deviceId;
      const deviceId = randomUUID().toLowerCase();
      envelope.deviceId = deviceId;
      await saveEnvelope(envelope);
      return deviceId;
    });
  }

  return {
    credentials,
    ensureDeviceId,
    async close() {
      closed = true;
      await tail;
    },
  };
}
