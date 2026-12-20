import type { MemoryItem, MemoryStore } from "./store.ts";
import { parseTimeBound } from "./transcript-index.ts";

export type HygieneFindingKind = "contradiction" | "expiration" | "duplicate";

export interface HygieneFinding {
  readonly kind: HygieneFindingKind;
  readonly itemIds: readonly string[];
  readonly summary: string;
  readonly recommendedAction: string;
}

export type HygieneOperation =
  | {
      readonly type: "supersede";
      readonly old_id: string;
      readonly new_id: string;
      readonly reason: string;
    }
  | {
      readonly type: "expire";
      readonly id: string;
      readonly valid_until?: string;
      readonly reason: string;
    }
  | {
      readonly type: "forget";
      readonly id: string;
      readonly reason: string;
    };

export interface HygieneCoreUpdate {
  readonly file: string;
  readonly content: string;
}

export interface MemoryHygieneProposal {
  readonly generatedAt: string;
  readonly counts: {
    readonly contradictions: number;
    readonly expirations: number;
    readonly duplicates: number;
  };
  readonly findings: readonly HygieneFinding[];
  readonly operations: readonly HygieneOperation[];
  readonly diff: string;
}

export interface MemoryHygieneApplyResult {
  readonly appliedOperations: number;
  readonly skippedOperations: readonly {
    readonly operation: HygieneOperation;
    readonly reason: string;
  }[];
  readonly updatedCoreFiles: readonly string[];
}

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "has",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "to",
  "was",
  "with",
]);

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(raw: string): Set<string> {
  const tokens = normalizeText(raw)
    .split(" ")
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  return new Set(tokens);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function pickWinner(a: MemoryItem, b: MemoryItem): { winner: MemoryItem; loser: MemoryItem } {
  if (a.confidence !== b.confidence) {
    return a.confidence > b.confidence ? { winner: a, loser: b } : { winner: b, loser: a };
  }
  const aTime = a.validFrom ?? a.createdAt;
  const bTime = b.validFrom ?? b.createdAt;
  if (aTime !== bTime) {
    return aTime > bTime ? { winner: a, loser: b } : { winner: b, loser: a };
  }
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? { winner: a, loser: b } : { winner: b, loser: a };
  }
  return a.id > b.id ? { winner: a, loser: b } : { winner: b, loser: a };
}

function truncatePreview(text: string, max = 90): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

/** Formats a line-level diff between two markdown strings for approval previews. */
export function formatCoreFileDiff(file: string, before: string, after: string): string {
  const beforeLines = before ? before.split("\n") : [];
  const afterLines = after ? after.split("\n") : [];
  const lines: string[] = [`--- a/memory/${file}`, `+++ b/memory/${file}`];
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < maxLen; i++) {
    const prev = beforeLines[i];
    const next = afterLines[i];
    if (prev === next) {
      if (prev !== undefined) lines.push(` ${prev}`);
    } else {
      if (prev !== undefined) lines.push(`-${prev}`);
      if (next !== undefined) lines.push(`+${next}`);
    }
  }
  return lines.join("\n");
}

function formatMemoryItemsDiff(
  operations: readonly HygieneOperation[],
  itemsById: ReadonlyMap<string, MemoryItem>,
): string {
  if (operations.length === 0) return "(no proposed changes)";
  const lines: string[] = ["--- a/memory_items", "+++ b/memory_items"];
  for (const op of operations) {
    if (op.type === "supersede") {
      const oldItem = itemsById.get(op.old_id);
      const newItem = itemsById.get(op.new_id);
      lines.push(
        `-${op.old_id} [${oldItem?.kind ?? "item"}] ${oldItem?.title ?? ""}: ${truncatePreview(oldItem?.body ?? "")}`,
      );
      lines.push(
        `+${op.new_id} supersedes ${op.old_id} (${op.reason})${newItem ? ` -> ${truncatePreview(newItem.body)}` : ""}`,
      );
    } else if (op.type === "expire") {
      const item = itemsById.get(op.id);
      lines.push(
        `-${op.id} [${item?.kind ?? "item"}] ${item?.title ?? ""}: ${truncatePreview(item?.body ?? "")}`,
      );
      lines.push(`+expire ${op.id}${op.valid_until ? ` at ${op.valid_until}` : ""} (${op.reason})`);
    } else if (op.type === "forget") {
      const item = itemsById.get(op.id);
      lines.push(
        `-${op.id} [${item?.kind ?? "item"}] ${item?.title ?? ""}: ${truncatePreview(item?.body ?? "")} (${op.reason})`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * Read-only hygiene analysis over `memory_items`: detects expired facts,
 * duplicate entries, and contradictions and proposes a diff for operator approval.
 * Never mutates `MemoryStore` or curated core files.
 */
export function analyzeMemoryHygiene(
  store: MemoryStore,
  options: { now?: number; limit?: number } = {},
): MemoryHygieneProposal {
  const now = options.now ?? Date.now();
  const all = store.listAll({ includeHistory: true, limit: options.limit ?? 500 });
  const unsuperseded = all.filter((item) => item.supersededBy === null);
  const itemsById = new Map(unsuperseded.map((item) => [item.id, item]));

  const findings: HygieneFinding[] = [];
  const operations: HygieneOperation[] = [];
  const active: MemoryItem[] = [];

  let expirations = 0;
  let duplicates = 0;
  let contradictions = 0;

  // 1. Expired facts (valid_until <= now) that are not yet superseded.
  for (const item of unsuperseded) {
    if (item.validUntil !== null && item.validUntil <= now) {
      expirations += 1;
      const expiredIso = new Date(item.validUntil).toISOString();
      findings.push({
        kind: "expiration",
        itemIds: [item.id],
        summary: `Expired memory "${item.title}" (${item.id}) ended at ${expiredIso}.`,
        recommendedAction: `Forget expired item ${item.id}`,
      });
      operations.push({
        type: "forget",
        id: item.id,
        reason: `Expired at ${expiredIso}`,
      });
    } else {
      active.push(item);
    }
  }

  // 2. Duplicates and contradictions among active non-daily items in the same tenant.
  const candidates = active.filter((item) => item.kind !== "daily");
  const claimedLosers = new Set<string>();

  for (let i = 0; i < candidates.length; i++) {
    const a = candidates[i];
    if (!a || claimedLosers.has(a.id)) continue;

    const aNormTitle = normalizeText(a.title);
    const aNormBody = normalizeText(a.body);
    const aTitleTokens = tokenize(a.title);
    const aFullTokens = tokenize(`${a.title} ${a.body}`);

    for (let j = i + 1; j < candidates.length; j++) {
      const b = candidates[j];
      if (!b || claimedLosers.has(b.id) || claimedLosers.has(a.id)) continue;
      if (a.tenant !== b.tenant) continue;
      if (a.kind !== b.kind) continue;

      const bNormTitle = normalizeText(b.title);
      const bNormBody = normalizeText(b.body);
      const bTitleTokens = tokenize(b.title);
      const bFullTokens = tokenize(`${b.title} ${b.body}`);

      const exactDuplicate = aNormTitle === bNormTitle && aNormBody === bNormBody;
      const fullSim = jaccard(aFullTokens, bFullTokens);
      if (exactDuplicate || fullSim >= 0.75) {
        const { winner, loser } = pickWinner(a, b);
        claimedLosers.add(loser.id);
        duplicates += 1;
        findings.push({
          kind: "duplicate",
          itemIds: [loser.id, winner.id],
          summary: `Duplicate memory "${winner.title}": ${loser.id} duplicates ${winner.id}.`,
          recommendedAction: `Supersede ${loser.id} with ${winner.id}`,
        });
        operations.push({
          type: "supersede",
          old_id: loser.id,
          new_id: winner.id,
          reason: `Duplicate of ${winner.id}`,
        });
        continue;
      }

      const titleSim = jaccard(aTitleTokens, bTitleTokens);
      const sameSubject =
        aNormTitle === bNormTitle ||
        (titleSim >= 0.75 && Math.min(aTitleTokens.size, bTitleTokens.size) >= 2);
      if (sameSubject && aNormBody !== bNormBody) {
        const { winner, loser } = pickWinner(a, b);
        claimedLosers.add(loser.id);
        contradictions += 1;
        findings.push({
          kind: "contradiction",
          itemIds: [loser.id, winner.id],
          summary: `Contradiction on "${winner.title}": "${truncatePreview(loser.body, 60)}" (${loser.id}) vs "${truncatePreview(winner.body, 60)}" (${winner.id}).`,
          recommendedAction: `Supersede ${loser.id} with ${winner.id}`,
        });
        operations.push({
          type: "supersede",
          old_id: loser.id,
          new_id: winner.id,
          reason: `Contradicted by newer/higher-confidence ${winner.id}`,
        });
      }
    }
  }

  return {
    generatedAt: new Date(now).toISOString(),
    counts: {
      contradictions,
      expirations,
      duplicates,
    },
    findings,
    operations,
    diff: formatMemoryItemsDiff(operations, itemsById),
  };
}

/**
 * Applies an approved memory hygiene proposal (operations on `memory_items` and/or
 * curated core Markdown updates). Must only be invoked behind a Tier-2 approval gate.
 */
export async function applyMemoryHygiene(
  store: MemoryStore,
  input: {
    readonly operations?: readonly HygieneOperation[];
    readonly coreUpdates?: readonly HygieneCoreUpdate[];
    readonly now?: number;
  },
): Promise<MemoryHygieneApplyResult> {
  const allowedCore = new Set(store.listCoreFiles());
  const coreUpdates = input.coreUpdates ?? [];
  for (const update of coreUpdates) {
    if (!allowedCore.has(update.file)) {
      throw new Error(`Memory core file not allowlisted: ${update.file}`);
    }
  }

  const now = input.now ?? Date.now();
  const skippedOperations: Array<{ operation: HygieneOperation; reason: string }> = [];
  let appliedOperations = 0;

  for (const op of input.operations ?? []) {
    if (op.type === "supersede") {
      if (!op.old_id || !op.new_id) {
        skippedOperations.push({ operation: op, reason: "missing old_id or new_id" });
        continue;
      }
      const updated = store.markSuperseded(op.old_id, op.new_id);
      if (updated) {
        appliedOperations += 1;
      } else {
        skippedOperations.push({ operation: op, reason: "old_id or new_id not found" });
      }
    } else if (op.type === "expire") {
      if (!op.id) {
        skippedOperations.push({ operation: op, reason: "missing id" });
        continue;
      }
      const untilMs = op.valid_until ? parseTimeBound(op.valid_until, "until") : now;
      const updated = store.expire(op.id, untilMs);
      if (updated) {
        appliedOperations += 1;
      } else {
        skippedOperations.push({ operation: op, reason: "item not found" });
      }
    } else if (op.type === "forget") {
      if (!op.id) {
        skippedOperations.push({ operation: op, reason: "missing id" });
        continue;
      }
      const deleted = store.forget(op.id);
      if (deleted) {
        appliedOperations += 1;
      } else {
        skippedOperations.push({ operation: op, reason: "item not found" });
      }
    }
  }

  const updatedCoreFiles: string[] = [];
  for (const update of coreUpdates) {
    await store.writeCoreFile(update.file, update.content);
    updatedCoreFiles.push(update.file);
  }

  return {
    appliedOperations,
    skippedOperations,
    updatedCoreFiles,
  };
}

/**
 * Tool loadout for the weekly memory hygiene deep-worker pass.
 * Excludes direct mutation tools (`memory_save`, `memory_forget`, `memory_update_core`)
 * so curated memory can ONLY change after operator approval of `memory_hygiene_apply`.
 */
export const MEMORY_HYGIENE_WORKER_TOOLS = [
  "memory_hygiene_propose",
  "memory_hygiene_apply",
  "memory_search",
  "memory_read_core",
] as const;

/** Builds the deep-worker goal prompt for the opt-in weekly memory hygiene pass. */
export function buildMemoryHygieneWorkerGoal(proposal: MemoryHygieneProposal): string {
  return [
    "Run the weekly memory hygiene review.",
    "1. Call `memory_hygiene_propose` to inspect current contradictions, expired facts, and duplicates.",
    "2. If any findings affect curated core Markdown files, read them with `memory_read_core`.",
    "3. Propose the exact cleanup diff by calling `memory_hygiene_apply` with the reviewed `operations` (and optional `core_updates`).",
    "4. `memory_hygiene_apply` is approval-gated: when it returns an approval request (`appr_...`), report the approval ID and proposed diff summary concisely and stop. Never edit curated memory without approval.",
    "",
    `Pre-scan summary (${proposal.generatedAt}): ${proposal.counts.contradictions} contradiction(s), ${proposal.counts.expirations} expiration(s), ${proposal.counts.duplicates} duplicate(s).`,
    "```diff",
    proposal.diff,
    "```",
  ].join("\n");
}
