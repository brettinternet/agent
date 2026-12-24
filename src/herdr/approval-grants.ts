import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { ApprovalSource } from "./approval-rules.ts";

export const DEFAULT_GRANT_DURATION_MS = 3_600_000;

/** What a grant matches: a tool plus an argv prefix, or the tool with `path_within: cwd`. */
export interface GrantMatcher {
  readonly id: string;
  readonly tool: string;
  /** Leading argv for a command grant; `null` for a file-tool grant (`path_within: cwd`). */
  readonly argvPrefix: readonly string[] | null;
}

/** A grant `/grant` would store for a relayed request, or why it would approve once. */
export type GrantOffer =
  | {
      readonly kind: "grant";
      readonly source: ApprovalSource;
      readonly machine: string;
      readonly scope: string;
      readonly tool: string;
      readonly argvPrefix: readonly string[] | null;
    }
  | { readonly kind: "none"; readonly reason: string };

export interface ApprovalGrant extends GrantMatcher {
  readonly source: ApprovalSource;
  readonly machine: string;
  /** `run:<label>` or `herdr:<machine>:<target>`. */
  readonly scope: string;
  readonly approvalId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly uses: number;
}

interface RawGrantRow {
  id: string;
  approval_id: string;
  source: ApprovalSource;
  machine: string;
  scope: string;
  tool: string;
  argv_json: string | null;
  created_at: number;
  expires_at: number;
  uses: number;
}

function mapGrant(row: RawGrantRow): ApprovalGrant {
  return {
    id: row.id,
    approvalId: row.approval_id,
    source: row.source,
    machine: row.machine,
    scope: row.scope,
    tool: row.tool,
    argvPrefix: row.argv_json ? (JSON.parse(row.argv_json) as string[]) : null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    uses: row.uses,
  };
}

/**
 * Grant scope for a request: its `run` label when present, otherwise its Herdr group key
 * with a machine-prefixed terminal (`work-a/t7`) folded to the bare form (`t7`).
 */
export function grantScope(
  run: string | null | undefined,
  herdrGroupKey: string | null | undefined,
): string | null {
  const label = run?.trim();
  if (label) return `run:${label}`;
  const match = /^herdr:([^:]+):(.+)$/.exec(herdrGroupKey?.trim().toLowerCase() ?? "");
  if (!match?.[1] || !match[2]) return null;
  const prefix = `${match[1]}/`;
  const target = match[2].startsWith(prefix) ? match[2].slice(prefix.length) : match[2];
  return target ? `herdr:${match[1]}:${target}` : null;
}

/** Formats a grant matcher for operator replies, e.g. ``Bash `git status` `` or `Edit path_within: cwd`. */
export function formatGrantMatcher(matcher: Pick<GrantMatcher, "tool" | "argvPrefix">): string {
  return matcher.argvPrefix
    ? `${matcher.tool} \`${matcher.argvPrefix.join(" ").replaceAll("`", "'")}\``
    : `${matcher.tool} path_within: cwd`;
}

/** Formats a grant scope for operator replies, e.g. `claude on work-a, run run-1a2b3c4d`. */
export function formatGrantScope(
  grant: Pick<ApprovalGrant, "source" | "machine" | "scope">,
): string {
  const scope = grant.scope.startsWith("run:")
    ? `run \`${grant.scope.slice(4)}\``
    : `Herdr \`${grant.scope}\``;
  return `${grant.source} on ${grant.machine}, ${scope}`;
}

/**
 * SQLite store of operator-issued approval grants. A grant is active until its expiry,
 * an explicit revoke, or the supervision mode returning to `desk`.
 */
export class ApprovalGrantStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approval_grants (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL,
        source TEXT NOT NULL,
        machine TEXT NOT NULL,
        scope TEXT NOT NULL,
        tool TEXT NOT NULL,
        argv_json TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0,
        ended_at INTEGER,
        end_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approval_grants_scope
        ON approval_grants (source, machine, scope, ended_at, expires_at);
    `);
  }

  create(
    offer: Extract<GrantOffer, { kind: "grant" }>,
    approvalId: string,
    nowMs: number,
    durationMs: number,
  ): ApprovalGrant {
    const id = `g${randomBytes(4).toString("hex")}`;
    this.db
      .prepare(
        `INSERT INTO approval_grants
           (id, approval_id, source, machine, scope, tool, argv_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        approvalId,
        offer.source,
        offer.machine,
        offer.scope,
        offer.tool,
        offer.argvPrefix ? JSON.stringify(offer.argvPrefix) : null,
        nowMs,
        nowMs + durationMs,
      );
    return this.get(id) as ApprovalGrant;
  }

  get(id: string): ApprovalGrant | null {
    const row = this.db.prepare("SELECT * FROM approval_grants WHERE id = ?").get(id) as
      | RawGrantRow
      | undefined
      | null;
    return row ? mapGrant(row) : null;
  }

  /** Active grants, oldest first. */
  listActive(nowMs: number): ApprovalGrant[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM approval_grants WHERE ended_at IS NULL AND expires_at > ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(nowMs) as RawGrantRow[];
    return rows.map(mapGrant);
  }

  /** Active grants for one source, machine, and scope. */
  matching(source: ApprovalSource, machine: string, scope: string, nowMs: number): GrantMatcher[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM approval_grants
         WHERE source = ? AND machine = ? AND scope = ? AND ended_at IS NULL AND expires_at > ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(source, machine, scope, nowMs) as RawGrantRow[];
    return rows.map(mapGrant);
  }

  recordUse(id: string): void {
    this.db.prepare("UPDATE approval_grants SET uses = uses + 1 WHERE id = ?").run(id);
  }

  /** Ends one active grant, or every active grant for `all`; returns the ended IDs. */
  revoke(target: string, nowMs: number, reason = "revoked"): string[] {
    const all = target.trim().toLowerCase() === "all";
    const ids = (
      this.db
        .prepare(
          `SELECT id FROM approval_grants WHERE ended_at IS NULL AND expires_at > ?
           ${all ? "" : "AND id = ?"}`,
        )
        .all(...(all ? [nowMs] : [nowMs, target.trim()])) as Array<{ id: string }>
    ).map((row) => row.id);
    const end = this.db.prepare(
      "UPDATE approval_grants SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL",
    );
    for (const id of ids) end.run(nowMs, reason, id);
    return ids;
  }
}
