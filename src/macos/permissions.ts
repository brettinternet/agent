#!/usr/bin/env bun
/**
 * Trigger and verify macOS TCC (Automation, Files & Folders, Full Disk Access)
 * permissions for enabled integrations ahead of time so the daemon does not
 * block on interactive system dialogs later.
 */
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { loadConfig, resolveLocalPath } from "../config.ts";
import { getExtensionConfig } from "../extensions/registry.ts";
import { type MacosConfig, macosExtension } from "./extension.ts";
import { notesExtension } from "./notes-extension.ts";
import { bunCommandRunner, type CommandRunner, runJxa } from "./runner.ts";

export type PermissionStatus = "granted" | "denied" | "missing" | "error";

export type PermissionKind = "automation" | "full_disk_access" | "files_and_folders";

export interface PermissionTarget {
  id: string;
  label: string;
  kind: PermissionKind;
  app?: string;
  script?: string;
  path?: string;
}

export interface PermissionProbeResult {
  id: string;
  label: string;
  kind: PermissionKind;
  status: PermissionStatus;
  detail: string;
}

export interface PermissionPassResult {
  context: "direct" | "launchd";
  processLabel: string;
  results: PermissionProbeResult[];
}

const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
const LAUNCHD_WAIT_TIMEOUT_MS = 300_000;
const SERVICE_LABEL = "com.local.agent";
export const PERMISSIONS_SERVICE_LABEL = "com.local.agent.permissions";

// Strictly read-only, non-destructive JXA probes. They return only counts
// (never personal content) while exercising Apple Events + app data access.
const JXA_PROBES: Record<string, { app: string; label: string; script: string }> = {
  calendar: {
    app: "Calendar",
    label: "Calendar (Automation)",
    script: `
function run() {
  const app = Application("Calendar");
  const count = app.calendars.length;
  return JSON.stringify({ count });
}
`,
  },
  reminders: {
    app: "Reminders",
    label: "Reminders (Automation)",
    script: `
function run() {
  const app = Application("Reminders");
  const count = app.lists.length;
  return JSON.stringify({ count });
}
`,
  },
  contacts: {
    app: "Contacts",
    label: "Contacts (Automation)",
    script: `
function run() {
  const app = Application("Contacts");
  const count = app.people.length;
  if (count > 0) Boolean(app.people[0].name());
  return JSON.stringify({ count });
}
`,
  },
  notes: {
    app: "Notes",
    label: "Notes (Automation)",
    script: `
function run() {
  const app = Application("Notes");
  const count = app.folders.length;
  return JSON.stringify({ count });
}
`,
  },
  mail: {
    app: "Mail",
    label: "Mail (Automation)",
    script: `
function run() {
  const app = Application("Mail");
  const count = app.accounts.length;
  return JSON.stringify({ count });
}
`,
  },
  messages: {
    app: "Messages",
    label: "Messages (Automation)",
    script: `
function run() {
  const app = Application("Messages");
  const count = app.services.length;
  return JSON.stringify({ count });
}
`,
  },
};

export function buildMacosPermissionTargets(
  config: MacosConfig,
  options: {
    rootDir?: string;
    includeAll?: boolean;
    chatDbPath?: string;
    notesVaultDir?: string;
  } = {},
): PermissionTarget[] {
  const rootDir = options.rootDir ?? process.cwd();
  const includeAll = options.includeAll ?? false;
  const chatDbPath = options.chatDbPath ?? join(homedir(), "Library", "Messages", "chat.db");
  const targets: PermissionTarget[] = [];

  const automationKeys: Array<{ key: keyof typeof JXA_PROBES; enabled: boolean }> = [
    { key: "calendar", enabled: config.calendar },
    { key: "reminders", enabled: config.reminders },
    { key: "contacts", enabled: config.contacts },
    { key: "notes", enabled: config.notes },
    { key: "mail", enabled: config.mail },
    { key: "messages", enabled: config.imessage_send },
  ];

  for (const item of automationKeys) {
    if (!includeAll && !item.enabled) continue;
    const spec = JXA_PROBES[item.key];
    if (!spec) continue;
    targets.push({
      id: item.key,
      label: spec.label,
      kind: "automation",
      app: spec.app,
      script: spec.script,
    });
  }

  if (includeAll || config.imessage_read) {
    targets.push({
      id: "imessage_read",
      label: "Messages chat.db (Full Disk Access)",
      kind: "full_disk_access",
      path: chatDbPath,
    });
  }

  const vaultDir = resolveLocalPath(
    rootDir,
    options.notesVaultDir?.trim() || config.notes_vault_dir,
  );
  if (vaultDir) {
    targets.push({
      id: "notes_vault",
      label: "Notes Vault (Files & Folders)",
      kind: "files_and_folders",
      path: vaultDir,
    });
  }

  return targets;
}

function classifyJxaError(message: string): { status: PermissionStatus; detail: string } {
  if (/-1743\b|not authorized|not permitted|permission denied/i.test(message)) {
    return {
      status: "denied",
      detail: `${message} (enable in System Settings > Privacy & Security > Automation)`,
    };
  }
  if (/timed out/i.test(message)) {
    return {
      status: "error",
      detail: `${message} (prompt may be waiting for approval; re-run and click Allow)`,
    };
  }
  return { status: "error", detail: message };
}

function probeChatDb(chatDbPath: string): PermissionProbeResult {
  const base = {
    id: "imessage_read",
    label: "Messages chat.db (Full Disk Access)",
    kind: "full_disk_access" as const,
  };
  if (!existsSync(chatDbPath)) {
    return {
      ...base,
      status: "missing",
      detail: `${chatDbPath} not found`,
    };
  }
  let db: Database | null = null;
  try {
    db = new Database(chatDbPath, { readonly: true });
    db.prepare("SELECT 1 FROM message LIMIT 1").get();
    return { ...base, status: "granted", detail: "chat.db readable" };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/EPERM|not permitted|unable to open|authorization denied|access/i.test(msg)) {
      return {
        ...base,
        status: "denied",
        detail:
          "Full Disk Access required (System Settings > Privacy & Security > Full Disk Access)",
      };
    }
    return { ...base, status: "error", detail: msg };
  } finally {
    db?.close();
  }
}

async function probeVaultDir(vaultDir: string): Promise<PermissionProbeResult> {
  const base = {
    id: "notes_vault",
    label: "Notes Vault (Files & Folders)",
    kind: "files_and_folders" as const,
  };
  if (!existsSync(vaultDir)) {
    return { ...base, status: "missing", detail: `${vaultDir} not found` };
  }
  try {
    const entries = await readdir(vaultDir);
    return {
      ...base,
      status: "granted",
      detail: `readable (${entries.length} top-level entries)`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/EPERM|EACCES|not permitted|permission denied/i.test(msg)) {
      return {
        ...base,
        status: "denied",
        detail:
          "Files & Folders access denied (System Settings > Privacy & Security > Files & Folders)",
      };
    }
    return { ...base, status: "error", detail: msg };
  }
}

export async function runMacosPermissionProbes(
  targets: readonly PermissionTarget[],
  options: {
    runner?: CommandRunner;
    timeoutMs?: number;
    onStart?: (target: PermissionTarget) => void;
  } = {},
): Promise<PermissionProbeResult[]> {
  const runner = options.runner ?? bunCommandRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const results: PermissionProbeResult[] = [];

  for (const target of targets) {
    options.onStart?.(target);
    if (target.kind === "automation" && target.script) {
      try {
        const res = await runJxa<{ count?: number }>(runner, target.script, {}, timeoutMs);
        const count = typeof res?.count === "number" ? res.count : null;
        results.push({
          id: target.id,
          label: target.label,
          kind: target.kind,
          status: "granted",
          detail: count !== null ? `authorized (${count} item(s))` : "authorized",
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const classified = classifyJxaError(msg);
        results.push({
          id: target.id,
          label: target.label,
          kind: target.kind,
          status: classified.status,
          detail: classified.detail,
        });
      }
      continue;
    }

    if (target.kind === "full_disk_access" && target.path) {
      results.push(probeChatDb(target.path));
      continue;
    }

    if (target.kind === "files_and_folders" && target.path) {
      results.push(await probeVaultDir(target.path));
    }
  }

  return results;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

export function renderPermissionsLaunchAgentPlist(options: {
  repoRoot: string;
  miseBin: string;
  pathEnv: string;
  outputPath: string;
  stderrPath: string;
  includeAll?: boolean;
  label?: string;
  appExecutable?: string;
  bundleId?: string;
}): string {
  const label = options.label ?? PERMISSIONS_SERVICE_LABEL;
  const bundleId = options.bundleId ?? SERVICE_LABEL;
  const args = [
    ...(options.appExecutable ? [options.appExecutable] : []),
    options.miseBin,
    "exec",
    "bun",
    "--",
    "bun",
    "src/macos/permissions.ts",
    "--direct",
    "--json",
    "--output",
    options.outputPath,
    ...(options.includeAll ? ["--all"] : []),
  ];
  const argLines = args.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n");
  const associatedBundleBlock = options.appExecutable
    ? `  <key>AssociatedBundleIdentifiers</key>\n  <string>${escapeXml(bundleId)}</string>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
${associatedBundleBlock}  <key>ProgramArguments</key>
  <array>
${argLines}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(options.repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(options.pathEnv)}</string>
    <key>HOME</key>
    <string>${escapeXml(homedir())}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardErrorPath</key>
  <string>${escapeXml(options.stderrPath)}</string>
</dict>
</plist>
`;
}

function installedServicePlistPath(home = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

function findMiseBin(): string {
  const found = Bun.which("mise");
  if (found) return found;
  const fallback = join(homedir(), ".local", "bin", "mise");
  if (existsSync(fallback)) return fallback;
  throw new Error("mise binary not found on PATH");
}

function detectServiceLaunchTarget(plistFile: string): {
  appExecutable?: string;
  miseBin: string;
} {
  if (existsSync(plistFile)) {
    const xml = readFileSync(plistFile, "utf8");
    const arrayMatch = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/m.exec(xml);
    if (arrayMatch?.[1]) {
      const strings = [...arrayMatch[1].matchAll(/<string>([^<]+)<\/string>/g)].map((m) =>
        unescapeXml(m[1] ?? ""),
      );
      const first = strings[0];
      const second = strings[1];
      if (first?.includes(".app/Contents/MacOS/") && existsSync(first)) {
        const miseBin = second && existsSync(second) ? second : findMiseBin();
        return { appExecutable: first, miseBin };
      }
      if (first && existsSync(first)) {
        return { miseBin: first };
      }
    }
  }
  return { miseBin: findMiseBin() };
}

function runLaunchctl(args: string[]): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["/bin/launchctl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

async function runViaLaunchd(options: {
  repoRoot: string;
  includeAll: boolean;
}): Promise<PermissionPassResult> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("launchd permission warm-up requires POSIX uid");
  }
  const servicePlist = installedServicePlistPath();
  const { appExecutable, miseBin } = detectServiceLaunchTarget(servicePlist);
  const domain = `gui/${uid}`;
  const jobTarget = `${domain}/${PERMISSIONS_SERVICE_LABEL}`;

  const tempDir = mkdtempSync(join(tmpdir(), "agent-macos-perms-"));
  chmodSync(tempDir, 0o700);
  const plistFile = join(tempDir, `${PERMISSIONS_SERVICE_LABEL}.plist`);
  const outputPath = join(tempDir, "result.json");
  const stderrPath = join(tempDir, "stderr.log");

  const pathParts = [
    ...new Set([
      dirname(miseBin),
      join(homedir(), ".local", "share", "mise", "shims"),
      join(homedir(), ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]),
  ];

  const xml = renderPermissionsLaunchAgentPlist({
    repoRoot: options.repoRoot,
    miseBin,
    pathEnv: pathParts.join(":"),
    outputPath,
    stderrPath,
    includeAll: options.includeAll,
    appExecutable,
    bundleId: SERVICE_LABEL,
  });
  writeFileSync(plistFile, xml, { mode: 0o600 });
  writeFileSync(stderrPath, "", { mode: 0o600 });

  runLaunchctl(["bootout", jobTarget]);
  try {
    const boot = runLaunchctl(["bootstrap", domain, plistFile]);
    if (boot.code !== 0) {
      throw new Error(`launchctl bootstrap failed: ${boot.stderr.trim() || `exit ${boot.code}`}`);
    }

    const deadline = Date.now() + LAUNCHD_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (existsSync(outputPath)) {
        const parsed = JSON.parse(readFileSync(outputPath, "utf8")) as {
          passes?: PermissionPassResult[];
        };
        const directPass = parsed.passes?.[0];
        if (!directPass) {
          throw new Error("launchd permission probe produced empty result");
        }
        return {
          context: "launchd",
          processLabel: appExecutable
            ? `launchd (${basename(appExecutable)}.app)`
            : `launchd (${miseBin})`,
          results: directPass.results,
        };
      }
      const status = runLaunchctl(["print", jobTarget]);
      const running = status.code === 0 && /state = running/.test(status.stdout);
      const exited = status.code === 0 && /last exit code = \d+/.test(status.stdout);
      if (!running && exited && !existsSync(outputPath)) {
        const errText = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8").trim() : "";
        throw new Error(
          `launchd permission probe exited without output${errText ? `: ${errText.slice(0, 300)}` : ""}`,
        );
      }
      await Bun.sleep(300);
    }

    throw new Error(
      `launchd permission probe timed out after ${Math.round(LAUNCHD_WAIT_TIMEOUT_MS / 1000)}s`,
    );
  } finally {
    runLaunchctl(["bootout", jobTarget]);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function openPrivacySettings(passes: readonly PermissionPassResult[]): void {
  const deniedKinds = new Set(
    passes
      .flatMap((p) => p.results)
      .filter((r) => r.status === "denied")
      .map((r) => r.kind),
  );
  if (deniedKinds.has("automation")) {
    Bun.spawnSync([
      "/usr/bin/open",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
    ]);
  }
  if (deniedKinds.has("full_disk_access")) {
    Bun.spawnSync([
      "/usr/bin/open",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    ]);
  }
  if (deniedKinds.has("files_and_folders")) {
    Bun.spawnSync([
      "/usr/bin/open",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
    ]);
  }
}

function parseArgs(argv: readonly string[]) {
  let directOnly = false;
  let launchdOnly = false;
  let includeAll = false;
  let json = false;
  let openSettings = false;
  let outputPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--direct") directOnly = true;
    else if (arg === "--launchd") launchdOnly = true;
    else if (arg === "--all") includeAll = true;
    else if (arg === "--json") json = true;
    else if (arg === "--open-settings") openSettings = true;
    else if (arg === "--output") {
      outputPath = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        [
          "Usage: task macos:permissions [-- [options]]",
          "",
          "Trigger and verify macOS TCC permissions for enabled integrations.",
          "",
          "Options:",
          "  --direct          Probe only in the current terminal process",
          "  --launchd         Probe only via a one-shot launchd job (matches com.local.agent)",
          "  --all             Probe all macOS integrations even if disabled in config",
          "  --open-settings   Open System Settings Privacy & Security pane if any check is denied",
          "  --json            Emit JSON output",
          "",
        ].join("\n"),
      );
      process.exit(0);
    }
  }

  return { directOnly, launchdOnly, includeAll, json, openSettings, outputPath };
}

function formatPass(pass: PermissionPassResult): string {
  const lines = [`=== ${pass.processLabel} ===`];
  const pad = Math.max(...pass.results.map((r) => r.label.length), 12);
  for (const r of pass.results) {
    const badge = r.status.toUpperCase().padEnd(7);
    lines.push(`  ${badge}  ${r.label.padEnd(pad)}  ${r.detail}`);
  }
  return lines.join("\n");
}

async function main() {
  if (process.platform !== "darwin") {
    process.stderr.write("macOS permission warm-up is macOS-only.\n");
    process.exit(1);
  }

  const opts = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(process.cwd());
  const config = loadConfig(repoRoot);
  const macosConfig = getExtensionConfig(config.extensions, macosExtension);
  const notesConfig = getExtensionConfig(config.extensions, notesExtension);
  const targets = buildMacosPermissionTargets(macosConfig, {
    rootDir: repoRoot,
    includeAll: opts.includeAll,
    notesVaultDir: notesConfig.vault_dir,
  });

  if (targets.length === 0) {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, passes: [] }, null, 2)}\n`);
    } else {
      process.stdout.write("No macOS integrations enabled in agent.yaml / agent.local.yaml.\n");
    }
    return;
  }

  const serviceInstalled = existsSync(installedServicePlistPath());
  const runLaunchd = opts.launchdOnly || (!opts.directOnly && serviceInstalled);
  const runDirect = opts.directOnly || !opts.launchdOnly;

  const passes: PermissionPassResult[] = [];

  if (runLaunchd) {
    if (!opts.json) {
      process.stdout.write(
        "Requesting permissions for launchd service (approve any macOS dialogs that appear)...\n",
      );
    }
    const launchdPass = await runViaLaunchd({ repoRoot, includeAll: opts.includeAll });
    passes.push(launchdPass);
  }

  if (runDirect) {
    if (!opts.json) {
      process.stdout.write(
        "Requesting permissions for current terminal (approve any macOS dialogs that appear)...\n",
      );
    }
    const directResults = await runMacosPermissionProbes(targets, {
      onStart: opts.json
        ? undefined
        : (t) => {
            process.stdout.write(`  probing ${t.label}...\n`);
          },
    });
    passes.push({
      context: "direct",
      processLabel: `terminal (${process.env.TERM_PROGRAM || "current shell"})`,
      results: directResults,
    });
  }

  const allResults = passes.flatMap((p) => p.results);
  const failed = allResults.filter((r) => r.status === "denied" || r.status === "error");
  const payload = { ok: failed.length === 0, passes };

  if (opts.outputPath) {
    const tmpOut = `${opts.outputPath}.tmp`;
    writeFileSync(tmpOut, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpOut, opts.outputPath);
  }

  if (opts.json) {
    if (!opts.outputPath) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    }
  } else {
    process.stdout.write("\n");
    for (const pass of passes) {
      process.stdout.write(`${formatPass(pass)}\n\n`);
    }
    if (!serviceInstalled && !opts.launchdOnly && !opts.directOnly) {
      process.stdout.write(
        "Note: launchd service is not installed. After `task service:install`, re-run `task macos:permissions`.\n",
      );
    }
    if (failed.length > 0) {
      process.stdout.write(
        `${failed.length} permission check(s) need attention. Re-run with \`-- --open-settings\` to open System Settings.\n`,
      );
    }
  }

  if (opts.openSettings && failed.some((r) => r.status === "denied")) {
    openPrivacySettings(passes);
  }

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
