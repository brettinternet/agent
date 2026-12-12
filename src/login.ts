import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { buildAgentModels } from "./models.ts";
import { openStore } from "./storage/store.ts";

async function login() {
  // Device codes belong only in an interactive Terminal, never an agent log.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Interactive Terminal required");
  }
  const store = await openStore(process.env.AGENT_STATE_DIR || ".state");
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const models = buildAgentModels(store.credentials, "openai-codex", process.env);
    await models.login("openai-codex", "oauth", {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15 * 60_000)]),
      prompt: async (prompt) => {
        if (
          prompt.type === "select" &&
          prompt.options.some((option) => option.id === "device_code")
        ) {
          return "device_code";
        }
        throw new Error("Unexpected login prompt");
      },
      notify: (event) => {
        if (event.type === "device_code") {
          const url = new URL(event.verificationUri);
          if (url.origin !== "https://auth.openai.com") {
            throw new Error("Unexpected login origin");
          }
          process.stdout.write(
            `Open ${url.href} in your browser.\nEnter this one-time code: ${event.userCode}\nWaiting for approval; do not share this code.\n`,
          );
        }
      },
    });
    process.stdout.write(
      "OAuth subscription login saved privately in state store (provider: openai-codex).\n",
    );
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await store.storage.close(context);
    await store.release();
  }
}

login().catch(() => {
  process.stderr.write(
    "Login failed or cancelled. Check subscription/device-code access and state ownership; no credentials were displayed.\n",
  );
  process.exitCode = 1;
});
