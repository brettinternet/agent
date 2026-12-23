import { type Dirent, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { redactLogText } from "../logs.ts";
import { brokeredCommandRunner, type CommandRunner } from "../macos/runner.ts";
import {
  canonicalAllowedRoots,
  expandHome,
  formatRepoDisplayPath,
  SKIP_DISCOVER_DIRS,
} from "./git-inspect.ts";
import { isPathInsideRoot, isSensitivePathInRoot } from "./sensitive-paths.ts";

const BL_TIMEOUT_MS = 15_000;
const MAX_CAPTURE_BYTES = 512 * 1024;
const MAX_OUTPUT_CHARS = 16_000;
const MAX_DISCOVERED_PROJECTS = 50;
const DISCOVER_MAX_DEPTH = 2;

export const BACKLOG_INSPECT_ACTIONS = [
  "list_projects",
  "overview",
  "list",
  "next",
  "show",
  "changes",
  "history",
] as const;

export type BacklogInspectAction = (typeof BACKLOG_INSPECT_ACTIONS)[number];

export const BACKLOG_SECTIONS = [
  "description",
  "criteria",
  "dod",
  "plan",
  "notes",
  "summary",
  "comments",
] as const;

export type BacklogSection = (typeof BACKLOG_SECTIONS)[number];

export interface BacklogInspectInput {
  action: BacklogInspectAction;
  repository?: string;
  id?: string;
  query?: string;
  section?: BacklogSection;
  sort?: string;
  view?: string;
  limit?: number;
  explain?: boolean;
  detail?: boolean;
}

export interface BacklogInspectOptions {
  readonly blBin?: string;
  readonly which?: (name: string) => string | null;
}

function truncateOutput(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  const cleaned = redactLogText(text.trimEnd());
  if (!cleaned) return "(no output)";
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastNewline = sliced.lastIndexOf("\n");
  const head = lastNewline > maxChars * 0.6 ? sliced.slice(0, lastNewline) : sliced;
  return `${head}\n\n[Truncated to ${head.length} of ${cleaned.length} chars]`;
}

function boundedInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < min || selected > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return selected;
}

function validateItemId(value: string | undefined): string {
  const selected = value?.trim();
  if (!selected) throw new Error("id is required for this backlog_inspect action");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(selected)) {
    throw new Error("id must be a valid backlog item identifier (cannot start with '-')");
  }
  return selected;
}

function validateOptionalQuery(value: string | undefined): string | null {
  const selected = value?.trim();
  if (!selected) return null;
  if (selected.length > 200 || /[\0\r\n]/.test(selected)) {
    throw new Error("query must be a single line of at most 200 characters");
  }
  if (selected.startsWith("-")) {
    throw new Error("query must not start with '-'");
  }
  return selected;
}

function validateOptionalSort(value: string | undefined): string | null {
  const selected = value?.trim();
  if (!selected) return null;
  if (!/^-?[A-Za-z_][A-Za-z0-9_,-]{0,63}$/.test(selected) || selected.startsWith("--")) {
    throw new Error("sort must be a comma-separated list of field names");
  }
  return selected;
}

function validateOptionalView(value: string | undefined): string | null {
  const selected = value?.trim();
  if (!selected) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(selected)) {
    throw new Error("view must be a simple saved view name");
  }
  return selected;
}

function hasBacklogConfig(dir: string): boolean {
  return existsSync(join(dir, "backlog.yaml")) || existsSync(join(dir, "backlog.local.yaml"));
}

/**
 * Discovers projects with a `backlog.yaml` or `backlog.local.yaml` up to depth 2 under
 * configured allowed_roots (skipping symlinks, dot-dirs, and sensitive directories).
 */
export function discoverBacklogProjects(allowedRoots: readonly string[]): string[] {
  const roots = canonicalAllowedRoots(allowedRoots);
  if (roots.length === 0) return [];
  const found = new Set<string>();

  const visit = (dir: string, depth: number, root: string) => {
    if (found.size >= MAX_DISCOVERED_PROJECTS) return;
    const isGitRepo = existsSync(join(dir, ".git"));
    if (hasBacklogConfig(dir)) {
      found.add(dir);
      if (isGitRepo) return;
    } else if (isGitRepo) {
      return;
    }
    if (depth >= DISCOVER_MAX_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.size >= MAX_DISCOVERED_PROJECTS) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || SKIP_DISCOVER_DIRS.has(entry.name)) continue;
      const next = join(dir, entry.name);
      if (isSensitivePathInRoot(next, root)) continue;
      visit(next, depth + 1, root);
    }
  };

  for (const root of roots) {
    visit(root, 0, root);
  }
  return [...found].sort();
}

/**
 * Resolves `repository` inside `allowedRoots` (fail-closed) and verifies it contains
 * a `backlog.yaml` or `backlog.local.yaml` so enclosing projects are never queried accidentally.
 */
export function resolveAllowedBacklogProject(
  repositoryInput: string | undefined,
  allowedRoots: readonly string[],
): { repo: string; root: string } {
  const roots = canonicalAllowedRoots(allowedRoots);
  if (roots.length === 0) {
    throw new Error("backlog_inspect is disabled: no existing allowed_roots are configured");
  }
  const raw = repositoryInput?.trim();
  if (!raw) {
    throw new Error(
      "repository is required (pass a path under allowed_roots or call action='list_projects' first)",
    );
  }

  let candidate: string | null = null;
  let matchedRoot: string | null = null;

  if (raw.startsWith("~/") || raw === "~" || isAbsolute(raw)) {
    const expanded = expandHome(raw);
    for (const root of roots) {
      if (isPathInsideRoot(expanded, root)) {
        candidate = expanded;
        matchedRoot = root;
        break;
      }
    }
    if (!candidate || !matchedRoot) {
      throw new Error(`repository "${raw}" is outside configured allowed_roots`);
    }
  } else {
    for (const root of roots) {
      const joined = resolve(root, raw);
      if (isPathInsideRoot(joined, root) && existsSync(joined)) {
        candidate = joined;
        matchedRoot = root;
        break;
      }
    }
    // Convenience fallback: allow bare project directory name (e.g. "agent") when unambiguous.
    if (!candidate && !raw.includes("/") && !raw.includes("\\") && raw !== "." && raw !== "..") {
      const matches = discoverBacklogProjects(allowedRoots).filter(
        (proj) => basename(proj) === raw,
      );
      if (matches.length === 1 && matches[0]) {
        const match = matches[0];
        const ownerRoot = roots.find((r) => isPathInsideRoot(match, r)) ?? null;
        if (ownerRoot) {
          candidate = match;
          matchedRoot = ownerRoot;
        }
      } else if (matches.length > 1) {
        const list = matches.map((m) => formatRepoDisplayPath(m)).join(", ");
        throw new Error(`repository "${raw}" matched multiple backlog projects: ${list}`);
      }
    }
    if (!candidate || !matchedRoot) {
      throw new Error(`repository "${raw}" was not found inside configured allowed_roots`);
    }
  }

  if (isSensitivePathInRoot(candidate, matchedRoot)) {
    throw new Error("access to sensitive workspace paths is blocked");
  }
  if (!statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("repository must identify an existing directory");
  }

  const canonicalRepo = realpathSync(candidate);
  if (!isPathInsideRoot(canonicalRepo, matchedRoot)) {
    throw new Error(`repository "${raw}" resolves outside configured allowed_roots`);
  }
  if (isSensitivePathInRoot(canonicalRepo, matchedRoot)) {
    throw new Error("access to sensitive workspace paths is blocked");
  }
  if (!hasBacklogConfig(canonicalRepo)) {
    throw new Error(
      "repository does not contain backlog.yaml or backlog.local.yaml; refusing to inspect an enclosing project",
    );
  }
  return { repo: canonicalRepo, root: matchedRoot };
}

export function resolveBlBinary(options: BacklogInspectOptions = {}): string {
  const configured = options.blBin?.trim();
  if (configured) {
    const expanded =
      configured.startsWith("~/") || configured === "~" ? expandHome(configured) : configured;
    if (existsSync(expanded)) return expanded;
    throw new Error(`configured backlog_bin "${configured}" does not exist`);
  }

  const which = options.which ?? ((name: string) => Bun.which(name));
  const onPath = which("bl");
  if (onPath) return onPath;

  const miseShim = join(homedir(), ".local", "share", "mise", "shims", "bl");
  if (existsSync(miseShim)) return miseShim;

  throw new Error(
    "bl binary not found on PATH or in ~/.local/share/mise/shims/bl (install backlog or set extensions.repos.backlog_bin)",
  );
}

interface BlEnvelope<T = unknown> {
  schemaVersion?: number;
  ok?: boolean;
  command?: string;
  data?: T;
  error?: { message?: string; code?: string } | string;
}

interface BlListItem {
  source?: string;
  id?: string;
  title?: string;
  status?: string;
  category?: string;
  priority?: string;
}

interface BlListData {
  groups?: Array<{ value?: string; items?: BlListItem[] }>;
  items?: BlListItem[];
}

interface BlNextExplanation {
  ref?: { source?: string; id?: string };
  readiness?: string;
  reasons?: Array<{ code?: string; values?: string[] }>;
  included?: boolean;
}

interface BlNextData {
  items?: BlListItem[];
  explanations?: BlNextExplanation[];
}

interface BlShowData {
  item?: BlListItem;
  metadata?: {
    assignees?: string[] | null;
    blockedBy?: string[];
    blocks?: string[];
    children?: string[];
    labels?: string[];
    milestone?: string;
    parent?: string;
    type?: string;
    due?: string;
    updated?: string;
    url?: string;
  };
  claim?: {
    session?: string;
    holder?: string;
    expiresAt?: string;
  } | null;
  sections?: Record<string, string | undefined>;
}

interface BlHistoryData {
  entries?: Array<{
    time?: string;
    kind?: string;
    actor?: string;
    summary?: string;
    detail?: string;
  }>;
  more?: boolean;
}

async function runBlJson<T>(
  runner: CommandRunner,
  blBin: string,
  repo: string,
  args: readonly string[],
): Promise<T> {
  const result = await runner.exec([blBin, "-C", repo, ...args, "--json"], {
    cwd: repo,
    timeoutMs: BL_TIMEOUT_MS,
    maxOutputBytes: MAX_CAPTURE_BYTES,
    sanitizedEnv: true,
    preserveUserEnv: true,
  });

  const rawOut = result.stdout.trim();
  let envelope: BlEnvelope<T> | null = null;
  if (rawOut.startsWith("{")) {
    try {
      envelope = JSON.parse(rawOut) as BlEnvelope<T>;
    } catch {
      envelope = null;
    }
  }

  if (result.exitCode !== 0 || envelope?.ok === false) {
    const errField = envelope?.error;
    const envelopeMsg =
      typeof errField === "string"
        ? errField
        : errField && typeof errField.message === "string"
          ? errField.message
          : "";
    const detail =
      envelopeMsg || result.stderr.trim() || rawOut || `bl exited with code ${result.exitCode}`;
    throw new Error(redactLogText(detail));
  }

  if (!envelope || envelope.data === undefined) {
    throw new Error("bl returned unexpected non-JSON output");
  }
  return envelope.data;
}

function extractItems(data: BlListData): BlListItem[] {
  if (Array.isArray(data.items)) return data.items;
  if (!Array.isArray(data.groups)) return [];
  const out: BlListItem[] = [];
  for (const group of data.groups) {
    if (Array.isArray(group.items)) {
      out.push(...group.items);
    }
  }
  return out;
}

function formatItemLine(item: BlListItem): string {
  const id = item.id ?? "?";
  const meta = [item.status, item.priority].filter(Boolean).join(" | ");
  const title = item.title ?? "(untitled)";
  return meta ? `- ${id} [${meta}] ${title}` : `- ${id} ${title}`;
}

function formatOverview(repo: string, items: BlListItem[], readyItems: BlListItem[]): string {
  const byStatus = new Map<string, number>();
  const active: BlListItem[] = [];
  for (const item of items) {
    const status = item.status || "unknown";
    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
    if (item.category === "active" || status === "in-progress") {
      active.push(item);
    }
  }

  const lines: string[] = [
    `Project: ${formatRepoDisplayPath(repo)}`,
    `Open items: ${items.length}`,
  ];

  if (byStatus.size > 0) {
    const counts = [...byStatus.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([status, count]) => `${status}=${count}`)
      .join(", ");
    lines.push(`By status: ${counts}`);
  }

  if (active.length > 0) {
    lines.push("", `Active (${active.length}):`, ...active.slice(0, 15).map(formatItemLine));
  }

  if (readyItems.length > 0) {
    lines.push("", `Ready next (${readyItems.length}):`, ...readyItems.map(formatItemLine));
  } else {
    lines.push("", "Ready next: none");
  }

  return lines.join("\n");
}

function formatShow(repo: string, data: BlShowData, requestedSection?: BacklogSection): string {
  const item = data.item ?? {};
  const meta = data.metadata ?? {};
  const lines: string[] = [
    `Project: ${formatRepoDisplayPath(repo)}`,
    `${item.id ?? "?"}: ${item.title ?? "(untitled)"}`,
    `Status: ${item.status ?? "unknown"} | Priority: ${item.priority ?? "none"}${meta.type ? ` | Type: ${meta.type}` : ""}`,
  ];

  if (meta.milestone) lines.push(`Milestone: ${meta.milestone}`);
  if (meta.labels && meta.labels.length > 0) lines.push(`Labels: ${meta.labels.join(", ")}`);
  if (meta.assignees && meta.assignees.length > 0) {
    lines.push(`Assignees: ${meta.assignees.join(", ")}`);
  }
  if (meta.due) lines.push(`Due: ${meta.due}`);
  if (meta.parent) lines.push(`Parent: ${meta.parent}`);
  if (meta.blockedBy && meta.blockedBy.length > 0) {
    lines.push(`Blocked by: ${meta.blockedBy.join(", ")}`);
  }
  if (meta.blocks && meta.blocks.length > 0) lines.push(`Blocks: ${meta.blocks.join(", ")}`);
  if (meta.children && meta.children.length > 0) {
    lines.push(`Children: ${meta.children.join(", ")}`);
  }
  if (meta.url) lines.push(`URL: ${meta.url}`);
  if (data.claim?.session || data.claim?.holder) {
    const holder = data.claim.holder ?? data.claim.session;
    lines.push(
      `Claim: ${holder}${data.claim.expiresAt ? ` (expires ${data.claim.expiresAt})` : ""}`,
    );
  }

  const sections = data.sections ?? {};
  const order: readonly BacklogSection[] = requestedSection ? [requestedSection] : BACKLOG_SECTIONS;
  for (const key of order) {
    const body = sections[key]?.trim();
    if (body) {
      lines.push("", `## ${key}`, body);
    }
  }

  return lines.join("\n");
}

function formatHistory(repo: string, id: string, data: BlHistoryData): string {
  const entries = data.entries ?? [];
  if (entries.length === 0) {
    return `Project: ${formatRepoDisplayPath(repo)}\nNo history entries for ${id}.`;
  }
  const lines = [
    `Project: ${formatRepoDisplayPath(repo)}`,
    `History for ${id} (${entries.length}${data.more ? "+" : ""}):`,
  ];
  for (const entry of entries) {
    const ts = entry.time ? entry.time.slice(0, 19).replace("T", " ") : "?";
    const kind = entry.kind ?? "event";
    const actor = entry.actor ? ` (${entry.actor})` : "";
    const summary = entry.summary ?? "";
    lines.push(`- ${ts} [${kind}]${actor}: ${summary}`);
  }
  return lines.join("\n");
}

/** Executes a single read-only brokered `bl` backlog inspection action. */
export async function runBacklogInspect(
  input: BacklogInspectInput,
  allowedRoots: readonly string[],
  runner: CommandRunner = brokeredCommandRunner,
  options: BacklogInspectOptions = {},
): Promise<string> {
  if (input.action === "list_projects") {
    const projects = discoverBacklogProjects(allowedRoots);
    if (projects.length === 0) {
      return "No backlog projects found inside configured allowed_roots.";
    }
    return truncateOutput(
      [
        `Discovered backlog projects (${projects.length}):`,
        ...projects.map((p) => `- ${formatRepoDisplayPath(p)}`),
      ].join("\n"),
    );
  }

  const { repo } = resolveAllowedBacklogProject(input.repository, allowedRoots);
  const blBin = resolveBlBinary(options);

  switch (input.action) {
    case "overview": {
      const nextLimit = boundedInt(input.limit, 5, 1, 20, "limit");
      const [listData, nextData] = await Promise.all([
        runBlJson<BlListData>(runner, blBin, repo, ["ls"]),
        runBlJson<BlNextData>(runner, blBin, repo, ["next", "-n", String(nextLimit)]),
      ]);
      const items = extractItems(listData);
      const readyItems = nextData.items ?? [];
      return truncateOutput(formatOverview(repo, items, readyItems));
    }

    case "list": {
      const limit = boundedInt(input.limit, 30, 1, 100, "limit");
      const query = validateOptionalQuery(input.query);
      const sort = validateOptionalSort(input.sort);
      const view = validateOptionalView(input.view);
      const args = ["ls", "-n", String(limit)];
      if (sort) args.push("--sort", sort);
      if (view) args.push("--view", view);
      if (query) args.push(query);
      const data = await runBlJson<BlListData>(runner, blBin, repo, args);
      const items = extractItems(data);
      if (items.length === 0) {
        return `Project: ${formatRepoDisplayPath(repo)}\nNo matching backlog items.`;
      }
      return truncateOutput(
        [
          `Project: ${formatRepoDisplayPath(repo)}`,
          `Items (${items.length}):`,
          ...items.map(formatItemLine),
        ].join("\n"),
      );
    }

    case "next": {
      const limit = boundedInt(input.limit, 5, 1, 20, "limit");
      const query = validateOptionalQuery(input.query);
      const args = ["next", "-n", String(limit)];
      if (input.explain) args.push("--explain");
      if (query) args.push(query);
      const data = await runBlJson<BlNextData>(runner, blBin, repo, args);
      const items = data.items ?? [];
      const lines = [
        `Project: ${formatRepoDisplayPath(repo)}`,
        items.length > 0 ? `Ready items (${items.length}):` : "No ready items.",
        ...items.map(formatItemLine),
      ];
      if (input.explain && Array.isArray(data.explanations)) {
        // Filter out already-done items so explanations highlight open blocked/ineligible work.
        const relevant = data.explanations.filter((exp) => {
          if (exp.included) return false;
          const isDoneOnly =
            Array.isArray(exp.reasons) &&
            exp.reasons.length > 0 &&
            exp.reasons.every(
              (r) =>
                r.code === "status" &&
                Array.isArray(r.values) &&
                r.values.every((v) => v === "done" || v === "cancelled" || v === "closed"),
            );
          return !isDoneOnly;
        });
        if (relevant.length > 0) {
          lines.push("", `Excluded open items (${relevant.length}):`);
          for (const exp of relevant.slice(0, 20)) {
            const refId = exp.ref?.id ?? "?";
            const reasonText = (exp.reasons ?? [])
              .map((r) =>
                r.values && r.values.length > 0 ? `${r.code}(${r.values.join(",")})` : r.code,
              )
              .filter(Boolean)
              .join("; ");
            lines.push(
              `- ${refId}: ${exp.readiness ?? "excluded"} — ${reasonText || "unspecified"}`,
            );
          }
        }
      }
      return truncateOutput(lines.join("\n"));
    }

    case "show": {
      const id = validateItemId(input.id);
      const args = ["show"];
      if (input.section) args.push("--section", input.section);
      args.push(id);
      const data = await runBlJson<BlShowData>(runner, blBin, repo, args);
      return truncateOutput(formatShow(repo, data, input.section));
    }

    case "changes": {
      const id = validateItemId(input.id);
      const args = ["changes"];
      if (input.detail) args.push("--detail");
      args.push(id);
      const data = await runBlJson<Record<string, unknown>>(runner, blBin, repo, args);
      return truncateOutput(
        `Project: ${formatRepoDisplayPath(repo)}\nChanges for ${id}:\n${JSON.stringify(data, null, 2)}`,
      );
    }

    case "history": {
      const id = validateItemId(input.id);
      const limit = boundedInt(input.limit, 15, 1, 100, "limit");
      const data = await runBlJson<BlHistoryData>(runner, blBin, repo, [
        "history",
        "-n",
        String(limit),
        id,
      ]);
      return truncateOutput(formatHistory(repo, id, data));
    }
  }
}

export function createBacklogInspectTools(
  allowedRoots: readonly string[],
  runner: CommandRunner = brokeredCommandRunner,
  options: BacklogInspectOptions = {},
) {
  if (allowedRoots.length === 0) return [];
  return [
    defineTool({
      name: "backlog_inspect",
      description:
        "Inspect local `bl` project backlogs inside configured allowed_roots (strictly read-only). " +
        "Use action='list_projects' to discover projects with a backlog, 'overview' for counts/active/ready status, " +
        "'list' with optional bl query expressions (e.g. 'status:todo', 'is:closed'), 'next' for ready items, " +
        "and 'show', 'changes', or 'history' for a specific item ID.",
      parameters: Type.Object(
        {
          action: StringEnum(BACKLOG_INSPECT_ACTIONS),
          repository: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 256,
              description:
                "Project path or unambiguous project name inside allowed_roots (required except for list_projects)",
            }),
          ),
          id: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 128,
              description: "Backlog item ID such as BL-42 (required for show, changes, history)",
            }),
          ),
          query: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 200,
              description:
                "Optional bl query expression for list or next (e.g. 'status:todo label:bug')",
            }),
          ),
          section: Type.Optional(StringEnum(BACKLOG_SECTIONS)),
          sort: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 64,
              description: "Optional sort keys for list (e.g. '-updated,priority')",
            }),
          ),
          view: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 64,
              description: "Optional saved view name for list",
            }),
          ),
          limit: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 100,
              description: "Maximum items/entries to return",
            }),
          ),
          explain: Type.Optional(
            Type.Boolean({
              description:
                "Include readiness explanations for excluded open items (for action='next')",
            }),
          ),
          detail: Type.Optional(
            Type.Boolean({
              description: "Include detailed PR checks/reviews (for action='changes')",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const text = await runBacklogInspect(args, allowedRoots, runner, options);
        return { content: [{ type: "text", text }] };
      },
    }),
  ];
}
