import { lookup } from "node:dns/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIP, connect as netConnect, type Socket } from "node:net";

/**
 * Deny-private forward HTTP/HTTPS egress proxy for the Playwright MCP browser sidecar
 * (docs/harness-2027.md §10.3).
 *
 * Security invariants:
 * - Resolves DNS itself and refuses loopback, RFC 1918, link-local and cloud metadata
 *   (169.254/16, fe80::/10), CGNAT/Tailscale (100.64/10, fd7a:115c:a1e0::/48, fc00::/7),
 *   ALL IPv4-mapped IPv6 (::ffff:0:0/96 in both dotted and hex notation), IPv4-compatible
 *   IPv6 (::/96), documentation and test ranges (192.0.2/24, 198.51.100/24, 203.0.113/24,
 *   2001:db8::/32, 3fff::/20), NAT64, multicast, tailnet (*.ts.net), *.local, *.internal,
 *   *.localhost, and single-label internal hosts.
 * - Connects directly to the validated resolved IP address (preventing DNS rebinding).
 * - Validates every hop including HTTP 3xx redirect `Location` targets before returning
 *   responses to the browser.
 * - Self-contained (zero repo imports) so `Dockerfile.egress-proxy` copies only this file.
 */

export type EgressDnsResolver = (
  hostname: string,
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

export interface EgressValidationResult {
  readonly ok: true;
  readonly host: string;
  readonly address: string;
  readonly family: 4 | 6;
}

export interface EgressValidationError {
  readonly ok: false;
  readonly reason: string;
}

export type EgressValidation = EgressValidationResult | EgressValidationError;

export interface EgressProxyOptions {
  readonly bind?: string;
  readonly port?: number;
  readonly allowedPorts?: readonly number[];
  readonly timeoutMs?: number;
  readonly resolveDns?: EgressDnsResolver;
  /**
   * Test-only hook to redirect validated outbound TCP sockets to a local fixture server
   * without weakening IP/hostname/DNS validation. Never exposed via environment variables.
   */
  readonly connectOverride?: (
    resolvedIp: string,
    port: number,
  ) => { readonly host: string; readonly port: number } | null;
}

const DEFAULT_ALLOWED_PORTS = [80, 443] as const;
const DEFAULT_TIMEOUT_MS = 20_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".ts.net",
  ".home.arpa",
  ".lan",
  ".localdomain",
] as const;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Returns true if an IPv4 address is non-public (loopback, RFC 1918, link-local/metadata, CGNAT, reserved). */
export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / current network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 & 192.0.2.0/24 (TEST-NET-1 / reserved)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (deprecated 6to4 relay anycast)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2, RFC 5737)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3, RFC 5737)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

/**
 * Parses an IPv6 literal (including `::` compression and embedded dotted IPv4 tail)
 * into 8 16-bit unsigned hextets. Returns null if invalid.
 */
export function parseIpv6Hextets(raw: string): readonly number[] | null {
  const withoutZone = raw.toLowerCase().split("%")[0] ?? "";
  if (!withoutZone) return null;

  let working = withoutZone;
  // Convert embedded dotted-IPv4 tail (e.g. ::ffff:127.0.0.1) to two hex hextets.
  const lastColon = working.lastIndexOf(":");
  const tail = lastColon >= 0 ? working.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    if (isIP(tail) !== 4) return null;
    const octets = tail.split(".").map(Number);
    const hi = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const lo = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    working = `${working.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const pieces = part.split(":");
    const nums: number[] = [];
    for (const piece of pieces) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      nums.push(Number.parseInt(piece, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 1) {
    const nums = parsePart(doubleColonParts[0] ?? "");
    return nums && nums.length === 8 ? nums : null;
  }

  const left = parsePart(doubleColonParts[0] ?? "");
  const right = parsePart(doubleColonParts[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Returns true if an IPv6 address is non-public:
 * - ::/96 (unspecified ::, loopback ::1, and deprecated IPv4-compatible IPv6 ::w.x.y.z)
 * - ::ffff:0:0/96 (ALL IPv4-mapped IPv6, dotted or hex)
 * - ::ffff:0:0:0/96 (IPv4-translated)
 * - 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
 * - fc00::/7 (ULA, including Tailscale IPv6 fd7a:115c:a1e0::/48)
 * - fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
 * - 2001::/32 (Teredo), 2001:2::/48 (benchmarking), 2001:db8::/32 & 3fff::/20 (documentation)
 * - 2002::/16 (6to4), 100::/64 (discard-only)
 */
export function isBlockedIpv6(ip: string): boolean {
  const hextets = parseIpv6Hextets(ip);
  if (!hextets) return true;

  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0] = hextets;

  // ::/96 (unspecified ::, loopback ::1, and deprecated IPv4-compatible IPv6 ::w.x.y.z)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6 — refuses all, whether dotted or hex-canonicalized)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return true;
  }

  // ::ffff:0:0:0/96 (IPv4-translated)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return true;
  }

  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (h0 === 0x0064 && h1 === 0xff9b && (h2 === 0 || h2 === 1)) {
    return true;
  }

  // 100::/64 (discard-only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;

  // 2001::/32 (Teredo tunneling)
  if (h0 === 0x2001 && h1 === 0x0000) return true;

  // 2001:2::/48 (benchmarking, RFC 5180)
  if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0x0000) return true;

  // 2001:db8::/32 (documentation, RFC 3849)
  if (h0 === 0x2001 && h1 === 0x0db8) return true;

  // 2002::/16 (6to4 — can embed private IPv4)
  if (h0 === 0x2002) return true;

  // 3fff::/20 (documentation, RFC 9637)
  if (h0 === 0x3fff && (h1 & 0xf000) === 0x0000) return true;

  // fc00::/7 (ULA — includes Tailscale fd7a:115c:a1e0::/48)
  if ((h0 & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local)
  if ((h0 & 0xffc0) === 0xfe80) return true;

  // fec0::/10 (deprecated site-local)
  if ((h0 & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (multicast)
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

/** Returns true if an IPv4 or IPv6 address is blocked (or unparseable). */
export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true;
}

/**
 * Returns a denial reason if `rawHost` is a blocked hostname (localhost, .local, .ts.net,
 * .internal, single-label internal Docker/LAN name), or null if allowed to proceed to DNS.
 */
export function getBlockedHostnameReason(rawHost: string): string | null {
  const normalized = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!normalized) return "empty hostname";
  if (isIP(normalized) !== 0) return null;

  if (normalized === "localhost") {
    return `blocked hostname "${normalized}"`;
  }
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return `blocked hostname suffix "${suffix}" (${normalized})`;
    }
  }
  if (!normalized.includes(".")) {
    return `blocked single-label internal hostname "${normalized}"`;
  }
  return null;
}

/**
 * Resolves `rawHost` via `resolveDns` and validates that neither the hostname nor ANY
 * returned IP address is private, loopback, link-local/metadata, CGNAT, IPv4-mapped IPv6,
 * tailnet, or `.local`.
 */
export async function resolveAndValidateHost(
  rawHost: string,
  resolveDns: EgressDnsResolver = (host) => lookup(host, { all: true }),
): Promise<EgressValidation> {
  const normalized = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!normalized) {
    return { ok: false, reason: "empty hostname" };
  }

  const literalFamily = isIP(normalized);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedIp(normalized)) {
      return { ok: false, reason: `blocked IP address ${normalized}` };
    }
    return { ok: true, host: normalized, address: normalized, family: literalFamily };
  }

  const hostReason = getBlockedHostnameReason(normalized);
  if (hostReason) {
    return { ok: false, reason: hostReason };
  }

  let records: ReadonlyArray<{ readonly address: string; readonly family: number }>;
  try {
    records = await resolveDns(normalized);
  } catch (error) {
    return {
      ok: false,
      reason: `DNS lookup failed for ${normalized}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (records.length === 0) {
    return { ok: false, reason: `DNS lookup returned no addresses for ${normalized}` };
  }

  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      return {
        ok: false,
        reason: `host ${normalized} resolved to blocked IP ${rec.address}`,
      };
    }
  }

  const chosen = records[0];
  if (!chosen || (chosen.family !== 4 && chosen.family !== 6)) {
    return { ok: false, reason: `DNS lookup returned unsupported family for ${normalized}` };
  }

  return {
    ok: true,
    host: normalized,
    address: chosen.address,
    family: chosen.family,
  };
}

export interface ValidatedProxyUrl {
  readonly url: URL;
  readonly port: number;
  readonly resolved: EgressValidationResult;
}

/**
 * Validates a full HTTP(S) proxy URL (scheme, no embedded credentials, allowed port,
 * hostname, and DNS-resolved IPs).
 */
export async function validateProxyTargetUrl(
  rawUrl: string,
  options: {
    readonly allowedPorts?: readonly number[];
    readonly resolveDns?: EgressDnsResolver;
  } = {},
): Promise<{ readonly ok: true; readonly target: ValidatedProxyUrl } | EgressValidationError> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `invalid URL "${rawUrl}"` };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `unsupported protocol "${url.protocol}"` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "embedded URL credentials are not allowed" };
  }

  const port = url.port ? Number.parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80;
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !allowedPorts.includes(port)) {
    return { ok: false, reason: `disallowed port ${port}` };
  }

  const resolved = await resolveAndValidateHost(url.hostname, options.resolveDns);
  if (!resolved.ok) {
    return resolved;
  }

  return {
    ok: true,
    target: { url, port, resolved },
  };
}

function parseConnectAuthority(
  authority: string,
): { readonly host: string; readonly port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@")) return null;
  // Use WHATWG URL parser to canonicalize alternate IPv4 notations (octal/hex/decimal) and IPv6 brackets.
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (!parsed.hostname || !parsed.port) return null;
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: parsed.hostname, port };
  } catch {
    return null;
  }
}

function sendBlockedHttp(res: ServerResponse, reason: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = `Blocked by browser egress proxy: ${reason}\n`;
  res.writeHead(403, "Forbidden", {
    "content-type": "text/plain; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    "x-egress-proxy-blocked": "1",
    connection: "close",
  });
  res.end(body);
}

function sendBlockedConnect(socket: Socket, reason: string): void {
  if (socket.destroyed) return;
  const body = `Blocked by browser egress proxy: ${reason}\n`;
  socket.end(
    `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nX-Egress-Proxy-Blocked: 1\r\nConnection: close\r\n\r\n${body}`,
  );
}

function filterRequestHeaders(
  headers: IncomingMessage["headers"],
  hostHeader: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    out[lower] = val;
  }
  out.host = hostHeader;
  return out;
}

export interface EgressProxyHandle {
  readonly server: Server;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Starts the deny-private forward HTTP/HTTPS egress proxy server.
 */
export async function startEgressProxyServer(
  options: EgressProxyOptions = {},
): Promise<EgressProxyHandle> {
  const bind = options.bind ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const resolveDns = options.resolveDns;
  const connectOverride = options.connectOverride;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const rawReqUrl = req.url ?? "";

    if (rawReqUrl === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
      const body = JSON.stringify({ ok: true, service: "browser-egress-proxy" });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(Buffer.byteLength(body)),
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    if (!/^https?:\/\//i.test(rawReqUrl)) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Expected absolute proxy URL\n");
      return;
    }

    const validation = await validateProxyTargetUrl(rawReqUrl, {
      allowedPorts,
      resolveDns,
    });
    if (!validation.ok) {
      sendBlockedHttp(res, validation.reason);
      return;
    }

    const { url, port, resolved } = validation.target;
    if (url.protocol !== "http:") {
      sendBlockedHttp(res, "use HTTP CONNECT for HTTPS destinations");
      return;
    }

    const target = connectOverride?.(resolved.address, port) ?? {
      host: resolved.address,
      port,
    };

    const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    const upstreamReq = httpRequest(
      {
        host: target.host,
        port: target.port,
        family: target.host === resolved.address ? resolved.family : undefined,
        method: req.method ?? "GET",
        path: `${url.pathname}${url.search}`,
        headers: filterRequestHeaders(req.headers, hostHeader),
        timeout: timeoutMs,
      },
      async (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        const locationHeader = upstreamRes.headers.location;

        // Validate redirect Location target on every hop before returning to client.
        if (REDIRECT_STATUS_CODES.has(statusCode) && typeof locationHeader === "string") {
          let redirectUrl: string;
          try {
            redirectUrl = new URL(locationHeader, url).toString();
          } catch {
            upstreamRes.resume();
            sendBlockedHttp(res, `invalid redirect Location "${locationHeader}"`);
            return;
          }
          const redirectCheck = await validateProxyTargetUrl(redirectUrl, {
            allowedPorts,
            resolveDns,
          });
          if (!redirectCheck.ok) {
            upstreamRes.resume();
            sendBlockedHttp(res, `redirect target blocked (${redirectCheck.reason})`);
            return;
          }
        }

        const outHeaders: Record<string, string | string[]> = {};
        for (const [key, val] of Object.entries(upstreamRes.headers)) {
          if (val === undefined) continue;
          const lower = key.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower)) continue;
          outHeaders[lower] = val;
        }

        res.writeHead(statusCode, upstreamRes.statusMessage, outHeaders);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("upstream request timed out"));
    });

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        res.end(`Bad Gateway: ${err.message}\n`);
      } else {
        res.end();
      }
    });

    req.pipe(upstreamReq);
  });

  server.on("connect", async (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    const parsed = parseConnectAuthority(req.url ?? "");
    if (!parsed) {
      sendBlockedConnect(clientSocket, `invalid CONNECT target "${req.url ?? ""}"`);
      return;
    }

    if (!allowedPorts.includes(parsed.port)) {
      sendBlockedConnect(clientSocket, `disallowed port ${parsed.port}`);
      return;
    }

    const resolved = await resolveAndValidateHost(parsed.host, resolveDns);
    if (!resolved.ok) {
      sendBlockedConnect(clientSocket, resolved.reason);
      return;
    }

    const target = connectOverride?.(resolved.address, parsed.port) ?? {
      host: resolved.address,
      port: parsed.port,
    };

    const upstreamSocket = netConnect({
      host: target.host,
      port: target.port,
      family: target.host === resolved.address ? resolved.family : undefined,
    });

    upstreamSocket.setTimeout(timeoutMs);
    clientSocket.setTimeout(timeoutMs);

    upstreamSocket.once("connect", () => {
      if (clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    const teardown = () => {
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };

    upstreamSocket.on("timeout", teardown);
    clientSocket.on("timeout", teardown);
    upstreamSocket.on("error", () => {
      if (!clientSocket.destroyed && !clientSocket.writableEnded) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
      teardown();
    });
    clientSocket.on("error", teardown);
    upstreamSocket.on("close", () => {
      if (!clientSocket.destroyed) clientSocket.end();
    });
    clientSocket.on("close", () => {
      if (!upstreamSocket.destroyed) upstreamSocket.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, bind, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const hostForUrl = bind === "0.0.0.0" ? "127.0.0.1" : bind;

  return {
    server,
    port: actualPort,
    url: `http://${hostForUrl}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

if (import.meta.main) {
  const bind = process.env.EGRESS_PROXY_BIND?.trim() || "0.0.0.0";
  const port = Number.parseInt(process.env.EGRESS_PROXY_PORT?.trim() || "3128", 10);
  const timeoutMs = Number.parseInt(process.env.EGRESS_PROXY_TIMEOUT_MS?.trim() || "20000", 10);

  const handle = await startEgressProxyServer({
    bind,
    port: Number.isInteger(port) && port > 0 ? port : 3128,
    timeoutMs: Number.isInteger(timeoutMs) && timeoutMs >= 1000 ? timeoutMs : DEFAULT_TIMEOUT_MS,
  });

  process.stdout.write(`browser-egress-proxy listening on ${bind}:${handle.port}\n`);

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
