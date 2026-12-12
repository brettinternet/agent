import { describe, expect, it } from "bun:test";
import {
  assertSafePublicUrl,
  fetchPublicUrl,
  htmlToReadableText,
  isPrivateIp,
  runOpenRouterWebSearch,
} from "./tools.ts";

describe("web_search and SSRF-safe web_fetch", () => {
  it("blocks localhost, private IPv4/IPv6, CGNAT, metadata IPs, and DNS rebinding to private IPs", async () => {
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("10.0.0.5")).toBe(true);
    expect(isPrivateIp("100.64.0.1")).toBe(true);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("192.168.1.1")).toBe(true);
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("fc00::1")).toBe(true);
    expect(isPrivateIp("fe80::1")).toBe(true);
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("93.184.216.34")).toBe(false);

    await expect(assertSafePublicUrl("file:///etc/passwd")).rejects.toThrow(/protocol/);
    await expect(assertSafePublicUrl("http://localhost:8765/")).rejects.toThrow(/non-public/);
    await expect(assertSafePublicUrl("http://my-mac.local/")).rejects.toThrow(/non-public/);
    await expect(assertSafePublicUrl("http://169.254.169.254/latest")).rejects.toThrow(/private/);
    await expect(
      assertSafePublicUrl("https://rebind.example.com/", async () => [
        { address: "127.0.0.1", family: 4 },
      ]),
    ).rejects.toThrow(/private/);
  });

  it("fetches public HTML safely, strips scripts/styles, and blocks redirects to private hosts", async () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
    const result = await fetchPublicUrl("https://example.com/article", {
      resolveDns: publicDns,
      fetchImpl: async () =>
        new Response(
          "<html><head><title>Test Doc</title><style>body{color:red}</style></head><body><script>evil()</script><h1>Hello</h1><p>World &amp; friends</p></body></html>",
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        ),
    });
    expect(result.title).toBe("Test Doc");
    expect(result.content).toContain("Hello");
    expect(result.content).toContain("World & friends");
    expect(result.content).not.toContain("evil()");
    expect(result.content).not.toContain("color:red");

    // Redirect to loopback must fail closed.
    await expect(
      fetchPublicUrl("https://example.com/redir", {
        resolveDns: publicDns,
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:8765/secret" },
          }),
      }),
    ).rejects.toThrow(/private/);
  });

  it("extracts readable text cleanly", () => {
    const parsed = htmlToReadableText("<title>Hi</title><p>One</p><p>Two</p>");
    expect(parsed.title).toBe("Hi");
    expect(parsed.text).toBe("One\n\nTwo");
  });

  it("runs OpenRouter Perplexity web search and deduplicates citations", async () => {
    const results = await runOpenRouterWebSearch(["latest bun release"], {
      apiKey: "synthetic-key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            output: [
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: "Bun 1.4 is out.",
                    annotations: [{ url: "https://bun.sh/blog" }, { url: "https://bun.sh/blog" }],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(results).toEqual([
      {
        query: "latest bun release",
        answer: "Bun 1.4 is out.",
        urls: ["https://bun.sh/blog"],
      },
    ]);
  });
});
