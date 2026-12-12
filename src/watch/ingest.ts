import { timingSafeEqual } from "node:crypto";
import { WatchSnapshotSchema, type WatchStore } from "./store.ts";

const MAX_BODY_BYTES = 1_048_576; // 1 MiB

function constantTimeTokenMatch(header: string | null, expectedToken: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

export interface WatchIngestServerOptions {
  bind: string;
  port: number;
  token: string;
  store: WatchStore;
}

export interface WatchIngestServer {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
}

/**
 * Authenticated HTTP ingest endpoint for consolidating snapshots from local and LAN watch clones.
 * Defaults to 127.0.0.1; bind to a Tailscale interface or forward over SSH for remote hosts.
 */
export function startWatchIngestServer(options: WatchIngestServerOptions): WatchIngestServer {
  if (!options.token || options.token.length < 16) {
    throw new Error("WATCH_INGEST_TOKEN must be at least 16 characters");
  }

  const server = Bun.serve({
    hostname: options.bind,
    port: options.port,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };

      if (request.method === "GET" && url.pathname === "/healthz") {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      }

      if (!constantTimeTokenMatch(request.headers.get("authorization"), options.token)) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { ...headers, "WWW-Authenticate": "Bearer" },
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/watch/snapshot") {
        const contentLength = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
          return new Response(JSON.stringify({ error: "payload_too_large" }), {
            status: 413,
            headers,
          });
        }
        const raw = await request.text();
        if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
          return new Response(JSON.stringify({ error: "payload_too_large" }), {
            status: 413,
            headers,
          });
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw);
        } catch {
          return new Response(JSON.stringify({ error: "invalid_json" }), { status: 400, headers });
        }
        const parsed = WatchSnapshotSchema.safeParse(parsedJson);
        if (!parsed.success) {
          return new Response(
            JSON.stringify({ error: "invalid_snapshot", issues: parsed.error.issues.length }),
            { status: 400, headers },
          );
        }
        const stored = options.store.ingest(parsed.data);
        return new Response(
          JSON.stringify({
            ok: true,
            host: parsed.data.host,
            items_stored: stored.itemsStored,
            followups_stored: stored.followupsStored,
          }),
          { status: 200, headers },
        );
      }

      if (request.method === "GET" && url.pathname === "/v1/watch/hosts") {
        return new Response(JSON.stringify({ hosts: options.store.listHosts() }), {
          status: 200,
          headers,
        });
      }

      return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers });
    },
  });

  const port = server.port ?? options.port;
  return {
    url: `http://${options.bind}:${port}`,
    port,
    async stop() {
      await server.stop(false);
    },
  };
}
