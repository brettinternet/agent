import type { Usage } from "@earendil-works/pi-ai";
import type { ModelRef, UsageState } from "@earendil-works/pi-durable";
import type { ContextStats } from "../context.ts";
import type { DeepJobRecord } from "../deep-worker.ts";
import type { WatchEntry } from "../herdr/watcher.ts";
import { isThinkingLevel, THINKING_LEVELS } from "../models.ts";
import type { ApprovalRecord } from "../policy/gate.ts";
import type { AgentService } from "../service.ts";
import type { StoredWatchHost } from "../watch/store.ts";

export interface StatusSnapshot {
  provider: string;
  modelId: string;
  thinkingLevel: string;
  deepModel?: ModelRef;
  deepThinkingLevel?: string;
  lazyToolsEnabled?: boolean;
  activeDeepJobs?: readonly DeepJobRecord[];
  context?: ContextStats;
  pendingApprovals: number;
  watchHosts: readonly StoredWatchHost[];
  herdrWatches: readonly WatchEntry[];
}

export function formatCompactNumber(value: number): string {
  const n = Math.max(0, value);
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(n));
}

export function formatCost(usd: number): string {
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatRelativeAge(timestampMs: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestampMs);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export function formatTimeRemaining(expiresAtMs: number, now = Date.now()): string {
  const diff = expiresAtMs - now;
  if (diff <= 0) return "expired";
  if (diff < 60_000) return "<1m";
  if (diff < 3_600_000) return `${Math.ceil(diff / 60_000)}m`;
  const hours = Math.floor(diff / 3_600_000);
  const mins = Math.ceil((diff % 3_600_000) / 60_000);
  return mins > 0 && mins < 60 ? `${hours}h ${mins}m` : `${hours + (mins >= 60 ? 1 : 0)}h`;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatStatusCommand(snapshot: StatusSnapshot, now = Date.now()): string {
  const lines: string[] = [
    "**Status**",
    "",
    `- **Model:** \`${snapshot.provider}/${snapshot.modelId}\` · thinking \`${snapshot.thinkingLevel}\``,
  ];
  if (snapshot.deepModel) {
    const deepThinking = snapshot.deepThinkingLevel ?? "high";
    const lazySuffix = snapshot.lazyToolsEnabled ? " · lazy tools" : "";
    lines.push(
      `- **Deep worker:** \`${snapshot.deepModel.provider}/${snapshot.deepModel.modelId}\` · thinking \`${deepThinking}\`${lazySuffix}`,
    );
  }
  if (snapshot.activeDeepJobs && snapshot.activeDeepJobs.length > 0) {
    const labels = snapshot.activeDeepJobs.map((j) => `\`${j.id}\` ${j.label}`).join(", ");
    lines.push(`- **Deep tasks:** ${snapshot.activeDeepJobs.length} running (${labels})`);
  }
  if (snapshot.context) {
    const ctx = snapshot.context;
    const tokenPart =
      ctx.maxTokens > 0
        ? `~\`${formatCompactNumber(ctx.estimatedTokens)}\` / \`${formatCompactNumber(ctx.maxTokens)}\` tokens`
        : `~\`${formatCompactNumber(ctx.estimatedTokens)}\` tokens`;
    lines.push(`- **Context:** ${tokenPart} · ${pluralize(ctx.turns, "turn")}`);
  }
  lines.push(
    snapshot.pendingApprovals === 0
      ? "- **Approvals:** none"
      : `- **Approvals:** ${snapshot.pendingApprovals} pending (/approvals)`,
  );

  if (snapshot.watchHosts.length === 0) {
    lines.push("- **Watch hosts:** none");
  } else {
    lines.push("", `**Watch hosts (${snapshot.watchHosts.length})**`);
    for (const host of snapshot.watchHosts) {
      const counts = [pluralize(host.itemCount, "item")];
      if (host.openFollowupCount > 0) {
        counts.push(pluralize(host.openFollowupCount, "follow-up"));
      }
      const age = host.lastSeenAt > 0 ? ` · ${formatRelativeAge(host.lastSeenAt, now)}` : "";
      lines.push(`- **${host.host}**${age} · ${counts.join(", ")}`);
      const sources =
        host.sources.length === 0
          ? "_no sources_"
          : host.sources.map((s) => `\`${s}\``).join(" · ");
      lines.push(`  ${sources}`);
    }
  }

  if (snapshot.herdrWatches.length === 0) {
    lines.push(
      snapshot.watchHosts.length === 0
        ? "- **Herdr watches:** none"
        : "\n- **Herdr watches:** none",
    );
  } else {
    lines.push("", `**Herdr watches (${snapshot.herdrWatches.length})**`);
    for (const entry of snapshot.herdrWatches) {
      const states = entry.until.filter((s) => s !== "absent" && s !== "unknown");
      const suffix = states.length > 0 ? ` (${states.map((s) => `\`${s}\``).join(", ")})` : "";
      lines.push(`- \`${entry.name}\`${suffix}`);
    }
  }

  return lines.join("\n");
}

function formatUsageLine(id: string, usage: Usage): string[] {
  const parts = [
    `In \`${formatCompactNumber(usage.input)}\``,
    usage.reasoning && usage.reasoning > 0
      ? `Out \`${formatCompactNumber(usage.output)}\` (\`${formatCompactNumber(usage.reasoning)}\` reasoning)`
      : `Out \`${formatCompactNumber(usage.output)}\``,
  ];

  const cacheParts: string[] = [];
  if (usage.cacheRead > 0) cacheParts.push(`\`${formatCompactNumber(usage.cacheRead)}\` read`);
  if (usage.cacheWrite > 0) cacheParts.push(`\`${formatCompactNumber(usage.cacheWrite)}\` write`);
  if (cacheParts.length > 0) {
    parts.push(`Cache ${cacheParts.join(" / ")}`);
  }

  return [`- \`${id}\` — **${formatCost(usage.cost.total)}**`, `  ${parts.join(" · ")}`];
}

function sortUsageEntries(entries: Array<[string, Usage]>): Array<[string, Usage]> {
  return [...entries].sort(([, a], [, b]) => {
    if (b.cost.total !== a.cost.total) return b.cost.total - a.cost.total;
    return b.totalTokens - a.totalTokens;
  });
}

export function formatUsageCommand(usage: UsageState): string {
  const models = sortUsageEntries(Object.entries(usage.models));
  const tools = sortUsageEntries(Object.entries(usage.tools));

  if (models.length === 0 && tools.length === 0) {
    return "**Usage**\n\nNo model usage recorded yet.";
  }

  const totalCost =
    models.reduce((sum, [, u]) => sum + u.cost.total, 0) +
    tools.reduce((sum, [, u]) => sum + u.cost.total, 0);

  const lines: string[] = [`**Usage** — **${formatCost(totalCost)}** total`];

  if (models.length > 0) {
    lines.push("");
    for (const [id, u] of models) {
      lines.push(...formatUsageLine(id, u));
    }
  }

  if (tools.length > 0) {
    lines.push("", "**Tool usage**");
    for (const [id, u] of tools) {
      lines.push(...formatUsageLine(id, u));
    }
  }

  return lines.join("\n");
}

export function formatApprovalsCommand(
  pending: readonly ApprovalRecord[],
  now = Date.now(),
): string {
  if (pending.length === 0) {
    return "**Approvals**\n\nNo pending approvals.";
  }

  const lines: string[] = [`**Pending approvals (${pending.length})**`, ""];
  for (const approval of pending) {
    const remaining = formatTimeRemaining(approval.expiresAt, now);
    const expiryLabel = remaining === "expired" ? "expired" : `expires in ${remaining}`;
    lines.push(`- \`${approval.id}\` · ${expiryLabel}`);
    lines.push(`  ${approval.summary}`);
  }
  lines.push(
    "",
    pending.length > 1
      ? "Reply `/approve <id>`, `/deny <id>`, `/approve all`, or `/deny all`."
      : "Reply `/approve <id>` or `/deny <id>`.",
  );
  return lines.join("\n");
}

export async function handleSlashCommand(
  service: AgentService,
  command: string,
  args: string,
): Promise<string | null> {
  switch (command) {
    case "status": {
      const jobs = await service.listDeepJobs();
      const activeDeepJobs = jobs.filter((j) => j.status === "queued" || j.status === "running");
      return formatStatusCommand({
        provider: service.model.provider,
        modelId: service.model.modelId,
        thinkingLevel: service.thinkingLevel,
        deepModel: service.deepModel,
        deepThinkingLevel: service.deepThinkingLevel,
        lazyToolsEnabled: service.lazyToolsEnabled,
        activeDeepJobs,
        context: await service.contextStats(),
        pendingApprovals: service.policy.listPending().length,
        watchHosts: service.watch.listHosts(),
        herdrWatches: service.herdr?.watcher.list() ?? [],
      });
    }
    case "deep": {
      const goal = args.trim();
      if (!goal) {
        return "Usage: `/deep <request>` — spawns a background deep-reasoning worker and sends the result when ready.";
      }
      try {
        const job = await service.startDeepTask({ goal });
        return `Started deep task \`${job.id}\` (**${job.label}**) on \`${job.model.provider}/${job.model.modelId}\` (thinking \`${job.thinkingLevel}\`). I'll send the result when it finishes.`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    case "think": {
      const requested = args.trim().toLowerCase();
      if (!requested) {
        return `Root thinking: \`${service.thinkingLevel}\` (\`${service.model.provider}/${service.model.modelId}\`) · Deep worker: \`${service.deepThinkingLevel}\` (\`${service.deepModel.provider}/${service.deepModel.modelId}\`).\nSet with \`/think <${THINKING_LEVELS.join("|")}>\`.`;
      }
      if (!isThinkingLevel(requested)) {
        return `Invalid thinking level \`${requested}\`. Valid levels: ${THINKING_LEVELS.map((l) => `\`${l}\``).join(", ")}.`;
      }
      try {
        await service.setThinkingLevel(requested);
        return `Root thinking set to \`${requested}\` for \`${service.model.provider}/${service.model.modelId}\`.`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    case "usage":
      return formatUsageCommand(await service.usage());
    case "new": {
      const note = args.trim();
      await service.resetContext(note || undefined);
      return note
        ? `Started a fresh thread with note: ${note}`
        : "Started a fresh thread. Earlier messages stay searchable via history recall and durable memory.";
    }
    case "compact": {
      const res = await service.compactContext(args.trim() || undefined);
      if (res.compacted) {
        return `Compacted context: \`${formatCompactNumber(res.beforeTokens)}\` → \`${formatCompactNumber(res.afterTokens)}\` tokens.`;
      }
      const stats = await service.contextStats();
      return `Context is already small (~\`${formatCompactNumber(res.beforeTokens)}\` tokens, below the \`${formatCompactNumber(stats.keepRecentTokens)}\` keep-recent window). Use \`/new\` to start a fresh thread.`;
    }
    case "stop": {
      const all = args === "all";
      await service.stop(all);
      return all ? "Stopped active and background runs." : "Stopped active run.";
    }
    case "approvals":
      return formatApprovalsCommand(service.policy.listPending());
    case "approve": {
      const target = args.trim();
      if (!target) return "Usage: `/approve <id|all>`";
      const res =
        target.toLowerCase() === "all"
          ? await service.resolveAllApprovals("approved")
          : await service.resolveApproval(target, "approved");
      return res.reply ? `${res.message}\n\n${res.reply}` : res.message;
    }
    case "deny": {
      const target = args.trim();
      if (!target) return "Usage: `/deny <id|all>`";
      const res =
        target.toLowerCase() === "all"
          ? await service.resolveAllApprovals("denied")
          : await service.resolveApproval(target, "denied");
      return res.message;
    }
    default:
      return null;
  }
}
