import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Type, validateToolArguments } from "@earendil-works/pi-ai";
import type { ToolSchemaSizeReport } from "../tool-groups.ts";

export interface McpCachedToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpDescriptorLimits {
  readonly maxToolDescriptionChars: number;
  readonly maxPropertyDescriptionChars: number;
  readonly maxToolSchemaChars: number;
  readonly maxServerSchemaChars: number;
  readonly maxSchemaDepth: number;
  readonly coldDiscoveryTimeoutMs: number;
}

export const MCP_DESCRIPTOR_LIMITS: McpDescriptorLimits = {
  maxToolDescriptionChars: 1_024,
  maxPropertyDescriptionChars: 256,
  maxToolSchemaChars: 8_192,
  maxServerSchemaChars: 65_536,
  maxSchemaDepth: 16,
  coldDiscoveryTimeoutMs: 5_000,
};

const VALID_JSON_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return Number.isFinite(value) ? (Object.is(value, -0) ? "0" : JSON.stringify(value)) : "null";
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
      }
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
    }
    default:
      return "null";
  }
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function validateAndSanitizeSchemaNode(
  node: unknown,
  limits: McpDescriptorLimits,
  mode: "cap" | "strict",
  depth: number,
  isRoot: boolean,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  if (depth > limits.maxSchemaDepth) {
    return { ok: false, reason: `schema depth exceeds max (${limits.maxSchemaDepth})` };
  }
  if (!isPlainRecord(node)) {
    return { ok: false, reason: "schema node must be a plain object" };
  }

  if (isRoot && node.type !== "object") {
    return { ok: false, reason: 'root inputSchema must have type "object"' };
  }

  if ("type" in node && node.type !== undefined) {
    if (typeof node.type === "string") {
      if (!VALID_JSON_SCHEMA_TYPES.has(node.type)) {
        return { ok: false, reason: `invalid schema type "${node.type}"` };
      }
    } else if (Array.isArray(node.type)) {
      if (
        node.type.length === 0 ||
        !node.type.every((t) => typeof t === "string" && VALID_JSON_SCHEMA_TYPES.has(t))
      ) {
        return { ok: false, reason: "invalid schema type array" };
      }
    } else {
      return { ok: false, reason: "schema type must be a string or string array" };
    }
  }

  if ("$ref" in node && node.$ref !== undefined) {
    if (typeof node.$ref !== "string" || !node.$ref.startsWith("#/")) {
      return { ok: false, reason: "external or invalid $ref is disallowed" };
    }
  }

  if ("required" in node && node.required !== undefined) {
    if (!Array.isArray(node.required) || !node.required.every((r) => typeof r === "string")) {
      return { ok: false, reason: "schema required must be an array of strings" };
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) continue;

    if (key === "description") {
      if (typeof value !== "string") {
        return { ok: false, reason: "schema description must be a string" };
      }
      const cap = isRoot ? limits.maxToolDescriptionChars : limits.maxPropertyDescriptionChars;
      if (mode === "strict" && value.length > cap) {
        return {
          ok: false,
          reason: `schema description length (${value.length}) exceeds cap (${cap})`,
        };
      }
      out[key] = mode === "cap" ? truncateText(value, cap) : value;
      continue;
    }

    if (key === "properties" || key === "$defs" || key === "definitions") {
      if (!isPlainRecord(value)) {
        return { ok: false, reason: `schema ${key} must be an object` };
      }
      const mapped: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        const res = validateAndSanitizeSchemaNode(propSchema, limits, mode, depth + 1, false);
        if (!res.ok) return { ok: false, reason: `${key}.${propName}: ${res.reason}` };
        mapped[propName] = res.value;
      }
      out[key] = mapped;
      continue;
    }

    if (key === "additionalProperties") {
      if (typeof value === "boolean") {
        out[key] = value;
      } else {
        const res = validateAndSanitizeSchemaNode(value, limits, mode, depth + 1, false);
        if (!res.ok) return { ok: false, reason: `additionalProperties: ${res.reason}` };
        out[key] = res.value;
      }
      continue;
    }

    if (key === "items") {
      if (Array.isArray(value)) {
        const arr: Record<string, unknown>[] = [];
        for (let i = 0; i < value.length; i += 1) {
          const res = validateAndSanitizeSchemaNode(value[i], limits, mode, depth + 1, false);
          if (!res.ok) return { ok: false, reason: `items[${i}]: ${res.reason}` };
          arr.push(res.value);
        }
        out[key] = arr;
      } else {
        const res = validateAndSanitizeSchemaNode(value, limits, mode, depth + 1, false);
        if (!res.ok) return { ok: false, reason: `items: ${res.reason}` };
        out[key] = res.value;
      }
      continue;
    }

    if (key === "anyOf" || key === "oneOf" || key === "allOf") {
      if (!Array.isArray(value)) {
        return { ok: false, reason: `schema ${key} must be an array` };
      }
      const arr: Record<string, unknown>[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const res = validateAndSanitizeSchemaNode(value[i], limits, mode, depth + 1, false);
        if (!res.ok) return { ok: false, reason: `${key}[${i}]: ${res.reason}` };
        arr.push(res.value);
      }
      out[key] = arr;
      continue;
    }

    out[key] = value;
  }

  return { ok: true, value: out };
}

function verifySchemaCompiles(schema: Record<string, unknown>): string | null {
  try {
    validateToolArguments(
      {
        name: "__mcp_schema_probe__",
        description: "",
        parameters: Type.Unsafe<Record<string, unknown>>(schema),
      },
      {
        type: "toolCall",
        id: "probe",
        name: "__mcp_schema_probe__",
        arguments: {},
      },
    );
    return null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.startsWith('Validation failed for tool "__mcp_schema_probe__":')) {
      return null;
    }
    return `schema failed validator compilation: ${msg}`;
  }
}

export function validateMcpToolDescriptor(
  raw: unknown,
  limits: McpDescriptorLimits = MCP_DESCRIPTOR_LIMITS,
  mode: "cap" | "strict" = "strict",
):
  | { readonly ok: true; readonly descriptor: McpCachedToolDescriptor; readonly totalChars: number }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "descriptor must be an object" };
  }
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    return { ok: false, reason: "descriptor missing non-empty string name" };
  }
  const name = raw.name.trim();

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      return { ok: false, reason: `tool "${name}" description must be a string` };
    }
    if (mode === "strict" && raw.description.length > limits.maxToolDescriptionChars) {
      return {
        ok: false,
        reason: `tool "${name}" description length (${raw.description.length}) exceeds cap (${limits.maxToolDescriptionChars})`,
      };
    }
    description =
      mode === "cap"
        ? truncateText(raw.description, limits.maxToolDescriptionChars)
        : raw.description;
  }

  if (!isPlainRecord(raw.inputSchema)) {
    return { ok: false, reason: `tool "${name}" is missing a valid object inputSchema` };
  }

  const schemaResult = validateAndSanitizeSchemaNode(raw.inputSchema, limits, mode, 0, true);
  if (!schemaResult.ok) {
    return { ok: false, reason: `tool "${name}" invalid inputSchema: ${schemaResult.reason}` };
  }

  let schemaJson: string;
  try {
    schemaJson = JSON.stringify(schemaResult.value);
  } catch {
    return { ok: false, reason: `tool "${name}" inputSchema is not JSON-serializable` };
  }
  if (schemaJson.length > limits.maxToolSchemaChars) {
    return {
      ok: false,
      reason: `tool "${name}" inputSchema size (${schemaJson.length} chars) exceeds per-tool cap (${limits.maxToolSchemaChars})`,
    };
  }

  const compileErr = verifySchemaCompiles(schemaResult.value);
  if (compileErr) {
    return { ok: false, reason: `tool "${name}" ${compileErr}` };
  }

  const descriptor: McpCachedToolDescriptor = {
    name,
    ...(description !== undefined ? { description } : {}),
    inputSchema: schemaResult.value,
  };
  const totalChars = name.length + (description?.length ?? 0) + schemaJson.length;
  return { ok: true, descriptor, totalChars };
}

export function computeDescriptorSetHash(descriptors: readonly McpCachedToolDescriptor[]): string {
  const sorted = [...descriptors].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash("sha256").update(canonicalJson(sorted)).digest("hex");
}

function mergeLimits(overrides?: Partial<McpDescriptorLimits>): McpDescriptorLimits {
  return overrides ? { ...MCP_DESCRIPTOR_LIMITS, ...overrides } : MCP_DESCRIPTOR_LIMITS;
}

function filterAndValidateDescriptors(
  rawList: readonly unknown[],
  allowSet: ReadonlySet<string>,
  limits: McpDescriptorLimits,
  mode: "cap" | "strict",
): {
  readonly descriptors: McpCachedToolDescriptor[];
  readonly rejected: string[];
  readonly serverChars: number;
} {
  const candidates: Array<{ descriptor: McpCachedToolDescriptor; totalChars: number }> = [];
  const seen = new Set<string>();
  const rejected: string[] = [];

  for (const item of rawList) {
    if (!isPlainRecord(item) || typeof item.name !== "string") {
      rejected.push("malformed descriptor entry");
      continue;
    }
    const name = item.name.trim();
    if (!allowSet.has(name)) {
      if (mode === "strict") {
        rejected.push(`non-allowlisted cached tool "${name}" ignored`);
      }
      continue;
    }
    if (seen.has(name)) continue;
    seen.add(name);

    const validated = validateMcpToolDescriptor(item, limits, mode);
    if (!validated.ok) {
      rejected.push(validated.reason);
      continue;
    }
    candidates.push({ descriptor: validated.descriptor, totalChars: validated.totalChars });
  }

  candidates.sort((a, b) =>
    a.descriptor.name < b.descriptor.name ? -1 : a.descriptor.name > b.descriptor.name ? 1 : 0,
  );

  const descriptors: McpCachedToolDescriptor[] = [];
  let serverChars = 0;
  for (const entry of candidates) {
    if (serverChars + entry.totalChars > limits.maxServerSchemaChars) {
      rejected.push(
        `tool "${entry.descriptor.name}" skipped: server schema size would exceed cap (${limits.maxServerSchemaChars} chars)`,
      );
      continue;
    }
    serverChars += entry.totalChars;
    descriptors.push(entry.descriptor);
  }

  return { descriptors, rejected, serverChars };
}

export interface McpDescriptorReadResult {
  readonly found: boolean;
  readonly descriptors: readonly McpCachedToolDescriptor[];
  readonly descriptorHash: string | null;
  readonly discoveredAt: number | null;
  readonly missingTools: readonly string[];
  readonly rejected: readonly string[];
}

export interface McpDescriptorWriteResult {
  readonly descriptors: readonly McpCachedToolDescriptor[];
  readonly descriptorHash: string;
  readonly previousHash: string | null;
  readonly changed: boolean;
  readonly missingTools: readonly string[];
  readonly rejected: readonly string[];
}

export interface McpDescriptorCacheSummary {
  readonly serverName: string;
  readonly toolNames: readonly string[];
  readonly descriptorCount: number;
  readonly schemaChars: number;
  readonly descriptorHash: string;
  readonly discoveredAt: number;
}

interface CacheRow {
  server_name: string;
  descriptors_json: string;
  descriptor_hash: string;
  discovered_at: number;
  updated_at: number;
}

export class McpDescriptorCache {
  constructor(private readonly db: Database) {
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_descriptor_cache (
        server_name TEXT PRIMARY KEY,
        descriptors_json TEXT NOT NULL,
        descriptor_hash TEXT NOT NULL,
        discovered_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  read(
    serverName: string,
    allowTools: ReadonlySet<string>,
    limitsOverrides?: Partial<McpDescriptorLimits>,
  ): McpDescriptorReadResult {
    const limits = mergeLimits(limitsOverrides);
    const row = this.db
      .prepare(
        "SELECT server_name, descriptors_json, descriptor_hash, discovered_at, updated_at FROM mcp_descriptor_cache WHERE server_name = ?",
      )
      .get(serverName) as CacheRow | null;
    if (!row) {
      return {
        found: false,
        descriptors: [],
        descriptorHash: null,
        discoveredAt: null,
        missingTools: [],
        rejected: [],
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(row.descriptors_json);
    } catch {
      return {
        found: true,
        descriptors: [],
        descriptorHash: null,
        discoveredAt: row.discovered_at,
        missingTools: [...allowTools],
        rejected: [`cached descriptors_json for "${serverName}" is malformed JSON`],
      };
    }

    if (!Array.isArray(parsed)) {
      return {
        found: true,
        descriptors: [],
        descriptorHash: null,
        discoveredAt: row.discovered_at,
        missingTools: [...allowTools],
        rejected: [`cached descriptors_json for "${serverName}" is not an array`],
      };
    }

    const { descriptors, rejected } = filterAndValidateDescriptors(
      parsed,
      allowTools,
      limits,
      "strict",
    );
    const present = new Set(descriptors.map((d) => d.name));
    const missingTools = [...allowTools].filter((name) => !present.has(name));
    const descriptorHash = computeDescriptorSetHash(descriptors);

    return {
      found: true,
      descriptors,
      descriptorHash,
      discoveredAt: row.discovered_at,
      missingTools,
      rejected,
    };
  }

  write(
    serverName: string,
    discovered: readonly unknown[],
    allowTools: ReadonlySet<string>,
    limitsOverrides?: Partial<McpDescriptorLimits>,
    now = Date.now(),
  ): McpDescriptorWriteResult {
    const limits = mergeLimits(limitsOverrides);
    const existing = this.db
      .prepare("SELECT descriptor_hash FROM mcp_descriptor_cache WHERE server_name = ?")
      .get(serverName) as { descriptor_hash: string } | null;
    const previousHash = existing?.descriptor_hash ?? null;

    const { descriptors, rejected } = filterAndValidateDescriptors(
      discovered,
      allowTools,
      limits,
      "cap",
    );
    const descriptorHash = computeDescriptorSetHash(descriptors);
    const descriptorsJson = JSON.stringify(descriptors);

    this.db
      .prepare(
        `INSERT INTO mcp_descriptor_cache (server_name, descriptors_json, descriptor_hash, discovered_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(server_name) DO UPDATE SET
           descriptors_json = excluded.descriptors_json,
           descriptor_hash = excluded.descriptor_hash,
           discovered_at = excluded.discovered_at,
           updated_at = excluded.updated_at`,
      )
      .run(serverName, descriptorsJson, descriptorHash, now, now);

    const present = new Set(descriptors.map((d) => d.name));
    const missingTools = [...allowTools].filter((name) => !present.has(name));

    return {
      descriptors,
      descriptorHash,
      previousHash,
      changed: previousHash !== null && previousHash !== descriptorHash,
      missingTools,
      rejected,
    };
  }
}

export function inspectMcpStateReadOnly(stateDir: string): {
  readonly descriptorSummaries: ReadonlyMap<string, McpDescriptorCacheSummary>;
  readonly schemaSnapshot: ToolSchemaSizeReport | null;
} {
  const empty = {
    descriptorSummaries: new Map<string, McpDescriptorCacheSummary>(),
    schemaSnapshot: null,
  };
  const dbPath = join(stateDir, "app.sqlite");
  if (!existsSync(dbPath)) return empty;

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const hasTable = (name: string) =>
      Boolean(
        db
          ?.query<{ name: string }, [string]>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          )
          .get(name),
      );

    const descriptorSummaries = new Map<string, McpDescriptorCacheSummary>();
    if (hasTable("mcp_descriptor_cache")) {
      const rows = db
        .query<CacheRow, []>(
          "SELECT server_name, descriptors_json, descriptor_hash, discovered_at, updated_at FROM mcp_descriptor_cache",
        )
        .all();
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.descriptors_json);
          if (!Array.isArray(parsed)) continue;
          const toolNames: string[] = [];
          let schemaChars = 0;
          for (const item of parsed) {
            if (!isPlainRecord(item) || typeof item.name !== "string") continue;
            toolNames.push(item.name);
            const descLen = typeof item.description === "string" ? item.description.length : 0;
            const schemaLen = isPlainRecord(item.inputSchema)
              ? JSON.stringify(item.inputSchema).length
              : 0;
            schemaChars += item.name.length + descLen + schemaLen;
          }
          descriptorSummaries.set(row.server_name, {
            serverName: row.server_name,
            toolNames,
            descriptorCount: toolNames.length,
            schemaChars,
            descriptorHash: row.descriptor_hash,
            discoveredAt: row.discovered_at,
          });
        } catch {
          // Ignore corrupted cache rows during doctor inspection.
        }
      }
    }

    let schemaSnapshot: ToolSchemaSizeReport | null = null;
    if (hasTable("tool_schema_snapshot")) {
      const snapRow = db
        .query<{ report_json: string }, []>(
          "SELECT report_json FROM tool_schema_snapshot WHERE id = 1",
        )
        .get();
      if (snapRow) {
        try {
          const parsed = JSON.parse(snapRow.report_json) as ToolSchemaSizeReport;
          if (
            isPlainRecord(parsed) &&
            typeof parsed.totalTools === "number" &&
            typeof parsed.totalSchemaChars === "number" &&
            Array.isArray(parsed.groups)
          ) {
            schemaSnapshot = parsed;
          }
        } catch {
          // Ignore malformed snapshot.
        }
      }
    }

    return { descriptorSummaries, schemaSnapshot };
  } catch {
    return empty;
  } finally {
    db?.close();
  }
}
