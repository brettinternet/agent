/**
 * Minimal HTTP redirector used by `scripts/verify-sidecars.sh` to verify that
 * `browser-egress-proxy` blocks private, IPv4-compatible IPv6, and documentation/test
 * targets on HTTP 3xx redirects from inside the real `browser_internal` Docker network.
 */

const port = Number.parseInt(process.env.REDIRECTOR_PORT ?? "80", 10);

const server = Bun.serve({
  hostname: "0.0.0.0",
  port,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/ok") {
      return new Response("redirector-ok", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (url.pathname === "/redirect") {
      const target = url.searchParams.get("to") ?? "";
      if (!target) {
        return new Response("missing ?to=", { status: 400 });
      }
      return new Response("redirecting", {
        status: 302,
        headers: { location: target },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(`verify-sidecars-redirector listening on http://0.0.0.0:${server.port}`);
