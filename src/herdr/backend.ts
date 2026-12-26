import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, relative, resolve } from "node:path";

export type HerdrAgentKind = "pi" | "claude" | "codex";
export type HerdrAgentStatus = "idle" | "working" | "blocked" | "done" | "error" | "unknown";
export type HerdrBlockedKind = "permission" | "question" | "auth";
export type HerdrWatchState = HerdrAgentStatus | "absent";

export interface HerdrWorkspaceInfo {
  workspace_id: string;
  label: string;
  focused: boolean;
  tab_count: number;
  pane_count: number;
  agent_status?: HerdrAgentStatus | null;
  worktree?: unknown;
}

export interface HerdrTabInfo {
  tab_id: string;
  workspace_id: string;
  label: string;
  focused: boolean;
  pane_count: number;
  agent_status?: HerdrAgentStatus | null;
}

export interface HerdrPaneInfo {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  title?: string | null;
  label?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused: boolean;
  agent?: string | null;
  agent_status?: HerdrAgentStatus | null;
  status_kind?: HerdrBlockedKind | null;
  status_ms?: number | null;
  turn?: number | null;
  labels?: Record<string, string>;
  parent?: string | null;
}

export interface HerdrAgentInfo {
  name?: string | null;
  agent?: string | null;
  agent_status: HerdrAgentStatus;
  status_kind?: HerdrBlockedKind | null;
  status_ms?: number | null;
  turn?: number | null;
  labels?: Record<string, string>;
  parent?: string | null;
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  title?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused: boolean;
  state_change_seq?: number;
}

export interface HerdrSessionSnapshot {
  workspaces: HerdrWorkspaceInfo[];
  tabs: HerdrTabInfo[];
  panes: HerdrPaneInfo[];
  agents: HerdrAgentInfo[];
  focused_workspace_id?: string | null;
  focused_tab_id?: string | null;
  focused_pane_id?: string | null;
}

export interface HerdrServerStatus {
  running: boolean;
  socket?: string | null;
  version?: string | null;
  protocol?: number | null;
}

export interface HerdrReadResult {
  pane_id: string;
  text: string;
  truncated: boolean;
}

export interface HerdrOpenLayoutOptions {
  cwd: string;
  workspaceLabel: string;
  tabLabel: string;
  splitPaneId?: string;
  splitDirection?: "right" | "down";
  worktreeBranch?: string;
  worktreeBase?: string;
  focus?: boolean;
  machine?: string;
}

export interface HerdrOpenLayoutResult {
  workspaceId?: string;
  tabId?: string;
  paneId: string;
  worktreePath?: string;
}

export interface HerdrStartAgentOptions {
  name: string;
  kind?: HerdrAgentKind;
  cwd: string;
  prompt?: string;
  workspaceLabel: string;
  tabLabel: string;
  worktreeBranch?: string;
  worktreeBase?: string;
  usePrimaryCheckout?: boolean;
  labels?: Readonly<Record<string, unknown>>;
  machine?: string;
}

export interface HerdrStartAgentResult {
  name: string;
  kind: HerdrAgentKind;
  paneId: string;
  workspaceId?: string;
  tabId?: string;
  worktreePath?: string;
  /** True only once herdr-core shows the agent went `working` or advanced its turn. */
  prompted: boolean;
  /** Agent status when delivery was confirmed or abandoned (only when a prompt was given). */
  status?: HerdrAgentStatus;
  blockedKind?: HerdrBlockedKind;
  /** Why the prompt was not confirmed, and how to recover. */
  reason?: string;
}

export interface HerdrPromptAgentOptions {
  target: string;
  prompt: string;
  machine?: string;
  /** Also accept a `working` agent whose turn still equals this value (a stalled turn). */
  expectedTurn?: number;
}

export interface HerdrPromptAgentResult {
  target: string;
  paneId: string;
  status: HerdrAgentStatus;
}

export interface HerdrUnblockAgentOptions {
  target: string;
  expectedStatusMs: number;
  expectedTurn: number;
  keys?: readonly string[];
  text?: string;
  machine?: string;
  verifyDelayMs?: number;
}

export interface HerdrUnblockAgentResult {
  target: string;
  paneId: string;
  method: "keys" | "send";
  delivered: boolean;
  unblocked: boolean;
  previousStatus: HerdrAgentStatus;
  currentStatus: HerdrAgentStatus;
  previousTurn: number;
  currentTurn: number | null;
  previousStatusMs: number;
  currentStatusMs: number | null;
  tail?: string;
}

export interface HerdrClosePaneOptions {
  target: string;
  machine?: string;
}

export interface HerdrClosePaneResult {
  paneId: string;
}

export interface HerdrCoreAddress {
  readonly machine: string;
  readonly terminal: string;
  readonly address: string;
}

export interface HerdrSubscriptionEvent {
  readonly machine: string;
  readonly type: string;
  readonly terminal?: string;
}

export interface HerdrSubscriptionHandle {
  close(): void;
}

export interface HerdrDocEvent {
  readonly name: string;
  readonly machine?: string;
  readonly value: unknown;
  readonly version?: number;
}

export interface HerdrDocSubscriptionHandlers {
  onDoc: (event: HerdrDocEvent) => void;
  onError?: (error: Error) => void;
  onClose?: () => void;
}

export interface HerdrSubscriptionHandlers {
  readonly onEvent: (event: HerdrSubscriptionEvent) => void;
  readonly onClose: (error?: Error) => void;
}

export interface HerdrBackend {
  serverStatus(): Promise<HerdrServerStatus>;
  snapshot(machine?: string): Promise<HerdrSessionSnapshot>;
  listAgents(machine?: string): Promise<HerdrAgentInfo[]>;
  getAgent(target: string, machine?: string): Promise<HerdrAgentInfo>;
  readTarget(
    target: string,
    options?: {
      lines?: number;
      source?: "visible" | "recent" | "recent-unwrapped";
      machine?: string;
    },
  ): Promise<HerdrReadResult>;
  openLayout(options: HerdrOpenLayoutOptions): Promise<HerdrOpenLayoutResult>;
  startAgent(options: HerdrStartAgentOptions): Promise<HerdrStartAgentResult>;
  promptAgent(options: HerdrPromptAgentOptions): Promise<HerdrPromptAgentResult>;
  unblockAgent?(options: HerdrUnblockAgentOptions): Promise<HerdrUnblockAgentResult>;
  closePane(options: HerdrClosePaneOptions): Promise<HerdrClosePaneResult>;
  setDoc?(name: string, value: unknown, machine?: string): Promise<void>;
  subscribeDocs?(
    prefixes: readonly string[],
    handlers: HerdrDocSubscriptionHandlers,
  ): HerdrSubscriptionHandle;
}

export const LIVE_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const HERDR_CORE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const HERDR_CORE_LOCAL_ADDR_RE = /^t[a-zA-Z0-9]{1,16}$/;
export const HERDR_CORE_ADDR_RE = /^(?:([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\/)?(t[a-zA-Z0-9]{1,16})$/;
export const BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;

const RESERVED_GLOBAL_FLAGS = new Set([
  "--session",
  "--machine",
  "--remote",
  "--remote-keybindings",
  "--handoff",
  "--help",
  "-h",
  "help",
]);

export const MAX_READ_CHARS = 16_000;

export function parseHerdrCoreAddress(raw: string): HerdrCoreAddress | null {
  const trimmed = raw.trim();
  const match = HERDR_CORE_ADDR_RE.exec(trimmed);
  if (!match?.[2]) return null;
  const machine = match[1] ?? "";
  const terminal = match[2];
  return {
    machine,
    terminal,
    address: machine ? `${machine}/${terminal}` : terminal,
  };
}

export function isHerdrCoreAddress(raw: string): boolean {
  return parseHerdrCoreAddress(raw) !== null;
}

export function parseTargetMachine(target: unknown): string | undefined {
  if (typeof target !== "string") return undefined;
  const parsed = parseHerdrCoreAddress(target);
  return parsed?.machine ? parsed.machine : undefined;
}

/**
 * Resolves the effective Herdr machine from an explicit `machine` parameter and/or
 * a `<machine>/t<id>` target address prefix. Fails closed if both specify different machines.
 */
export function resolveTargetMachine(machine: unknown, target?: unknown): string {
  const explicit = typeof machine === "string" ? machine.trim() : "";
  const fromTarget = parseTargetMachine(target) ?? "";
  if (explicit && fromTarget && explicit.toLowerCase() !== fromTarget.toLowerCase()) {
    throw new Error(
      `Conflicting Herdr machine "${explicit}" and target address machine "${fromTarget}"`,
    );
  }
  return explicit || fromTarget;
}

export function assertValidAgentName(name: string): string {
  const trimmed = name.trim();
  if (!LIVE_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid Herdr agent name "${name}": must match /^[a-z][a-z0-9_-]{0,31}$/`);
  }
  return trimmed;
}

export function assertValidWatchName(name: string): string {
  const trimmed = name.trim();
  if (
    LIVE_NAME_RE.test(trimmed) ||
    HERDR_CORE_NAME_RE.test(trimmed) ||
    HERDR_CORE_ADDR_RE.test(trimmed)
  ) {
    return trimmed;
  }
  throw new Error(
    `Invalid Herdr agent/terminal name "${name}": must match agent name or herdr-core terminal address`,
  );
}

export function assertValidBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (!BRANCH_RE.test(trimmed) || trimmed.includes("..") || trimmed.endsWith("/")) {
    throw new Error(`Invalid Git branch name: ${branch}`);
  }
  return trimmed;
}

export const HERDR_LAYOUT_LABEL_MAX_CHARS = 64;

/**
 * Validates required `herdr.space` (`workspace_label`) and `herdr.tab` (`tab_label`) labels so
 * every terminal opened by the agent is visible and closable in `herdr-app` (never headless).
 */
export function assertHerdrLayoutLabels(
  workspaceLabel: unknown,
  tabLabel: unknown,
): { readonly workspaceLabel: string; readonly tabLabel: string } {
  if (typeof workspaceLabel !== "string" || !workspaceLabel.trim()) {
    throw new Error(
      "workspace_label (herdr.space) is required so the terminal is visible and closable in herdr-app",
    );
  }
  if (typeof tabLabel !== "string" || !tabLabel.trim()) {
    throw new Error(
      "tab_label (herdr.tab) is required so the terminal is visible and closable in herdr-app",
    );
  }
  const safeSpace = assertSafePositional(workspaceLabel, "workspace_label");
  if (safeSpace.length > HERDR_LAYOUT_LABEL_MAX_CHARS) {
    throw new Error(`workspace_label must be at most ${HERDR_LAYOUT_LABEL_MAX_CHARS} characters`);
  }
  const safeTab = assertSafePositional(tabLabel, "tab_label");
  if (safeTab.length > HERDR_LAYOUT_LABEL_MAX_CHARS) {
    throw new Error(`tab_label must be at most ${HERDR_LAYOUT_LABEL_MAX_CHARS} characters`);
  }
  return { workspaceLabel: safeSpace, tabLabel: safeTab };
}

/** Derives a safe `herdr.space` fallback label from a directory path when no space ID is known. */
export function deriveWorkspaceLabelFromCwd(cwd: string): string {
  const base = basename(cwd.trim().replace(/\/+$/, ""));
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, HERDR_LAYOUT_LABEL_MAX_CHARS);
  return cleaned || "agents";
}

export function assertSafePositional(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`Invalid ${fieldName}`);
  }
  for (const token of trimmed.split(/\s+/)) {
    if (
      RESERVED_GLOBAL_FLAGS.has(token) ||
      token.startsWith("--session=") ||
      token.startsWith("--machine=") ||
      token.startsWith("--remote=")
    ) {
      throw new Error(`${fieldName} conflicts with reserved Herdr CLI option`);
    }
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${fieldName} must not start with '-'`);
  }
  return trimmed;
}

export function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

/**
 * Resolves `cwd` to its canonical realpath and verifies it is strictly inside at least
 * one configured `allowedRoots` directory. Fails closed when `allowedRoots` is empty.
 */
export async function assertAllowedCwd(
  cwd: string,
  allowedRoots: readonly string[],
): Promise<string> {
  if (allowedRoots.length === 0) {
    throw new Error(
      "Herdr allowed_roots is empty; configure herdr.allowed_roots in agent.local.yaml before opening workspaces or starting agents",
    );
  }
  const canonicalTarget = await realpath(expandHome(cwd));
  for (const rootRaw of allowedRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(expandHome(rootRaw));
    } catch {
      continue;
    }
    const rel = relative(canonicalRoot, canonicalTarget);
    if (rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"))) {
      return canonicalTarget;
    }
  }
  throw new Error(`Directory is outside configured herdr.allowed_roots: ${cwd}`);
}

function normalizeRemotePosixPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (!trimmed.startsWith("/") && !trimmed.startsWith("~/")) return null;
  const segments = trimmed.split("/");
  if (segments.includes("..")) return null;
  const prefix = trimmed.startsWith("~/") ? "~/" : "/";
  const rest = trimmed
    .slice(prefix.length)
    .split("/")
    .filter((s) => s.length > 0 && s !== ".");
  if (prefix === "/") {
    return rest.length === 0 ? "/" : `/${rest.join("/")}`;
  }
  return rest.length === 0 ? "~" : `~/${rest.join("/")}`;
}

/**
 * Checks whether a remote Herdr pane `cwd` falls strictly inside at least one
 * explicitly configured `herdr.restricted_read_roots` allowlist entry.
 * Fails closed when `allowedRoots` is empty, `cwd` is missing, or either contains `..`.
 */
export function isRemoteCwdAllowed(
  cwd: string | null | undefined,
  allowedRoots: readonly string[],
): boolean {
  if (!cwd || allowedRoots.length === 0) return false;
  const normCwd = normalizeRemotePosixPath(cwd);
  if (!normCwd) return false;
  for (const rootRaw of allowedRoots) {
    const normRoot = normalizeRemotePosixPath(rootRaw);
    if (!normRoot) continue;
    if (normRoot === "/") return normCwd.startsWith("/");
    if (normCwd === normRoot || normCwd.startsWith(`${normRoot}/`)) {
      return true;
    }
  }
  return false;
}

export function normalizeAgentStatus(raw: unknown): HerdrAgentStatus {
  if (
    raw === "idle" ||
    raw === "working" ||
    raw === "blocked" ||
    raw === "done" ||
    raw === "error" ||
    raw === "unknown"
  ) {
    return raw;
  }
  return "unknown";
}

export function normalizeBlockedKind(raw: unknown): HerdrBlockedKind | undefined {
  if (raw === "permission" || raw === "question" || raw === "auth") {
    return raw;
  }
  return undefined;
}

/** Fleet label contract keys (see docs/fleet.md). */
export const FLEET_LABEL_KEYS = ["bl", "repo", "branch", "role", "run"] as const;
export type FleetLabelKey = (typeof FLEET_LABEL_KEYS)[number];
export type FleetLabels = Partial<Record<FleetLabelKey, string>>;
export const FLEET_ROLES = ["supervisor", "worker", "verifier", "reviewer"] as const;
export const FLEET_LABEL_VALUE_PATTERN = "^[A-Za-z0-9._/-]{1,64}$";
const FLEET_LABEL_VALUE_RE = new RegExp(FLEET_LABEL_VALUE_PATTERN);

function isFleetLabelKey(key: string): key is FleetLabelKey {
  return (FLEET_LABEL_KEYS as readonly string[]).includes(key);
}

function isValidFleetLabelValue(key: FleetLabelKey, value: string): boolean {
  if (!FLEET_LABEL_VALUE_RE.test(value)) return false;
  return key !== "role" || (FLEET_ROLES as readonly string[]).includes(value);
}

/** Validates caller-supplied fleet labels; rejects non-contract keys and invalid values. */
export function assertValidFleetLabels(raw: Readonly<Record<string, unknown>>): FleetLabels {
  const out: FleetLabels = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isFleetLabelKey(key)) {
      throw new Error(
        `Invalid Herdr label key "${key}": allowed keys are ${FLEET_LABEL_KEYS.join(", ")}`,
      );
    }
    if (typeof value !== "string" || !isValidFleetLabelValue(key, value)) {
      throw new Error(
        key === "role"
          ? `Invalid Herdr label role: must be one of ${FLEET_ROLES.join(", ")}`
          : `Invalid Herdr label value for "${key}": must match /${FLEET_LABEL_VALUE_PATTERN}/`,
      );
    }
    out[key] = value;
  }
  return out;
}

/** True when `labels` contains every key/value pair in `filter`. */
export function labelsMatch(
  labels: Readonly<Record<string, string>> | undefined,
  filter: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(filter).every(([key, value]) => labels?.[key] === value);
}

/**
 * Normalizes untrusted terminal labels: bounds key/value sizes and drops fleet
 * contract keys whose values fail contract validation.
 */
export function normalizeTerminalLabels(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 32) break;
    const trimmedKey = key.trim();
    if (!trimmedKey || trimmedKey.length > 64 || typeof value !== "string") continue;
    if (isFleetLabelKey(trimmedKey) && !isValidFleetLabelValue(trimmedKey, value)) continue;
    out[trimmedKey] = value.slice(0, 256);
    count += 1;
  }
  return count > 0 ? out : undefined;
}

const UNBLOCK_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9+_-]{0,23}$/;
export const MAX_UNBLOCK_KEYS = 16;
export const MAX_UNBLOCK_TEXT_CHARS = 4_000;

export function assertValidUnblockKeys(keys: readonly string[]): string[] {
  if (keys.length === 0 || keys.length > MAX_UNBLOCK_KEYS) {
    throw new Error(`herdr_unblock keys must contain 1..${MAX_UNBLOCK_KEYS} key names`);
  }
  const normalized: string[] = [];
  for (const raw of keys) {
    const key = raw.trim();
    if (!UNBLOCK_KEY_RE.test(key)) {
      throw new Error(`Invalid herdr_unblock key name: ${raw}`);
    }
    normalized.push(key);
  }
  return normalized;
}

export function assertValidUnblockText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.length > MAX_UNBLOCK_TEXT_CHARS) {
    throw new Error(`herdr_unblock text must be 1..${MAX_UNBLOCK_TEXT_CHARS} valid characters`);
  }
  return trimmed;
}
