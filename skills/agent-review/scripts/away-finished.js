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
const gitBranch = payload.branch || details.branch || "";

// 1. Inspect CI first (before untrusted local repo output enters context labels).
let ciState = "none";
let ciFailures = [];
let ciPending = [];
let ciPassed = 0;

if (githubRepo && typeof tools.github_checks_list === "function") {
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

// 2. Inspect repository diff and status read-only.
let hasDiff = false;
let diffSummary = "";
if (repository && typeof tools.git_inspect === "function") {
  const rawDiff = await tools.git_inspect({ action: "diff", repository });
  const textDiff = typeof rawDiff === "string" ? rawDiff.trim() : JSON.stringify(rawDiff);
  if (
    textDiff &&
    !/\(no visible changed files\)|no visible (?:(?:un)?staged )?changes|\(no diff\)|^no changes/i.test(
      textDiff,
    )
  ) {
    hasDiff = true;
    diffSummary = textDiff.slice(0, 600);
  }
  if (!hasDiff) {
    const rawStatus = await tools.git_inspect({ action: "status", repository });
    const textStatus = typeof rawStatus === "string" ? rawStatus.trim() : JSON.stringify(rawStatus);
    const dirtyLines = textStatus
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("## ") && !/working tree clean/i.test(line));
    if (dirtyLines.length > 0) {
      hasDiff = true;
      diffSummary = dirtyLines.join("\n").slice(0, 600);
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
  const label = repository || githubRepo || event.project || "coding agent";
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
  const label = repository || githubRepo || event.project || "coding agent";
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
