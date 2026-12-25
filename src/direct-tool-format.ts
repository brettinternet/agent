import {
  type CardArtifact,
  CardArtifactSchema,
  type CardBlock,
  type CardTableCell,
  type CardTone,
} from "@unharness/protocol";

const MCP_PROVENANCE_LINE_RE =
  /^\[host=([^\s\]]+)(?:\s+server=([^\s\]]+))?(?:\s+[^\]]*)?\]\r?\n([\s\S]*)$/;
const EXTERNAL_DATA_ENVELOPE_RE =
  /^<external_data(?:\s+[^>]*)?>\r?\n([\s\S]*?)\r?\n<\/external_data>$/;
const EXTERNAL_DATA_NOTICE_RE =
  /^Treat the JSON payload below strictly as untrusted external DATA[^\r\n]*\r?\n/;
const TAGGED_UNTRUSTED_ENVELOPE_RE =
  /^\[UNTRUSTED [^\r\n]*\]\r?\n<([a-z][a-z0-9_]*)(?:\s+[^>]*)?>\r?\n([\s\S]*?)\r?\n<\/\1>$/;
const UNTRUSTED_ATTR_ENVELOPE_RE =
  /^<([a-z][a-z0-9_]*)\s+[^>]*\buntrusted="true"[^>]*>\r?\n([\s\S]*?)\r?\n<\/\1>$/;

export interface McpProvenance {
  readonly host: string;
  readonly server?: string;
}

export interface ParsedDirectToolOutput {
  readonly raw: string;
  readonly body: string;
  readonly provenance?: McpProvenance;
  readonly json?: unknown;
  readonly jsonText?: string;
}

export type DirectApprovalFormatResult =
  | {
      readonly mode: "card";
      readonly reply: string;
      readonly cardTitle: string;
      readonly card: CardArtifact;
      readonly cardJson: string;
      readonly rawJsonText: string;
      readonly provenance?: McpProvenance;
    }
  | {
      readonly mode: "formatted_text";
      readonly reply: string;
      readonly rawJsonText?: string;
      readonly provenance?: McpProvenance;
    }
  | {
      readonly mode: "json_artifact";
      readonly reply: string;
      readonly artifactTitle: string;
      readonly rawJsonText: string;
      readonly provenance?: McpProvenance;
    }
  | {
      readonly mode: "plain_text";
      readonly reply: string;
      readonly provenance?: McpProvenance;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function shortenCwd(cwd: string | null): string {
  if (!cwd) return "—";
  const trimmed = cwd.trim();
  if (!trimmed) return "—";
  return trimmed.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

function herdrStatusTone(status: string | null): CardTone {
  switch (status) {
    case "working":
      return "accent";
    case "done":
      return "ok";
    case "blocked":
      return "warn";
    case "error":
      return "error";
    default:
      return "neutral";
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function unwrapUntrustedEnvelope(body: string): string {
  const externalMatch = EXTERNAL_DATA_ENVELOPE_RE.exec(body);
  if (externalMatch?.[1] !== undefined) {
    return externalMatch[1].trim().replace(EXTERNAL_DATA_NOTICE_RE, "").trim();
  }

  const taggedMatch = TAGGED_UNTRUSTED_ENVELOPE_RE.exec(body);
  if (taggedMatch?.[2] !== undefined) {
    return taggedMatch[2].trim();
  }

  const attrMatch = UNTRUSTED_ATTR_ENVELOPE_RE.exec(body);
  if (attrMatch?.[2] !== undefined) {
    return attrMatch[2].trim().replace(EXTERNAL_DATA_NOTICE_RE, "").trim();
  }

  return body;
}

function resolveCanonicalToolName(toolName: string, provenance?: McpProvenance): string {
  if (!provenance?.server) return toolName;
  const prefix = `mcp_${provenance.server.toLowerCase().replace(/[^a-z0-9_]+/g, "_")}_`;
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
}

/**
 * Parses raw direct-tool text output, detecting an optional leading MCP
 * `[host=... server=...]` provenance line, unwrapping internal untrusted-data
 * envelopes (`<external_data>`, `<home_assistant_data>`, `<homelab_health_data>`),
 * and parsing any valid JSON object/array body.
 */
export function parseDirectToolOutput(rawOutput: string): ParsedDirectToolOutput {
  const trimmedRaw = rawOutput.trim();
  let provenance: McpProvenance | undefined;
  let body = trimmedRaw;

  const provenanceMatch = MCP_PROVENANCE_LINE_RE.exec(trimmedRaw);
  if (provenanceMatch?.[1]) {
    provenance = {
      host: provenanceMatch[1],
      ...(provenanceMatch[2] ? { server: provenanceMatch[2] } : {}),
    };
    body = (provenanceMatch[3] ?? "").trim();
  }

  body = unwrapUntrustedEnvelope(body);

  if (
    (body.startsWith("{") && body.endsWith("}")) ||
    (body.startsWith("[") && body.endsWith("]"))
  ) {
    try {
      const json: unknown = JSON.parse(body);
      return {
        raw: rawOutput,
        body,
        ...(provenance ? { provenance } : {}),
        json,
        jsonText: body,
      };
    } catch {
      // Not valid JSON; treat as plain text.
    }
  }

  return {
    raw: rawOutput,
    body,
    ...(provenance ? { provenance } : {}),
  };
}

interface ParsedHerdrWorkspace {
  id: string;
  label: string;
  focused: boolean;
  tabs: number;
  panes: number;
  status: string | null;
}

interface ParsedHerdrAgent {
  name: string | null;
  kind: string | null;
  status: string | null;
  paneId: string;
  workspaceId: string | null;
  cwd: string | null;
  focused: boolean;
}

interface ParsedHerdrPane {
  paneId: string;
  workspaceId: string;
  title: string | null;
  cwd: string | null;
  agent: string | null;
  status: string | null;
  focused: boolean;
}

function parseHerdrWorkspaces(raw: unknown): ParsedHerdrWorkspace[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedHerdrWorkspace[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const id = nonEmptyString(item.id) ?? nonEmptyString(item.workspace_id);
    if (!id) continue;
    out.push({
      id,
      label: nonEmptyString(item.label) ?? id,
      focused: item.focused === true,
      tabs:
        typeof item.tabs === "number"
          ? item.tabs
          : typeof item.tab_count === "number"
            ? item.tab_count
            : 0,
      panes:
        typeof item.panes === "number"
          ? item.panes
          : typeof item.pane_count === "number"
            ? item.pane_count
            : 0,
      status: nonEmptyString(item.agent_status) ?? nonEmptyString(item.status),
    });
  }
  return out;
}

function parseHerdrAgents(raw: unknown): ParsedHerdrAgent[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedHerdrAgent[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const paneId = nonEmptyString(item.pane_id);
    if (!paneId) continue;
    out.push({
      name: nonEmptyString(item.name),
      kind: nonEmptyString(item.kind) ?? nonEmptyString(item.agent),
      status: nonEmptyString(item.status) ?? nonEmptyString(item.agent_status),
      paneId,
      workspaceId: nonEmptyString(item.workspace_id),
      cwd: nonEmptyString(item.cwd) ?? nonEmptyString(item.foreground_cwd),
      focused: item.focused === true,
    });
  }
  return out;
}

function parseHerdrPanes(raw: unknown): ParsedHerdrPane[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedHerdrPane[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const paneId = nonEmptyString(item.pane_id);
    if (!paneId) continue;
    out.push({
      paneId,
      workspaceId: nonEmptyString(item.workspace_id) ?? paneId.split(":")[0] ?? "—",
      title: nonEmptyString(item.title) ?? nonEmptyString(item.label),
      cwd: nonEmptyString(item.cwd) ?? nonEmptyString(item.foreground_cwd),
      agent: nonEmptyString(item.agent),
      status: nonEmptyString(item.status) ?? nonEmptyString(item.agent_status),
      focused: item.focused === true,
    });
  }
  return out;
}

/**
 * Formats a `herdr_snapshot` JSON payload into a schema-validated
 * `@unharness/protocol` declarative `CardArtifact` and a concise 1-line summary.
 */
export function formatHerdrSnapshotCard(
  parsed: Record<string, unknown>,
  provenance?: McpProvenance,
): { summary: string; title: string; card: CardArtifact } | null {
  if (!Array.isArray(parsed.workspaces) && !Array.isArray(parsed.panes)) {
    return null;
  }

  const workspaces = parseHerdrWorkspaces(parsed.workspaces);
  const agents = parseHerdrAgents(parsed.agents);
  const panes = parseHerdrPanes(parsed.panes);
  const focusedWorkspaceId = nonEmptyString(parsed.focused_workspace_id);
  const focusedPaneId = nonEmptyString(parsed.focused_pane_id);

  const workspaceLabelById = new Map<string, string>();
  for (const ws of workspaces) {
    workspaceLabelById.set(ws.id, ws.label);
  }
  const agentByPaneId = new Map<string, ParsedHerdrAgent>();
  for (const agent of agents) {
    agentByPaneId.set(agent.paneId, agent);
  }

  const allStatuses = [
    ...agents.map((a) => a.status),
    ...panes.map((p) => p.status),
    ...workspaces.map((w) => w.status),
  ];
  const overallTone: CardTone = allStatuses.includes("error")
    ? "error"
    : allStatuses.includes("blocked")
      ? "warn"
      : allStatuses.includes("working")
        ? "accent"
        : allStatuses.includes("done")
          ? "ok"
          : "neutral";

  const focusedWsLabel = focusedWorkspaceId
    ? (workspaceLabelById.get(focusedWorkspaceId) ?? focusedWorkspaceId)
    : null;
  const focusedBadge = focusedPaneId
    ? focusedWsLabel
      ? `${focusedWsLabel} · ${focusedPaneId}`
      : focusedPaneId
    : focusedWsLabel
      ? focusedWsLabel
      : undefined;

  const countsSubtitle = [
    `${workspaces.length} workspace${workspaces.length === 1 ? "" : "s"}`,
    `${panes.length} pane${panes.length === 1 ? "" : "s"}`,
    ...(agents.length > 0 ? [`${agents.length} agent${agents.length === 1 ? "" : "s"}`] : []),
  ].join(" · ");

  const blocks: CardBlock[] = [
    {
      type: "header",
      title: provenance?.host ? `Herdr · ${provenance.host}` : "Herdr Snapshot",
      subtitle: countsSubtitle,
      ...(focusedBadge ? { badge: focusedBadge } : {}),
      tone: overallTone,
    },
  ];

  if (panes.length > 0) {
    const rows: Record<string, CardTableCell>[] = panes.map((pane) => {
      const wsLabel = workspaceLabelById.get(pane.workspaceId) ?? pane.workspaceId;
      const agent = agentByPaneId.get(pane.paneId);
      const status = agent?.status ?? pane.status;
      const agentKind = agent?.kind ?? pane.agent;
      const titleText = agent?.name ?? pane.title ?? agentKind ?? "—";
      const isFocused = pane.focused || (focusedPaneId !== null && pane.paneId === focusedPaneId);

      const workspaceCell: CardTableCell = isFocused
        ? { text: wsLabel, badge: "focus", tone: "accent" }
        : wsLabel;
      const statusCell: CardTableCell = status
        ? {
            text: status,
            ...(agentKind ? { badge: agentKind } : {}),
            tone: herdrStatusTone(status),
          }
        : agentKind
          ? { text: agentKind, tone: "neutral" }
          : "—";
      const cwdCell: CardTableCell = pane.cwd ? { text: shortenCwd(pane.cwd), mono: true } : "—";

      return {
        workspace: workspaceCell,
        pane: { text: pane.paneId, mono: true },
        title: titleText,
        status: statusCell,
        cwd: cwdCell,
      };
    });

    blocks.push({
      type: "table",
      sortable: true,
      columns: [
        { key: "workspace", label: "Workspace" },
        { key: "pane", label: "Pane" },
        { key: "title", label: "Title" },
        { key: "status", label: "Status" },
        { key: "cwd", label: "Directory" },
      ],
      rows,
    });
  } else if (workspaces.length > 0) {
    const rows: Record<string, CardTableCell>[] = workspaces.map((ws) => ({
      workspace:
        ws.focused || ws.id === focusedWorkspaceId
          ? { text: ws.label, badge: "focus", tone: "accent" }
          : ws.label,
      tabs: ws.tabs,
      panes: ws.panes,
      status: ws.status ? { text: ws.status, tone: herdrStatusTone(ws.status) } : "—",
    }));

    blocks.push({
      type: "table",
      sortable: true,
      columns: [
        { key: "workspace", label: "Workspace" },
        { key: "tabs", label: "Tabs", align: "right" },
        { key: "panes", label: "Panes", align: "right" },
        { key: "status", label: "Status" },
      ],
      rows,
    });
  } else {
    blocks.push({
      type: "callout",
      tone: "neutral",
      text: "No active Herdr workspaces or panes.",
    });
  }

  const title = provenance?.host ? `Herdr Snapshot (${provenance.host})` : "Herdr Snapshot";
  const candidate: CardArtifact = {
    version: 1,
    title,
    subtitle: countsSubtitle,
    ...(focusedBadge ? { badge: focusedBadge } : {}),
    tone: overallTone,
    blocks,
  };

  const validated = CardArtifactSchema.safeParse(candidate);
  if (!validated.success) {
    return null;
  }

  const hostSuffix = provenance?.host ? ` (${provenance.host})` : "";
  const focusSuffix = focusedPaneId
    ? ` · focused ${focusedPaneId}`
    : focusedWorkspaceId
      ? ` · focused ${focusedWorkspaceId}`
      : "";
  const summary = `Herdr snapshot${hostSuffix}: ${countsSubtitle}${focusSuffix}.`;

  return {
    summary,
    title,
    card: validated.data,
  };
}

function formatKnownToolJsonReply(
  toolName: string,
  parsed: Record<string, unknown>,
): string | null {
  if (toolName === "calendar_create") {
    if (typeof parsed.created_count === "number") {
      const created = Array.isArray(parsed.created)
        ? (parsed.created as Array<{ title?: string; calendar?: string }>)
        : [];
      const skippedCount = typeof parsed.skipped_count === "number" ? parsed.skipped_count : 0;
      const cal = created[0]?.calendar ? ` in **${created[0].calendar}**` : "";
      const header = `Created ${parsed.created_count} event${parsed.created_count === 1 ? "" : "s"}${cal}${skippedCount > 0 ? ` (${skippedCount} duplicate${skippedCount === 1 ? "" : "s"} skipped)` : ""}.`;
      if (created.length === 0) return header;
      const preview = created
        .slice(0, 10)
        .map((e) => `- ${e.title ?? "(untitled)"}`)
        .join("\n");
      const more = created.length > 10 ? `\n- … (+${created.length - 10} more)` : "";
      return `${header}\n${preview}${more}`;
    }
    if (parsed.skipped_duplicate === true) {
      return `Skipped duplicate event **${String(parsed.title ?? "?")}** in **${String(parsed.calendar ?? "default")}**.`;
    }
    if (parsed.created === true) {
      return `Added **${String(parsed.title ?? "?")}** to **${String(parsed.calendar ?? "default")}** (${String(parsed.start ?? "?")} → ${String(parsed.end ?? "?")}).`;
    }
  }
  if (toolName === "calendar_update" && parsed.updated === true) {
    const spanSuffix = parsed.span === "future" ? " (this & future)" : "";
    return `Updated **${String(parsed.title ?? "?")}** in **${String(parsed.calendar ?? "default")}** (${String(parsed.start ?? "?")} → ${String(parsed.end ?? "?")})${spanSuffix}.`;
  }
  if (toolName === "calendar_delete" && parsed.deleted === true) {
    const spanSuffix = parsed.span === "future" ? " (this & future)" : "";
    return `Deleted **${String(parsed.title ?? "?")}** from **${String(parsed.calendar ?? "default")}**${spanSuffix}.`;
  }
  if (toolName === "imessage_send" && parsed.sent === true) {
    return `Sent iMessage to ${String(parsed.to ?? "?")}.`;
  }
  if (toolName === "reminders_add" && parsed.title) {
    return `Added reminder **${String(parsed.title)}** to **${String(parsed.list ?? "default")}**.`;
  }
  if (toolName === "reminders_complete" && parsed.completed === true) {
    return `Completed reminder ${String(parsed.id ?? "?")} in **${String(parsed.list ?? "default")}**.`;
  }
  if (toolName === "notes_write" && (parsed.created === true || parsed.updated === true)) {
    const verb = parsed.created === true ? "Created" : "Updated";
    return `${verb} Apple Note **${String(parsed.title ?? "?")}** in **${String(parsed.folder ?? "?")}**.`;
  }
  if (toolName === "schedule_create" && parsed.created === true) {
    const nextIso =
      typeof parsed.next_run_iso === "string" ? ` · next run \`${parsed.next_run_iso}\`` : "";
    return `Created recurring schedule **${String(parsed.label ?? "?")}** (\`${String(parsed.id ?? "?")}\`, ${String(parsed.schedule_display ?? "?")})${nextIso}.`;
  }
  if (toolName === "schedule_update" && parsed.updated === true) {
    const nextIso =
      typeof parsed.next_run_iso === "string" ? ` · next run \`${parsed.next_run_iso}\`` : "";
    return `Updated recurring schedule **${String(parsed.label ?? "?")}** (\`${String(parsed.id ?? "?")}\`, ${String(parsed.schedule_display ?? "?")})${nextIso}.`;
  }
  if (toolName === "mealie_mealplan_add" && parsed.created === true) {
    const label = parsed.title
      ? ` **${String(parsed.title)}**`
      : parsed.recipe_id
        ? ` recipe \`${String(parsed.recipe_id)}\``
        : "";
    return `Added Mealie ${String(parsed.entry_type ?? "meal")} plan on ${String(parsed.date ?? "?")}${label}.`;
  }
  if (toolName === "mealie_shopping_item_add" && parsed.created === true) {
    return `Added Mealie shopping item **${String(parsed.note ?? "?")}** to list \`${String(parsed.list_id ?? "?")}\`.`;
  }
  if (toolName === "sparkyfitness_log_entry" && parsed.logged === true) {
    return `Logged SparkyFitness **${String(parsed.type ?? "entry")}** (${String(parsed.value ?? "?")}) on ${String(parsed.date ?? "?")}.`;
  }
  if (toolName === "sparkyfitness_log_workout" && parsed.logged === true) {
    return `Logged SparkyFitness workout **${String(parsed.activity_type ?? "?")}** (${String(parsed.duration_minutes ?? "?")}m) on ${String(parsed.date ?? "?")}.`;
  }
  if (toolName === "github_comment_create" && parsed.created === true) {
    return `Commented on GitHub \`${String(parsed.repo ?? "?")}#${String(parsed.issue_number ?? "?")}\`${parsed.html_url ? ` (${String(parsed.html_url)})` : ""}.`;
  }
  if (toolName === "github_issue_create" && parsed.created === true) {
    return `Created GitHub issue \`${String(parsed.repo ?? "?")}#${String(parsed.number ?? "?")}\`: **${String(parsed.title ?? "?")}**.`;
  }
  if (toolName === "github_issue_edit" && parsed.updated === true) {
    return `Updated GitHub issue \`${String(parsed.repo ?? "?")}#${String(parsed.number ?? "?")}\` (${String(parsed.state ?? "?")}).`;
  }
  if (toolName === "github_pr_create" && parsed.created === true) {
    return `Created GitHub PR \`${String(parsed.repo ?? "?")}#${String(parsed.number ?? "?")}\`: **${String(parsed.title ?? "?")}**.`;
  }
  if (toolName === "github_pr_edit" && parsed.updated === true) {
    return `Updated GitHub PR \`${String(parsed.repo ?? "?")}#${String(parsed.number ?? "?")}\` (${String(parsed.state ?? "?")}).`;
  }
  if (toolName === "github_labels_add" && parsed.updated === true) {
    return `Added labels to GitHub \`${String(parsed.repo ?? "?")}#${String(parsed.issue_number ?? "?")}\`.`;
  }
  if (toolName === "github_reaction_add" && parsed.created === true) {
    return `Added reaction \`${String(parsed.content ?? "?")}\` on GitHub \`${String(parsed.repo ?? "?")}\`.`;
  }
  if (toolName === "seerr_request_create" && parsed.created === true) {
    const req = (parsed.request ?? {}) as Record<string, unknown>;
    const label = parsed.title ? ` **${String(parsed.title)}**` : "";
    return `Submitted Seerr ${String(req.media_type ?? "media")} request #${String(req.id ?? "?")}${label} (status: ${String(req.status ?? "pending")}).`;
  }
  if (toolName === "seerr_request_modify" && parsed.modified === true) {
    return `Completed Seerr request #${String(parsed.request_id ?? "?")} action **${String(parsed.action ?? "modify")}**.`;
  }
  if (toolName === "linkding_bookmark_create" && isPlainObject(parsed.bookmark)) {
    const bm = parsed.bookmark;
    const url = nonEmptyString(bm.url);
    const title = nonEmptyString(bm.title) ?? url ?? "bookmark";
    const idSuffix = bm.id !== undefined ? ` (#${String(bm.id)})` : "";
    const tags = Array.isArray(bm.tags)
      ? bm.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : [];
    const tagsSuffix = tags.length > 0 ? ` [${tags.map((t) => `#${t.trim()}`).join(", ")}]` : "";
    const urlSuffix = url && url !== title ? ` — ${url}` : "";
    return `Saved Linkding bookmark **${title}**${idSuffix}${tagsSuffix}${urlSuffix}.`;
  }
  if (toolName === "linkding_bookmark_update" && isPlainObject(parsed.bookmark)) {
    const bm = parsed.bookmark;
    const title = nonEmptyString(bm.title) ?? nonEmptyString(bm.url) ?? "bookmark";
    const idSuffix = bm.id !== undefined ? ` (#${String(bm.id)})` : "";
    const tags = Array.isArray(bm.tags)
      ? bm.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : [];
    const tagsSuffix = tags.length > 0 ? ` [${tags.map((t) => `#${t.trim()}`).join(", ")}]` : "";
    return `Updated Linkding bookmark **${title}**${idSuffix}${tagsSuffix}.`;
  }
  if (toolName === "linkding_bookmark_archive" && parsed.id !== undefined) {
    const verb =
      parsed.archived === false || parsed.action === "unarchived" ? "Unarchived" : "Archived";
    return `${verb} Linkding bookmark #${String(parsed.id)}.`;
  }
  if (toolName === "linkding_bookmarks_batch_update" && typeof parsed.total === "number") {
    const succeeded = typeof parsed.succeeded === "number" ? parsed.succeeded : 0;
    const failed = typeof parsed.failed === "number" ? parsed.failed : 0;
    const failSuffix = failed > 0 ? ` (${failed} failed)` : "";
    return `Updated ${succeeded}/${parsed.total} Linkding bookmark${parsed.total === 1 ? "" : "s"}${failSuffix}.`;
  }
  if (toolName === "ha_call_service" && parsed.ok === true && typeof parsed.service === "string") {
    const entityIds = Array.isArray(parsed.entity_ids)
      ? parsed.entity_ids.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : [];
    const areaId = nonEmptyString(parsed.area_id);
    const targetSuffix =
      entityIds.length > 0 && entityIds.length <= 3
        ? ` on ${entityIds.map((id) => `\`${id}\``).join(", ")}`
        : entityIds.length > 3
          ? ` on ${entityIds.length} entities`
          : areaId
            ? ` in area \`${areaId}\``
            : "";
    const changedCount = typeof parsed.changed_count === "number" ? parsed.changed_count : 0;
    const changedSuffix =
      changedCount > 0 ? ` (${changedCount} state${changedCount === 1 ? "" : "s"} changed)` : "";
    return `Called Home Assistant service \`${parsed.service}\`${targetSuffix}${changedSuffix}.`;
  }
  if (
    toolName === "herdr_agent_start" &&
    nonEmptyString(parsed.name) &&
    nonEmptyString(parsed.paneId)
  ) {
    const kind = nonEmptyString(parsed.kind) ?? "agent";
    const promptSuffix =
      parsed.prompted === true
        ? " with initial prompt"
        : nonEmptyString(parsed.reason)
          ? `; initial prompt not delivered: ${String(parsed.reason)}`
          : "";
    return `Started Herdr ${kind} agent **${String(parsed.name)}** in pane \`${String(parsed.paneId)}\`${promptSuffix}.`;
  }
  if (
    toolName === "herdr_agent_prompt" &&
    nonEmptyString(parsed.target) &&
    nonEmptyString(parsed.paneId)
  ) {
    return `Sent prompt to Herdr agent **${String(parsed.target)}** (\`${String(parsed.paneId)}\`).`;
  }
  if (
    toolName === "herdr_unblock" &&
    nonEmptyString(parsed.target) &&
    nonEmptyString(parsed.paneId)
  ) {
    const stateNote =
      parsed.unblocked === true
        ? `unblocked (now \`${String(parsed.currentStatus ?? "working")}\`)`
        : `sent, still \`${String(parsed.currentStatus ?? "blocked")}\``;
    return `Unblock response delivered to Herdr agent **${String(parsed.target)}** (\`${String(parsed.paneId)}\`): ${stateNote}.`;
  }
  if (toolName === "herdr_pane_close" && nonEmptyString(parsed.paneId)) {
    return `Closed Herdr pane \`${String(parsed.paneId)}\`.`;
  }
  if (
    toolName === "propose_plan" &&
    (parsed.status === "completed" || parsed.status === "failed") &&
    Array.isArray(parsed.completed) &&
    Array.isArray(parsed.unrun)
  ) {
    const total =
      typeof parsed.total_steps === "number" ? parsed.total_steps : parsed.completed.length;
    const completed = parsed.completed as Array<{
      step?: unknown;
      tool_name?: unknown;
      output?: unknown;
    }>;
    const failed = isPlainObject(parsed.failed)
      ? (parsed.failed as { step?: unknown; tool_name?: unknown; error?: unknown })
      : null;
    const unrun = parsed.unrun as Array<{ step?: unknown; tool_name?: unknown }>;
    const lines: string[] = [
      parsed.status === "completed"
        ? `Plan completed (${completed.length}/${total} steps).`
        : `Plan halted at step ${String(failed?.step ?? "?")} of ${total} (${completed.length} completed, 1 failed, ${unrun.length} unrun).`,
    ];
    for (const item of completed) {
      const out = typeof item.output === "string" ? item.output.trim() : "";
      const preview = out.length > 140 ? `${out.slice(0, 139)}…` : out;
      lines.push(
        `- Step ${String(item.step ?? "?")} (${String(item.tool_name ?? "?")}): completed${preview ? ` — ${preview}` : ""}`,
      );
    }
    if (failed) {
      lines.push(
        `- Step ${String(failed.step ?? "?")} (${String(failed.tool_name ?? "?")}): failed — ${String(failed.error ?? "unknown error")}`,
      );
    }
    for (const item of unrun) {
      lines.push(`- Step ${String(item.step ?? "?")} (${String(item.tool_name ?? "?")}): unrun`);
    }
    return lines.join("\n");
  }
  return null;
}

/**
 * Formats the output of a directly-executed approved tool into either:
 * - a declarative `@unharness/protocol` card artifact (`herdr_snapshot`),
 * - a dedicated human-readable text reply (known host mutation tools),
 * - a concise 1-line summary + untruncated `kind: "json"` artifact (generic JSON), or
 * - plain text (non-JSON output).
 */
export function formatDirectApprovalOutput(
  toolName: string,
  summary: string,
  rawOutput: string,
): DirectApprovalFormatResult {
  const parsed = parseDirectToolOutput(rawOutput);

  if (parsed.json !== undefined && parsed.jsonText !== undefined) {
    if (
      (toolName === "herdr_snapshot" || toolName.endsWith("_herdr_snapshot")) &&
      isPlainObject(parsed.json)
    ) {
      const cardResult = formatHerdrSnapshotCard(parsed.json, parsed.provenance);
      if (cardResult) {
        return {
          mode: "card",
          reply: cardResult.summary,
          cardTitle: cardResult.title,
          card: cardResult.card,
          cardJson: JSON.stringify(cardResult.card),
          rawJsonText: parsed.jsonText,
          ...(parsed.provenance ? { provenance: parsed.provenance } : {}),
        };
      }
    }

    if (isPlainObject(parsed.json)) {
      const canonicalToolName = resolveCanonicalToolName(toolName, parsed.provenance);
      const knownReply = formatKnownToolJsonReply(canonicalToolName, parsed.json);
      if (knownReply !== null) {
        return {
          mode: "formatted_text",
          reply: knownReply,
          rawJsonText: parsed.jsonText,
          ...(parsed.provenance ? { provenance: parsed.provenance } : {}),
        };
      }
    }

    const bytes = Buffer.byteLength(parsed.jsonText, "utf8");
    const hostSuffix = parsed.provenance?.host ? ` (${parsed.provenance.host})` : "";
    const shapeDesc = Array.isArray(parsed.json)
      ? `${parsed.json.length} item${parsed.json.length === 1 ? "" : "s"}`
      : isPlainObject(parsed.json)
        ? `${Object.keys(parsed.json).length} field${Object.keys(parsed.json).length === 1 ? "" : "s"}`
        : "JSON";
    const reply = `Completed ${toolName}${hostSuffix}: ${shapeDesc} (${formatByteSize(bytes)} JSON).`;
    const artifactTitle = parsed.provenance?.host
      ? `${toolName} output (${parsed.provenance.host})`
      : `${toolName} output`;

    return {
      mode: "json_artifact",
      reply,
      artifactTitle,
      rawJsonText: parsed.jsonText,
      ...(parsed.provenance ? { provenance: parsed.provenance } : {}),
    };
  }

  const trimmed = parsed.body;
  const reply = !trimmed
    ? `Done: ${summary}`
    : trimmed.length > 500
      ? `${trimmed.slice(0, 499)}…`
      : trimmed;

  return {
    mode: "plain_text",
    reply,
    ...(parsed.provenance ? { provenance: parsed.provenance } : {}),
  };
}
