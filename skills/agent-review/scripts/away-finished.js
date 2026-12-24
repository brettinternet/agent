// Away-and-agent-finished routine (BL-70 / §11).
// Inspects CI and git diff read-only and notifies only when reviewable or broken.

const payload = (await get_input()) || {};
const event = payload.event || {};
const presence = payload.presence || "away";

if (presence === "active") {
  return { notify: false, reason: "operator_active" };
}

function parseDetailsMetadata(raw) {
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Fall through to plain-text key: value metadata headers (e.g. HerdrWatcher events).
  }
  const headerBlock = raw.split(/\r?\n\r?\n/, 1)[0] || "";
  const out = {};
  for (const line of headerBlock.split(/\r?\n/)) {
    const match = /^([a-z0-9_]+):\s*(.+)$/i.exec(line.trim());
    if (match) {
      out[match[1].toLowerCase()] = match[2].trim();
    }
  }
  return out;
}

function extractGithubJson(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

const details = parseDetailsMetadata(event.details);
const projectRepo =
  typeof event.project === "string" && !event.project.startsWith("herdr:") ? event.project : "";
const repository = payload.repository || details.repository || details.cwd || projectRepo || "";
const githubRepo = payload.github_repo || details.github_repo || "";
const gitRef = payload.ref || details.ref || "";
const herdrLabels = (event.herdr && event.herdr.labels) || {};
const gitBranch = payload.branch || details.branch || herdrLabels.branch || "";
const workItem = typeof herdrLabels.bl === "string" ? `${herdrLabels.bl} · ` : "";

// 1. Inspect CI first (before untrusted local repo output enters context labels).
let ciState = "none";
let ciFailures = [];
let ciPending = [];
let ciPassed = 0;

if (githubRepo && "github_checks_list" in tools && typeof tools.github_checks_list === "function") {
  const checkArgs = { repo: githubRepo };
  if (gitRef) checkArgs.ref = gitRef;
  if (gitBranch) checkArgs.branch = gitBranch;
  const rawChecks = await tools.github_checks_list(checkArgs);
  const parsedChecks = extractGithubJson(rawChecks) || {};
  const checkRuns = Array.isArray(parsedChecks.check_runs) ? parsedChecks.check_runs : [];
  const workflowRuns = Array.isArray(parsedChecks.workflow_runs) ? parsedChecks.workflow_runs : [];
  const allRuns = [...checkRuns, ...workflowRuns];

  for (const run of allRuns) {
    const name = String(run.name || run.workflow_name || "check");
    const status = String(run.status || "").toLowerCase();
    const conclusion = String(run.conclusion || "").toLowerCase();
    if (
      conclusion === "failure" ||
      conclusion === "timed_out" ||
      conclusion === "action_required" ||
      conclusion === "cancelled"
    ) {
      ciFailures.push(`${name} (${conclusion})`);
    } else if (
      status === "queued" ||
      status === "in_progress" ||
      status === "pending" ||
      status === "waiting" ||
      status === "requested"
    ) {
      ciPending.push(`${name} (${status})`);
    } else if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") {
      ciPassed += 1;
    }
  }

  if (ciFailures.length > 0) {
    ciState = "failing";
  } else if (ciPending.length > 0) {
    ciState = "pending";
  } else if (ciPassed > 0) {
    ciState = "passing";
  }
}

function unwrapToolText(raw) {
  let text = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
  text = text.trim();
  text = text.replace(/^\[host=[^\n]+\]\r?\n/, "").trim();
  const framed = /^<external_data\b[^>]*>([\s\S]*?)<\/external_data>$/i.exec(text);
  if (framed) {
    text = framed[1].trim();
  }
  return text;
}

function findGitInspectTool() {
  if ("git_inspect" in tools && typeof tools.git_inspect === "function") {
    return tools.git_inspect;
  }
  const preferredHost = String(details.machine || event.client || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_");
  const bridgedNames = Object.keys(tools).filter((name) =>
    /^mcp_[a-z0-9_]+_git_inspect$/.test(name),
  );
  if (bridgedNames.length === 0) return null;
  if (preferredHost) {
    const exact = bridgedNames.find((name) => name === `mcp_${preferredHost}_git_inspect`);
    if (exact) return tools[exact];
  }
  const macHost = bridgedNames.find((name) => name === "mcp_mac_host_git_inspect");
  return tools[macHost || bridgedNames[0]];
}

function truncateAtLineBoundary(text, maxChars) {
  const normalized = String(text || "").trim();
  if (normalized.length <= maxChars) return normalized;
  const lines = normalized.split("\n");
  const kept = [];
  let length = 0;
  for (const line of lines) {
    const next = kept.length === 0 ? line.length : length + 1 + line.length;
    if (next > maxChars - 24) break;
    kept.push(line);
    length = next;
  }
  const remaining = lines.length - kept.length;
  if (kept.length > 0 && remaining > 0) {
    return `${kept.join("\n")}\n… (+${remaining} more ${remaining === 1 ? "line" : "lines"})`;
  }
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

// 2. Inspect repository diff, status, and branch divergence read-only.
const gitInspect = findGitInspectTool();
let hasDiff = false;
let diffSummary = "";
if (repository && gitInspect) {
  const textDiff = unwrapToolText(await gitInspect({ action: "diff", repository }));
  if (
    textDiff &&
    !/\(no visible changed files\)|no visible (?:(?:un)?staged )?changes|\(no diff\)|^no changes/i.test(
      textDiff,
    )
  ) {
    hasDiff = true;
    diffSummary = truncateAtLineBoundary(textDiff, 1200);
  }
  if (!hasDiff) {
    const textStatus = unwrapToolText(await gitInspect({ action: "status", repository }));
    const lines = textStatus
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const branchLine = lines.find((line) => line.startsWith("## ")) || "";
    const dirtyLines = lines.filter(
      (line) => !line.startsWith("## ") && !/working tree clean/i.test(line),
    );
    if (dirtyLines.length > 0) {
      hasDiff = true;
      diffSummary = truncateAtLineBoundary(dirtyLines.join("\n"), 1200);
    } else if (/\[ahead \d+/i.test(branchLine)) {
      hasDiff = true;
      diffSummary = truncateAtLineBoundary(branchLine, 1200);
    } else {
      const branchName = branchLine.replace(/^##\s+/, "").split("...")[0].trim();
      if (
        branchName &&
        branchName !== "main" &&
        branchName !== "master" &&
        !branchName.startsWith("HEAD")
      ) {
        try {
          const textDiv = unwrapToolText(
            await gitInspect({
              action: "branch_divergence",
              repository,
              base_revision: "main",
              head_revision: "HEAD",
            }),
          );
          const aheadMatch = /\b(\d+)\s+ahead\b/i.exec(textDiv);
          if (aheadMatch && Number(aheadMatch[1]) > 0) {
            hasDiff = true;
            diffSummary = truncateAtLineBoundary(textDiv, 1200);
          }
        } catch {
          // Repo may not have a local `main` ref; keep working-tree result.
        }
      }
    }
  }
}

// Persist last inspected snapshot per skill via codemode store().
store("last_check", {
  repository,
  githubRepo,
  ciState,
  hasDiff,
  failureCount: ciFailures.length,
  pendingCount: ciPending.length,
});

// 3. Notify only when broken (failing CI) or reviewable (non-empty diff and CI not pending).
if (ciState === "failing") {
  const label = workItem + (herdrLabels.repo || repository || githubRepo || event.project || "coding agent");
  return {
    notify: true,
    urgency: "high",
    title: `Broken CI after agent finished (${label})`,
    message: [
      `CI failed for ${label}: ${ciFailures.join(", ")}.`,
      hasDiff ? `Diff:\n${diffSummary}` : "Working tree clean.",
    ].join("\n\n"),
  };
}

if (hasDiff && ciState !== "pending") {
  const label = workItem + (herdrLabels.repo || repository || githubRepo || event.project || "coding agent");
  const ciNote =
    ciState === "passing" ? `CI passing (${ciPassed} check${ciPassed === 1 ? "" : "s"}).` : "No CI checks configured.";
  return {
    notify: true,
    urgency: "normal",
    title: `Ready for review (${label})`,
    message: [`${label} finished with reviewable changes. ${ciNote}`, diffSummary].join("\n\n"),
  };
}

return {
  notify: false,
  reason: ciState === "pending" ? "ci_pending" : "nothing_to_review",
};
