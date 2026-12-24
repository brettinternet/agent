import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface MockCoreTerminal {
  address: string;
  name?: string | null;
  argv: string[];
  cwd: string;
  foreground?: { pid?: number; name?: string; argv?: string[]; cwd?: string } | null;
  labels?: Record<string, string>;
  parent?: string | null;
  state: "live" | "finished";
  status?: {
    state: string;
    app?: string;
    kind?: string;
    msg?: string;
    title?: string;
  } | null;
  status_ms?: number;
  turn?: number;
  reported?: boolean;
  template?: string | null;
  title?: string;
}

export async function startMockHerdrCoreServer(options: {
  terminals: MockCoreTerminal[];
  readTextByAddress?: Record<string, string>;
  onCall?: (method: string, params: Record<string, unknown>) => unknown;
}) {
  const dir = await mkdtemp(join(tmpdir(), "agent-hc-mock-"));
  const socketPath = join(dir, "default.sock");
  const subscriberSockets = new Set<net.Socket>();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as {
          id?: string;
          method: string;
          params?: Record<string, unknown>;
        };
        const params = req.params ?? {};
        calls.push({ method: req.method, params });

        const reply = (result: unknown) => {
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        };
        const fail = (kind: string, message: string) => {
          conn.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message, data: { kind } } })}\n`,
          );
        };

        if (options.onCall) {
          try {
            const custom = options.onCall(req.method, params);
            if (custom !== undefined) {
              reply(custom);
              continue;
            }
          } catch (err) {
            fail("internal", err instanceof Error ? err.message : String(err));
            continue;
          }
        }

        switch (req.method) {
          case "server.status":
            reply({ version: "0.1.23", live: options.terminals.length, finished: 0 });
            break;
          case "terminal.list":
            reply({ terminals: options.terminals, hidden_finished: 0, machines: [] });
            break;
          case "terminal.get": {
            const found = options.terminals.find((t) => t.address === params.terminal);
            if (!found) fail("not_found", "not found");
            else reply(found);
            break;
          }
          case "terminal.read": {
            const addr = String(params.terminal ?? "");
            const text = options.readTextByAddress?.[addr] ?? "terminal output";
            reply({ text, complete: true, how: "history" });
            break;
          }
          case "terminal.run": {
            const on = typeof params.on === "string" && params.on ? `${params.on}/` : "";
            const addr = `${on}t${options.terminals.length + 1}`;
            const created: MockCoreTerminal = {
              address: addr,
              name: typeof params.name === "string" ? params.name : null,
              argv: Array.isArray(params.argv) ? (params.argv as string[]) : ["zsh"],
              cwd: typeof params.cwd === "string" ? params.cwd : "/",
              labels: (params.labels as Record<string, string>) ?? {},
              state: "live",
              status: {
                state: "idle",
                app: Array.isArray(params.argv) ? String(params.argv[0]) : undefined,
              },
              status_ms: Date.now(),
              turn: 0,
              reported: true,
            };
            options.terminals.push(created);
            reply(created);
            break;
          }
          case "terminal.wait":
            reply({
              terminal: String(params.terminal ?? ""),
              ended: true,
              reason: "status",
              turn: 0,
              children: [],
            });
            break;
          case "terminal.send": {
            // Like herdr-core: refuse a blocked program unless forced; an accepted send
            // to a live agent turns it `working`.
            const found = options.terminals.find((t) => t.address === params.terminal);
            const prior = found?.status?.state ?? null;
            if (found && prior === "blocked" && params.force !== true) {
              fail("blocked", "program is blocked");
              break;
            }
            if (found && prior !== "blocked" && found.status) {
              found.status = { ...found.status, state: "working" };
              found.status_ms = Date.now();
            }
            reply({ turn: found?.turn ?? 0, status: prior, started: found ? true : null });
            break;
          }
          case "terminal.keys":
            reply({ ok: true });
            break;
          case "terminal.kill": {
            const idx = options.terminals.findIndex((t) => t.address === params.terminal);
            if (idx === -1) fail("not_found", "not found");
            else {
              const [removed] = options.terminals.splice(idx, 1);
              reply({ ...removed, state: "finished" });
            }
            break;
          }
          case "terminal.rm":
            reply({ ok: true });
            break;
          case "events.subscribe":
            subscriberSockets.add(conn);
            conn.on("close", () => subscriberSockets.delete(conn));
            reply({ seq: 1, terminals: options.terminals });
            break;
          default:
            fail("method_not_found", `unknown ${req.method}`);
        }
      }
    });
  });

  await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));

  return {
    socketPath,
    calls,
    emitEvent(params: {
      seq: number;
      type: string;
      terminal?: string;
      data?: Record<string, unknown>;
    }) {
      const frame = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`;
      for (const sock of subscriberSockets) {
        sock.write(frame);
      }
    },
    async close() {
      for (const sock of subscriberSockets) sock.destroy();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
