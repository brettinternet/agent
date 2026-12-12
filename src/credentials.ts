import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";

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

  async function load(): Promise<Credential | undefined> {
    let file: FileHandle;
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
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
        info.size > 65_536
      ) {
        throw new Error("Unsafe credential file");
      }
      const value = JSON.parse(await file.readFile("utf8"));
      if (value === null) return undefined;
      if (
        value.type !== "oauth" ||
        typeof value.access !== "string" ||
        typeof value.refresh !== "string" ||
        !Number.isFinite(value.expires)
      ) {
        throw new Error("Invalid OAuth credential");
      }
      return value;
    } finally {
      await file.close();
    }
  }

  async function save(value: Credential | undefined) {
    const encoded = JSON.stringify(value ?? null);
    if (
      Buffer.byteLength(encoded) > 65_536 ||
      (value !== undefined &&
        (value.type !== "oauth" ||
          typeof value.access !== "string" ||
          typeof value.refresh !== "string" ||
          !Number.isFinite(value.expires)))
    ) {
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
        return provider === "openai-codex" ? load() : undefined;
      }),
    list: (options) =>
      serial(async () => {
        options?.signal?.throwIfAborted();
        return (await load()) ? [{ providerId: "openai-codex", type: "oauth" as const }] : [];
      }),
    modify: (provider, update, options) =>
      serial(async () => {
        options?.signal?.throwIfAborted();
        if (provider !== "openai-codex") {
          throw new Error("Unsupported stored provider");
        }
        const current = await load();
        const changed = await update(current);
        options?.signal?.throwIfAborted();
        if (changed !== undefined) {
          if (changed.type !== "oauth") {
            throw new Error("OAuth credential required");
          }
          await save(changed);
        }
        return changed ?? current;
      }),
    delete: (provider, options) =>
      serial(async () => {
        options?.signal?.throwIfAborted();
        if (provider === "openai-codex") {
          await load();
          await save(undefined);
        }
      }),
  };

  return {
    credentials,
    async close() {
      closed = true;
      await tail;
    },
  };
}
