import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openStore } from "./store.ts";
import { guestModels } from "./models.ts";

async function login() {
  // Device codes belong in the operator's guest Terminal, never an agent log.
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("Interactive guest Terminal required");
  const store = await openStore(
    process.env.COMPUTER_STATE_DIR ?? ".local/durable",
  );
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const models = guestModels(store.credentials, "openai-codex");
    await models.login("openai-codex", "oauth", {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15 * 60_000)]),
      prompt: async (prompt) => {
        // Upstream device-code flow needs no callback listener or pasted tokens.
        if (
          prompt.type === "select" &&
          prompt.options.some((option) => option.id === "device_code")
        )
          return "device_code";
        throw new Error("Unexpected login prompt");
      },
      notify: (event) => {
        if (event.type === "device_code") {
          const url = new URL(event.verificationUri);
          if (url.origin !== "https://auth.openai.com")
            throw new Error("Unexpected login origin");
          process.stdout.write(
            `Open ${url.href} in your browser.\nEnter this one-time code: ${event.userCode}\nWaiting for approval; do not share this code.\n`,
          );
        }
      },
    });
    process.stdout.write(
      "Guest subscription login saved privately. Model: openai-codex/gpt-6-astra; thinking: medium when Codex is selected.\n",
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
    "Guest login failed or cancelled. Check subscription/device-code access and store ownership; no credentials were displayed.\n",
  );
  process.exitCode = 1;
});
