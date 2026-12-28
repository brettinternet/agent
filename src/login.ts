import { createInterface } from "node:readline";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  inspectStoredOAuthProviders,
  isStoredOAuthProvider,
  STORED_OAUTH_PROVIDERS,
  type StoredOAuthProvider,
} from "./credentials.ts";
import { buildAgentModels } from "./models.ts";
import { openStore } from "./storage/store.ts";

export interface LoginCliOptions {
  readonly action: "login" | "status" | "logout" | "help";
  readonly provider: StoredOAuthProvider;
  readonly stateDir: string;
}

export function parseLoginCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): LoginCliOptions {
  let action: LoginCliOptions["action"] = "login";
  let provider: StoredOAuthProvider = "openai";
  let stateDir = env.AGENT_STATE_DIR?.trim() || ".state";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      action = "help";
    } else if (arg === "--status" || arg === "status") {
      action = "status";
    } else if (arg === "--logout" || arg === "logout") {
      action = "logout";
      const next = argv[i + 1];
      if (next && !next.startsWith("-") && isStoredOAuthProvider(next)) {
        provider = next;
        i += 1;
      }
    } else if (arg === "--provider" && argv[i + 1] !== undefined) {
      const value = (argv[++i] ?? "").trim();
      if (!isStoredOAuthProvider(value)) {
        throw new Error(
          `Unsupported OAuth provider "${value}". Supported: ${STORED_OAUTH_PROVIDERS.join(", ")}`,
        );
      }
      provider = value;
    } else if (arg?.startsWith("--provider=")) {
      const value = arg.slice("--provider=".length).trim();
      if (!isStoredOAuthProvider(value)) {
        throw new Error(
          `Unsupported OAuth provider "${value}". Supported: ${STORED_OAUTH_PROVIDERS.join(", ")}`,
        );
      }
      provider = value;
    } else if (arg === "--state-dir" && argv[i + 1] !== undefined) {
      stateDir = (argv[++i] ?? "").trim() || stateDir;
    } else if (arg?.startsWith("--state-dir=")) {
      stateDir = arg.slice("--state-dir=".length).trim() || stateDir;
    } else if (arg && !arg.startsWith("-") && isStoredOAuthProvider(arg)) {
      provider = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { action, provider, stateDir };
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: agent login [openai|openai-codex] [options]",
      "       task login -- [openai|openai-codex] [options]",
      "",
      "Sign in with an OpenAI ChatGPT subscription (stored privately in .state/auth.json).",
      "",
      "Providers:",
      "  openai        Sign in with ChatGPT subscription (default; browser callback or paste redirect URL)",
      "  openai-codex  Legacy Codex OAuth device-code flow",
      "",
      "Options:",
      "  --provider <id>    Provider to authenticate or log out (default: openai)",
      "  --status           Show which OAuth providers are saved in .state/auth.json",
      "  --logout [id]      Remove stored OAuth credentials for provider (default: openai)",
      "  --state-dir <dir>  State directory override (default: AGENT_STATE_DIR or .state)",
      "  -h, --help         Show this help message",
      "",
      "Docker / headless note:",
      "  Stop the running container before logging in so it releases .state/owner.sqlite,",
      "  run `docker compose run --rm -it <service> agent login`, sign in on your browser,",
      "  then paste the final http://127.0.0.1:1455/auth/callback?... URL when prompted.",
      "",
    ].join("\n"),
  );
}

function promptLine(message: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Prompt cancelled"));
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      rl.close();
      fn();
    };
    const onAbort = () => {
      finish(() => reject(new Error("Prompt cancelled")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    rl.question(message, (answer) => {
      finish(() => resolve(answer));
    });
  });
}

async function runLogin(cli: LoginCliOptions): Promise<void> {
  if (cli.action === "help") {
    printUsage();
    return;
  }

  if (cli.action === "status") {
    const inspection = inspectStoredOAuthProviders(cli.stateDir);
    if (inspection.error) {
      process.stderr.write(`Credential store error: ${inspection.error}\n`);
      process.exitCode = 1;
      return;
    }
    if (inspection.providers.size === 0) {
      process.stdout.write("No OAuth subscription credentials saved in state store.\n");
      return;
    }
    process.stdout.write(
      `Saved OAuth subscription providers: ${[...inspection.providers].join(", ")}\n`,
    );
    return;
  }

  if (cli.action === "logout") {
    const store = await openStore(cli.stateDir);
    try {
      await store.credentials.delete(cli.provider);
      process.stdout.write(`Removed stored OAuth credentials for provider: ${cli.provider}\n`);
    } finally {
      await store.storage.close(context);
      await store.release();
    }
    return;
  }

  // OAuth codes / redirect URLs belong only in an interactive Terminal, never an agent log.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Interactive Terminal required");
  }

  const store = await openStore(cli.stateDir);
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);

  try {
    const deviceId = await store.ensureDeviceId();
    const models = buildAgentModels(store.credentials, cli.provider, process.env);
    const timeoutSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(15 * 60_000)]);

    await models.login(
      cli.provider,
      "oauth",
      {
        signal: timeoutSignal,
        prompt: async (prompt) => {
          if (
            prompt.type === "select" &&
            prompt.options.some((option) => option.id === "device_code")
          ) {
            return "device_code";
          }
          if (prompt.type === "manual_code") {
            const promptSignal = prompt.signal
              ? AbortSignal.any([timeoutSignal, prompt.signal])
              : timeoutSignal;
            return await promptLine(
              "\nPaste the final http://127.0.0.1:1455/auth/callback?... URL here (or complete locally in browser): ",
              promptSignal,
            );
          }
          throw new Error("Unexpected login prompt");
        },
        notify: (event) => {
          if (event.type === "auth_url") {
            const url = new URL(event.url);
            if (url.origin !== "https://auth.openai.com") {
              throw new Error("Unexpected login origin");
            }
            process.stdout.write(
              `\nOpen this URL in your browser to sign in with ChatGPT:\n${url.href}\n\n` +
                "If your browser is on another device (Docker/SSH), approve sign-in and copy the full\n" +
                "http://127.0.0.1:1455/auth/callback?... URL from the address bar, then paste it below.\n",
            );
          } else if (event.type === "device_code") {
            const url = new URL(event.verificationUri);
            if (url.origin !== "https://auth.openai.com") {
              throw new Error("Unexpected login origin");
            }
            process.stdout.write(
              `Open ${url.href} in your browser.\nEnter this one-time code: ${event.userCode}\nWaiting for approval; do not share this code.\n`,
            );
          } else if (event.type === "progress" || event.type === "info") {
            process.stdout.write(`${event.message}\n`);
          }
        },
      },
      { getDeviceId: () => deviceId },
    );

    process.stdout.write(
      `\nOAuth subscription login saved privately in state store (provider: ${cli.provider}).\n`,
    );
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await store.storage.close(context);
    await store.release();
  }
}

if (import.meta.main) {
  let cli: LoginCliOptions;
  try {
    cli = parseLoginCliArgs(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    printUsage();
    process.exit(2);
  }

  runLogin(cli).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("State store already owned")) {
      process.stderr.write(
        "State store is locked by a running agent daemon. Stop the daemon first (e.g. `docker compose stop <service>`), run `agent login`, then start it again.\n",
      );
    } else if (message.includes("Interactive Terminal required")) {
      process.stderr.write(
        "Interactive Terminal required (run with `-it` in Docker, e.g. `docker compose run --rm -it <service> agent login`).\n",
      );
    } else {
      process.stderr.write(
        "Login failed or cancelled. Check subscription access, callback URL, and state ownership; no credentials were displayed.\n",
      );
    }
    process.exitCode = 1;
  });
}
