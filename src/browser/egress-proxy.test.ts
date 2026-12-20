import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as netConnect } from "node:net";
import {
  type EgressDnsResolver,
  type EgressProxyHandle,
  isBlockedIp,
  isBlockedIpv4,
  isBlockedIpv6,
  resolveAndValidateHost,
  startEgressProxyServer,
} from "./egress-proxy.ts";

function sendHttpThroughProxy(
  proxyPort: number,
  targetUrl: string,
): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function sendConnectThroughProxy(
  proxyPort: number,
  authority: string,
): Promise<{ statusLine: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port: proxyPort }, () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes("\r\n\r\n")) {
        socket.end();
      }
    });
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const [head = "", body = ""] = text.split("\r\n\r\n", 2);
      const statusLine = head.split("\r\n")[0] ?? "";
      resolve({ statusLine, body });
    });
    socket.on("error", reject);
  });
}

describe("browser deny-private egress proxy", () => {
  let fixtureServer: Server;
  let fixturePort = 0;
  let proxy: EgressProxyHandle;

  const PUBLIC_FIXTURE_IP = "93.184.216.34";

  const testResolveDns: EgressDnsResolver = async (hostname) => {
    switch (hostname) {
      case "public.example.test":
        return [{ address: PUBLIC_FIXTURE_IP, family: 4 }];
      case "rebind-loopback.example.test":
        return [{ address: "127.0.0.1", family: 4 }];
      case "rebind-rfc1918.example.test":
        return [{ address: "10.20.30.40", family: 4 }];
      case "rebind-metadata.example.test":
        return [{ address: "169.254.169.254", family: 4 }];
      case "rebind-cgnat.example.test":
        return [{ address: "100.64.12.34", family: 4 }];
      case "rebind-mapped-v6.example.test":
        return [{ address: "::ffff:127.0.0.1", family: 6 }];
      case "rebind-tailnet-v6.example.test":
        return [{ address: "fd7a:115c:a1e0::1", family: 6 }];
      case "rebind-mixed.example.test":
        return [
          { address: PUBLIC_FIXTURE_IP, family: 4 },
          { address: "192.168.1.5", family: 4 },
        ];
      default:
        return [];
    }
  };

  beforeAll(async () => {
    fixtureServer = createServer((req, res) => {
      const path = req.url ?? "/";
      if (path === "/ok") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("public-fixture-ok");
        return;
      }
      if (path.startsWith("/redirect?to=")) {
        const target = decodeURIComponent(path.slice("/redirect?to=".length));
        res.writeHead(302, { location: target });
        res.end("redirecting");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      fixtureServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = fixtureServer.address();
    fixturePort = typeof addr === "object" && addr ? addr.port : 0;

    proxy = await startEgressProxyServer({
      bind: "127.0.0.1",
      port: 0,
      resolveDns: testResolveDns,
      connectOverride: (resolvedIp) =>
        resolvedIp === PUBLIC_FIXTURE_IP ? { host: "127.0.0.1", port: fixturePort } : null,
    });
  });

  afterAll(async () => {
    await proxy.close();
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
  });

  it("classifies loopback, RFC 1918, link-local/metadata, 100.64/10, and IPv4-mapped IPv6 as blocked", () => {
    const blockedV4 = [
      "0.0.0.0",
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.100.100.100",
      "100.127.255.254",
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.5",
      "224.0.0.1",
    ];
    for (const ip of blockedV4) {
      expect(isBlockedIpv4(ip)).toBe(true);
      expect(isBlockedIp(ip)).toBe(true);
    }

    const blockedV6 = [
      "::",
      "::1",
      "::127.0.0.1",
      "::7f00:1",
      "::169.254.169.254",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:0001",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "::ffff:10.0.0.1",
      "::ffff:100.64.0.1",
      "::ffff:93.184.216.34",
      "2001:db8::1",
      "3fff::1",
      "fe80::1",
      "fe80::1%eth0",
      "fc00::1",
      "fd7a:115c:a1e0::1",
      "64:ff9b::127.0.0.1",
      "ff02::1",
    ];
    for (const ip of blockedV6) {
      expect(isBlockedIpv6(ip)).toBe(true);
      expect(isBlockedIp(ip)).toBe(true);
    }

    expect(isBlockedIp("93.184.216.34")).toBe(false);
    expect(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });

  it("exposes /healthz and forwards validated public HTTP requests", async () => {
    const health = await fetch(`${proxy.url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "browser-egress-proxy" });

    const okRes = await sendHttpThroughProxy(proxy.port, "http://public.example.test/ok");
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toBe("public-fixture-ok");
  });

  it("refuses loopback, RFC 1918, link-local/metadata, 100.64/10, IPv4-mapped IPv6, tailnet, .local, and private DNS over HTTP", async () => {
    const blockedUrls = [
      "http://127.0.0.1/",
      "http://[::1]/",
      "http://localhost/",
      "http://sub.localhost/",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/",
      "http://metadata.google.internal/",
      "http://100.64.0.1/",
      "http://100.100.100.100/",
      "http://192.0.2.1/",
      "http://198.51.100.1/",
      "http://203.0.113.5/",
      "http://[::127.0.0.1]/",
      "http://[::7f00:1]/",
      "http://[2001:db8::1]/",
      "http://[3fff::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:a9fe:a9fe]/",
      "http://[::ffff:10.0.0.1]/",
      "http://[::ffff:100.64.0.1]/",
      "http://[fd7a:115c:a1e0::1]/",
      "http://node.tailnet.ts.net/",
      "http://node.tailnet.ts.net./",
      "http://printer.local/",
      "http://printer.local./",
      "http://compute-sandbox/",
      "http://rebind-loopback.example.test/",
      "http://rebind-rfc1918.example.test/",
      "http://rebind-metadata.example.test/",
      "http://rebind-cgnat.example.test/",
      "http://rebind-mapped-v6.example.test/",
      "http://rebind-tailnet-v6.example.test/",
      "http://rebind-mixed.example.test/",
    ];

    for (const url of blockedUrls) {
      const res = await sendHttpThroughProxy(proxy.port, url);
      expect(res.statusCode).toBe(403);
      expect(res.headers["x-egress-proxy-blocked"]).toBe("1");
      expect(res.body).toContain("Blocked by browser egress proxy");
    }
  });

  it("refuses private, metadata, CGNAT, IPv4-mapped IPv6, tailnet, and .local targets on HTTPS CONNECT tunnels", async () => {
    const blockedAuthorities = [
      "127.0.0.1:443",
      "[::1]:443",
      "10.0.0.1:443",
      "172.16.5.5:443",
      "192.168.1.1:443",
      "169.254.169.254:443",
      "[fe80::1]:443",
      "100.64.0.1:443",
      "198.51.100.1:443",
      "203.0.113.5:443",
      "[::127.0.0.1]:443",
      "[2001:db8::1]:443",
      "[::ffff:127.0.0.1]:443",
      "[::ffff:7f00:1]:443",
      "[::ffff:169.254.169.254]:443",
      "box.tailnet.ts.net:443",
      "printer.local:443",
      "metadata.google.internal:443",
      "rebind-metadata.example.test:443",
      "rebind-mixed.example.test:443",
      "public.example.test:8080",
    ];

    for (const authority of blockedAuthorities) {
      const res = await sendConnectThroughProxy(proxy.port, authority);
      expect(res.statusLine).toContain("403");
      expect(res.body).toContain("Blocked by browser egress proxy");
    }
  });

  it("refuses HTTP 3xx redirects to loopback, RFC 1918, metadata, 100.64/10, IPv4-mapped IPv6, tailnet, and .local", async () => {
    const redirectTargets = [
      "http://127.0.0.1/secret",
      "http://10.0.0.1/internal",
      "http://172.16.0.1/admin",
      "http://192.168.1.1/router",
      "http://169.254.169.254/latest/meta-data/iam/",
      "http://[fe80::1]/link-local",
      "http://100.64.0.1/tailscale",
      "http://198.51.100.1/test-net-2",
      "http://203.0.113.5/test-net-3",
      "http://[::127.0.0.1]/compat-v6",
      "http://[2001:db8::1]/doc-v6",
      "http://[::ffff:127.0.0.1]/mapped",
      "http://[::ffff:169.254.169.254]/mapped-meta",
      "http://node.tailnet.ts.net/dashboard",
      "http://printer.local/status",
      "http://rebind-metadata.example.test/rebind",
    ];

    for (const target of redirectTargets) {
      const res = await sendHttpThroughProxy(
        proxy.port,
        `http://public.example.test/redirect?to=${encodeURIComponent(target)}`,
      );
      expect(res.statusCode).toBe(403);
      expect(res.headers.location).toBeUndefined();
      expect(res.headers["x-egress-proxy-blocked"]).toBe("1");
      expect(res.body).toContain("redirect target blocked");
    }

    // Redirect to another validated public URL is still permitted on the first hop.
    const allowedRedirect = await sendHttpThroughProxy(
      proxy.port,
      `http://public.example.test/redirect?to=${encodeURIComponent("http://public.example.test/ok")}`,
    );
    expect(allowedRedirect.statusCode).toBe(302);
    expect(allowedRedirect.headers.location).toBe("http://public.example.test/ok");
  });

  it("rejects hosts whose DNS returns no records or mixed public+private records", async () => {
    const empty = await resolveAndValidateHost("nxdomain.example.test", testResolveDns);
    expect(empty.ok).toBe(false);

    const mixed = await resolveAndValidateHost("rebind-mixed.example.test", testResolveDns);
    expect(mixed.ok).toBe(false);
  });
});
