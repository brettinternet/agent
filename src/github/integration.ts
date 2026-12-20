import { defineExtension } from "@earendil-works/pi-durable";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { validateGithubMutationScope } from "./client.ts";
import { type GithubConfig, GithubConfigSchema } from "./config.ts";
import { createGithubTools, GITHUB_MUTATING_TOOLS } from "./tools.ts";

function formatGithubApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  switch (toolName) {
    case "github_comment_create": {
      const repo = trimApprovalText(String(args.repo ?? "?"), 96);
      const num = String(args.issue_number ?? "?");
      const body = trimApprovalText(String(args.body ?? ""), 140);
      return {
        summary: `Comment on GitHub ${repo}#${num}: "${body}"`,
        title: `Comment on ${trimApprovalText(String(args.repo ?? "?"), 64)}#${num}`,
        hostBadge: "github",
        previewArgs: {
          repo: args.repo,
          issue_number: args.issue_number,
          body: args.body,
        },
      };
    }
    case "github_issue_create": {
      const repo = trimApprovalText(String(args.repo ?? "?"), 96);
      const title = trimApprovalText(String(args.title ?? "?"), 100);
      return {
        summary: `Create GitHub issue in ${repo}: "${title}"`,
        title: `Create issue in ${trimApprovalText(String(args.repo ?? "?"), 64)}`,
        hostBadge: "github",
        previewArgs: {
          repo: args.repo,
          title: args.title,
          body: args.body,
          labels: args.labels,
          assignees: args.assignees,
        },
      };
    }
    case "github_issue_edit": {
      const repo = trimApprovalText(String(args.repo ?? "?"), 96);
      const num = String(args.issue_number ?? "?");
      const fields: string[] = [];
      if (typeof args.title === "string")
        fields.push(`title="${trimApprovalText(args.title, 60)}"`);
      if (typeof args.state === "string") fields.push(`state=${args.state}`);
      if (Array.isArray(args.labels)) fields.push(`labels=${args.labels.length}`);
      return {
        summary: `Edit GitHub issue ${repo}#${num}${fields.length > 0 ? ` (${fields.join(", ")})` : ""}`,
        title: `Edit issue ${trimApprovalText(String(args.repo ?? "?"), 64)}#${num}`,
        hostBadge: "github",
        previewArgs: {
          repo: args.repo,
          issue_number: args.issue_number,
          title: args.title,
          state: args.state,
          labels: args.labels,
          assignees: args.assignees,
          body: args.body,
        },
      };
    }
    case "github_pr_create": {
      const repo = trimApprovalText(String(args.repo ?? "?"), 96);
      const title = trimApprovalText(String(args.title ?? "?"), 100);
      const head = trimApprovalText(String(args.head ?? "?"), 48);
      const base = trimApprovalText(String(args.base ?? "?"), 48);
      return {
        summary: `Create GitHub PR in ${repo} (${head} -> ${base}): "${title}"`,
        title: `Create PR in ${trimApprovalText(String(args.repo ?? "?"), 64)}`,
        hostBadge: "github",
        previewArgs: {
          repo: args.repo,
          title: args.title,
          head: args.head,
          base: args.base,
          draft: args.draft,
          body: args.body,
        },
      };
    }
    case "github_pr_edit": {
      const repo = trimApprovalText(String(args.repo ?? "?"), 96);
      const num = String(args.pull_number ?? "?");
      const fields: string[] = [];
      if (typeof args.title === "string")
        fields.push(`title="${trimApprovalText(args.title, 60)}"`);
      if (typeof args.state === "string") fields.push(`state=${args.state}`);
      if (typeof args.base === "string") fields.push(`base=${trimApprovalText(args.base, 48)}`);
      return {
        summary: `Edit GitHub PR ${repo}#${num}${fields.length > 0 ? ` (${fields.join(", ")})` : ""}`,
        title: `Edit PR ${trimApprovalText(String(args.repo ?? "?"), 64)}#${num}`,
        hostBadge: "github",
        previewArgs: {
          repo: args.repo,
          pull_number: args.pull_number,
          title: args.title,
          state: args.state,
          base: args.base,
          body: args.body,
        },
      };
    }
    case "github_labels_add": {
      const repo = trimApprovalText(String(args.repo ?? "?"), 96);
      const num = String(args.issue_number ?? "?");
      const labels = Array.isArray(args.labels)
        ? args.labels.map((l) => trimApprovalText(String(l), 32)).join(", ")
        : "?";
      return {
        summary: `Add GitHub labels [${labels}] to ${repo}#${num}`,
        title: `Add labels to ${trimApprovalText(String(args.repo ?? "?"), 64)}#${num}`,
        hostBadge: "github",
        previewArgs: {
          repo: args.repo,
          issue_number: args.issue_number,
          labels: args.labels,
        },
      };
    }
    case "github_reaction_add": {
      const repo = trimApprovalText(String(args.repo ?? "?"), 96);
      const target =
        args.comment_id !== undefined
          ? `comment ${String(args.comment_id)}`
          : `#${String(args.issue_number ?? "?")}`;
      return {
        summary: `Add GitHub reaction ${String(args.content ?? "?")} on ${repo} ${target}`,
        title: `Add reaction ${String(args.content ?? "?")} on ${trimApprovalText(String(args.repo ?? "?"), 64)}`,
        hostBadge: "github",
        previewArgs: {
          repo: args.repo,
          issue_number: args.issue_number,
          comment_id: args.comment_id,
          content: args.content,
        },
      };
    }
    default:
      return null;
  }
}

export const githubIntegration: AgentExtension<GithubConfig> = {
  id: "github",
  kind: "builtin",
  configKey: "github",
  configSchema: GithubConfigSchema,
  operatorDestinations(config) {
    return config.allowed_repos.map((repo) => `github:${repo.toLowerCase()}`);
  },
  extension({ config }) {
    return defineExtension({
      name: "github",
      tools: createGithubTools(config),
    });
  },
  labels: {
    github_repos_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
    github_issues_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
    github_prs_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
    github_checks_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
    github_notifications_list: {
      integrity: "untrusted",
      confidentiality: "private",
      sink: "egress",
    },
    github_comment_create: {
      integrity: "trusted",
      confidentiality: "private",
      sink: ["egress", "mutation"],
    },
    github_issue_create: {
      integrity: "trusted",
      confidentiality: "private",
      sink: ["egress", "mutation"],
    },
    github_issue_edit: {
      integrity: "trusted",
      confidentiality: "private",
      sink: ["egress", "mutation"],
    },
    github_pr_create: {
      integrity: "trusted",
      confidentiality: "private",
      sink: ["egress", "mutation"],
    },
    github_pr_edit: {
      integrity: "trusted",
      confidentiality: "private",
      sink: ["egress", "mutation"],
    },
    github_labels_add: {
      integrity: "trusted",
      confidentiality: "private",
      sink: ["egress", "mutation"],
    },
    github_reaction_add: {
      integrity: "trusted",
      confidentiality: "private",
      sink: ["egress", "mutation"],
    },
  },
  toolGroups: [
    {
      id: "github",
      summary:
        "Read-only personal GitHub inspection (repos, issues, PRs, CI checks/workflow runs, notifications) scoped to allowed owners/repos, plus optional Tier-2 approval-gated writes",
      tools: [
        "github_repos_list",
        "github_issues_list",
        "github_prs_list",
        "github_checks_list",
        "github_notifications_list",
        "github_comment_create",
        "github_issue_create",
        "github_issue_edit",
        "github_pr_create",
        "github_pr_edit",
        "github_labels_add",
        "github_reaction_add",
      ],
    },
  ],
  mutatingTools: GITHUB_MUTATING_TOOLS,
  formatApproval: formatGithubApproval,
  crossHostTarget: "github",
  validateMutation(toolName, args, { config }) {
    if (!(GITHUB_MUTATING_TOOLS as readonly string[]).includes(toolName) || !config) {
      return { ok: true };
    }
    return validateGithubMutationScope(config, args);
  },
  doctorChecks({ config, env }) {
    if (!config.enabled) return [];
    const hasScope = config.allowed_owners.length > 0 || config.allowed_repos.length > 0;
    const hasToken = Boolean(env[config.token_env]?.trim());
    if (!hasScope) {
      return [
        {
          name: "github",
          status: "fail",
          detail:
            "enabled but neither github.allowed_owners nor github.allowed_repos is configured",
        },
      ];
    }
    if (!hasToken) {
      return [
        {
          name: "github",
          status: "fail",
          detail: `enabled but ${config.token_env} is not set in .env.local`,
        },
      ];
    }
    return [
      {
        name: "github",
        status: "pass",
        detail: `ready (token via ${config.token_env}; owners=${config.allowed_owners.length}, repos=${config.allowed_repos.length}, mutations=${config.allow_mutations ? "approval-gated" : "disabled"})`,
      },
    ];
  },
  statusSummary(config) {
    return {
      enabled: config.enabled,
      allowMutations: config.allow_mutations,
      allowedOwnerCount: config.allowed_owners.length,
      allowedRepoCount: config.allowed_repos.length,
    };
  },
};
