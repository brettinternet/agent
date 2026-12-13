import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_MACOS_APP_NAME = "Personal Agent";

const APP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/;

export const LAUNCHER_C_SOURCE = `#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static volatile sig_atomic_t g_child_pid = 0;

static void forward_signal(int sig) {
  pid_t pid = (pid_t)g_child_pid;
  if (pid > 0) {
    kill(pid, sig);
  }
}

int main(int argc, char *argv[]) {
  if (argc < 2) {
    fprintf(stderr, "Usage: %s <executable> [args...]\\n", argv[0]);
    return 64;
  }

  sigset_t block_set, prev_set, empty_set;
  sigemptyset(&block_set);
  sigaddset(&block_set, SIGTERM);
  sigaddset(&block_set, SIGINT);
  sigaddset(&block_set, SIGHUP);
  sigemptyset(&empty_set);

  struct sigaction sa;
  sa.sa_handler = forward_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);

  sigprocmask(SIG_BLOCK, &block_set, &prev_set);

  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK);
  posix_spawnattr_setsigmask(&attr, &empty_set);

  pid_t child_pid = 0;
  int err = posix_spawn(&child_pid, argv[1], NULL, &attr, &argv[1], environ);
  posix_spawnattr_destroy(&attr);

  if (err != 0) {
    sigprocmask(SIG_SETMASK, &prev_set, NULL);
    errno = err;
    perror("posix_spawn");
    return 127;
  }

  g_child_pid = (sig_atomic_t)child_pid;
  sigprocmask(SIG_SETMASK, &prev_set, NULL);

  int status = 0;
  for (;;) {
    pid_t waited = waitpid(child_pid, &status, 0);
    if (waited == -1) {
      if (errno == EINTR) {
        continue;
      }
      perror("waitpid");
      return 1;
    }
    break;
  }

  if (WIFEXITED(status)) {
    return WEXITSTATUS(status);
  }
  if (WIFSIGNALED(status)) {
    return 128 + WTERMSIG(status);
  }
  return 1;
}
`;

export interface AppBundlePaths {
  appName: string;
  appPath: string;
  contentsDir: string;
  macosDir: string;
  resourcesDir: string;
  infoPlistPath: string;
  executablePath: string;
  stampPath: string;
}

export interface EnsureAppBundleResult extends AppBundlePaths {
  rebuilt: boolean;
}

export interface CommandSpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type SyncCommandRunner = (argv: readonly string[]) => CommandSpawnResult;

function defaultRunSync(argv: readonly string[]): CommandSpawnResult {
  const proc = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" });
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function validateAppName(appName: string): string {
  const trimmed = appName.trim();
  if (!APP_NAME_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid macOS app name: "${appName}"`);
  }
  return trimmed;
}

export function appBundlePaths(options: {
  appName: string;
  applicationsDir?: string;
}): AppBundlePaths {
  const appName = validateAppName(options.appName);
  const applicationsDir = options.applicationsDir ?? join(homedir(), "Applications");
  const appPath = join(applicationsDir, `${appName}.app`);
  const contentsDir = join(appPath, "Contents");
  const macosDir = join(contentsDir, "MacOS");
  const resourcesDir = join(contentsDir, "Resources");
  return {
    appName,
    appPath,
    contentsDir,
    macosDir,
    resourcesDir,
    infoPlistPath: join(contentsDir, "Info.plist"),
    executablePath: join(macosDir, appName),
    stampPath: join(resourcesDir, "launcher.sha256"),
  };
}

export function renderAppInfoPlist(options: { appName: string; bundleId: string }): string {
  const appName = validateAppName(options.appName);
  const escapedName = escapeXml(appName);
  const escapedBundleId = escapeXml(options.bundleId);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${escapedName}</string>
  <key>CFBundleExecutable</key>
  <string>${escapedName}</string>
  <key>CFBundleIdentifier</key>
  <string>${escapedBundleId}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${escapedName}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSBackgroundOnly</key>
  <true/>
  <key>NSAppleEventsUsageDescription</key>
  <string>${escapedName} automates Apple apps (Calendar, Reminders, Contacts, Notes, Mail, Messages) on your behalf.</string>
  <key>NSCalendarsUsageDescription</key>
  <string>${escapedName} reads and manages your Calendar events on your behalf.</string>
  <key>NSRemindersUsageDescription</key>
  <string>${escapedName} reads and manages your Reminders on your behalf.</string>
  <key>NSContactsUsageDescription</key>
  <string>${escapedName} searches your Contacts on your behalf.</string>
</dict>
</plist>
`;
}

export function computeBundleStamp(options: { infoPlist: string; bundleId: string }): string {
  return createHash("sha256")
    .update(LAUNCHER_C_SOURCE)
    .update("\0")
    .update(options.infoPlist)
    .update("\0")
    .update(options.bundleId)
    .digest("hex");
}

/**
 * Ensures a signed native macOS `.app` bundle exists so TCC and Login Items
 * attribute permissions to the agent rather than `mise`. Skips recompiling and
 * re-signing when the existing bundle already matches the expected source stamp
 * and passes `codesign --verify`, preserving ad-hoc TCC grants across reinstalls.
 */
export function ensureMacosAppBundle(options: {
  appName: string;
  bundleId: string;
  applicationsDir?: string;
  clangBin?: string;
  codesignBin?: string;
  runSync?: SyncCommandRunner;
}): EnsureAppBundleResult {
  const paths = appBundlePaths({
    appName: options.appName,
    applicationsDir: options.applicationsDir,
  });
  const infoPlist = renderAppInfoPlist({
    appName: paths.appName,
    bundleId: options.bundleId,
  });
  const expectedStamp = computeBundleStamp({
    infoPlist,
    bundleId: options.bundleId,
  });
  const runSync = options.runSync ?? defaultRunSync;
  const clangBin = options.clangBin ?? "/usr/bin/clang";
  const codesignBin = options.codesignBin ?? "/usr/bin/codesign";

  if (
    existsSync(paths.executablePath) &&
    existsSync(paths.infoPlistPath) &&
    existsSync(paths.stampPath) &&
    readFileSync(paths.stampPath, "utf8").trim() === expectedStamp
  ) {
    const verify = runSync([codesignBin, "--verify", paths.appPath]);
    if (verify.code === 0) {
      return { ...paths, rebuilt: false };
    }
  }

  mkdirSync(paths.macosDir, { recursive: true, mode: 0o755 });
  mkdirSync(paths.resourcesDir, { recursive: true, mode: 0o755 });
  writeFileSync(paths.infoPlistPath, infoPlist, { mode: 0o644 });

  const buildDir = mkdtempSync(join(tmpdir(), "agent-app-build-"));
  const srcPath = join(buildDir, "launcher.c");
  try {
    writeFileSync(srcPath, LAUNCHER_C_SOURCE, { mode: 0o600 });
    const compile = runSync([
      clangBin,
      "-O2",
      "-Wall",
      "-Wextra",
      "-o",
      paths.executablePath,
      srcPath,
    ]);
    if (compile.code !== 0) {
      throw new Error(
        `Failed to compile macOS launcher binary (${clangBin}): ${compile.stderr.trim() || `exit ${compile.code}`}`,
      );
    }
    chmodSync(paths.executablePath, 0o755);
    writeFileSync(paths.stampPath, `${expectedStamp}\n`, { mode: 0o644 });

    const sign = runSync([
      codesignBin,
      "--force",
      "--sign",
      "-",
      "--identifier",
      options.bundleId,
      paths.appPath,
    ]);
    if (sign.code !== 0) {
      throw new Error(
        `Failed to sign macOS app bundle (${codesignBin}): ${sign.stderr.trim() || `exit ${sign.code}`}`,
      );
    }
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }

  return { ...paths, rebuilt: true };
}
