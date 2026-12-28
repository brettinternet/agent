import { describe, expect, it } from "bun:test";
import {
  assertSafePublicUrl,
  createWebTools,
  extractJsonLd,
  fetchPublicUrl,
  htmlToReadableText,
  isLikelyBlockedOrJsShell,
  isPrivateIp,
  parseTweetUrl,
  resolveOpenAISearchModel,
  runOpenRouterWebSearch,
  runWebSearch,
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
    let capturedUserAgent = "";
    const result = await fetchPublicUrl("https://example.com/article", {
      resolveDns: publicDns,
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        capturedUserAgent = headers?.["User-Agent"] ?? "";
        return new Response(
          "<html><head><title>Test Doc</title><style>body{color:red}</style></head><body><script>evil()</script><h1>Hello</h1><p>World &amp; friends</p></body></html>",
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    expect(capturedUserAgent).toContain("Mozilla/5.0");
    expect(capturedUserAgent).not.toContain("agent-web-fetch");
    expect(result.title).toBe("Test Doc");
    expect(result.content).toContain("Hello");
    expect(result.content).toContain("World & friends");
    expect(result.content).not.toContain("evil()");
    expect(result.content).not.toContain("color:red");
    expect(result.structuredData).toBeUndefined();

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

  it("extracts schema.org JSON-LD product availability before stripping scripts and prunes bulky reviews", async () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
    const html = [
      "<html><head><title>Widget 3000</title>",
      '<script type="application/ld+json">{bad json</script>',
      `<script id="ld" type="application/ld+json; charset=utf-8">${JSON.stringify({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "BreadcrumbList", itemListElement: [{ name: "Home" }] },
          {
            "@type": "Product",
            name: "Widget 3000",
            sku: "W-3000",
            offers: {
              "@type": "Offer",
              price: "199.99",
              priceCurrency: "USD",
              availability: "https://schema.org/InStock",
            },
            review: Array.from({ length: 40 }, (_, i) => ({
              "@type": "Review",
              reviewBody: `Long review body ${i} `.repeat(10),
            })),
          },
        ],
      })}</script>`,
      "</head><body><p>Loading price...</p></body></html>",
    ].join("");

    const extracted = extractJsonLd(html, 1_500);
    expect(extracted.length).toBeGreaterThanOrEqual(1);
    const product = extracted[0] as Record<string, unknown>;
    expect(product["@type"]).toBe("Product");
    expect(product.offers).toEqual({
      "@type": "Offer",
      price: "199.99",
      priceCurrency: "USD",
      availability: "https://schema.org/InStock",
    });
    expect(product.review).toBeUndefined();

    const fetched = await fetchPublicUrl("https://shop.example.com/widget", {
      resolveDns: publicDns,
      fetchImpl: async () =>
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });
    expect(fetched.content).toBe("Loading price...");
    expect(fetched.structuredData?.[0]).toMatchObject({
      "@type": "Product",
      sku: "W-3000",
    });
  });

  it("parses X/Twitter status URLs, fetches via FxTwitter JSON, and falls back to X oEmbed", async () => {
    expect(parseTweetUrl(new URL("https://x.com/acme/status/1234567890/photo/1"))).toEqual({
      screenName: "acme",
      tweetId: "1234567890",
      canonicalUrl: "https://x.com/acme/status/1234567890",
    });
    expect(parseTweetUrl(new URL("https://mobile.twitter.com/i/web/status/98765"))).toEqual({
      screenName: "i",
      tweetId: "98765",
      canonicalUrl: "https://x.com/i/status/98765",
    });
    expect(parseTweetUrl(new URL("https://x.com/acme"))).toBeNull();

    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

    // 1. Primary path: api.fxtwitter.com JSON
    const fxCalls: string[] = [];
    const fxResult = await fetchPublicUrl("https://x.com/acme/status/1234567890", {
      resolveDns: publicDns,
      fetchImpl: async (url) => {
        fxCalls.push(url);
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: "1234567890",
              url: "https://x.com/acme/status/1234567890",
              text: "Back in stock now!",
              created_at: "Sat Dec 26 08:00:00 +0000 2026",
              author: { name: "Acme", screen_name: "acme" },
              likes: 42,
              retweets: 7,
              quote: {
                author: { screen_name: "other" },
                text: "Waiting for restock",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(fxCalls).toEqual(["https://api.fxtwitter.com/acme/status/1234567890"]);
    expect(fxResult.source).toBe("fxtwitter");
    expect(fxResult.title).toBe("Post by Acme (@acme)");
    expect(fxResult.content).toContain("Back in stock now!");
    expect(fxResult.content).toContain("Quoted @other: Waiting for restock");
    expect(fxResult.structuredData?.[0]).toMatchObject({
      id: "1234567890",
      text: "Back in stock now!",
    });

    // 2. Fallback path: FxTwitter fails -> publish.x.com/oembed succeeds
    const fallbackCalls: string[] = [];
    const oembedResult = await fetchPublicUrl("https://twitter.com/acme/status/1234567890", {
      resolveDns: publicDns,
      fetchImpl: async (url) => {
        fallbackCalls.push(url);
        if (url.startsWith("https://api.fxtwitter.com/")) {
          return new Response("upstream error", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            url: "https://x.com/acme/status/1234567890",
            author_name: "Acme",
            author_url: "https://x.com/acme",
            html: "<blockquote><p>Fallback oEmbed post text</p>&mdash; Acme (@acme)</blockquote>",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(fallbackCalls).toEqual([
      "https://api.fxtwitter.com/acme/status/1234567890",
      "https://publish.x.com/oembed?url=https%3A%2F%2Fx.com%2Facme%2Fstatus%2F1234567890&omit_script=true",
    ]);
    expect(oembedResult.source).toBe("oembed");
    expect(oembedResult.title).toBe("Post by Acme");
    expect(oembedResult.content).toContain("Fallback oEmbed post text");

    // 3. SSRF protection still applies to upstream tweet endpoints (private DNS never fetches)
    let fetchedPrivateUpstream = false;
    await expect(
      fetchPublicUrl("https://x.com/acme/status/1234567890", {
        resolveDns: async (host) =>
          host === "x.com"
            ? [{ address: "127.0.0.1", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async () => {
          fetchedPrivateUpstream = true;
          return new Response("should not happen", { status: 200 });
        },
      }),
    ).rejects.toThrow(/private/);
    expect(fetchedPrivateUpstream).toBe(false);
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

  it("falls back to OpenRouter web_fetch (parallel -> exa) on 403 or JS challenge shells and never leaks private URLs", async () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

    expect(isLikelyBlockedOrJsShell("Just a moment...", "Checking your browser", [])).toBe(true);
    expect(
      isLikelyBlockedOrJsShell("Just a moment...", "Checking your browser", [
        { "@type": "Product" },
      ]),
    ).toBe(false);
    expect(isLikelyBlockedOrJsShell("Example Domain", "This domain is for examples.", [])).toBe(
      false,
    );

    // 1. Direct 403 -> tries firecrawl (rejected by ZDR) -> parallel (incomplete) -> exa (succeeds)
    const enginesTried: string[] = [];
    let allowedDomainsSeen: string[] = [];
    const res403 = await fetchPublicUrl("https://store.example.com/sku/123", {
      fallbackEngine: "firecrawl",
      apiKey: "synthetic-key",
      resolveDns: publicDns,
      fetchImpl: async (url, init) => {
        if (url === "https://store.example.com/sku/123") {
          return new Response("Access Denied", { status: 403, statusText: "Forbidden" });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          tools?: Array<{ parameters?: { engine?: string; allowed_domains?: string[] } }>;
        };
        const params = body.tools?.[0]?.parameters;
        const engine = params?.engine ?? "";
        enginesTried.push(engine);
        allowedDomainsSeen = params?.allowed_domains ?? [];
        if (engine === "firecrawl") {
          return new Response(
            JSON.stringify({
              output: [
                {
                  type: "openrouter:web_fetch",
                  status: "incomplete",
                  error: "Firecrawl is not available when Zero Data Retention (ZDR) applies.",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (engine === "parallel") {
          return new Response("upstream timeout", { status: 504 });
        }
        return new Response(
          JSON.stringify({
            output: [
              {
                type: "openrouter:web_fetch",
                status: "completed",
                url: "https://store.example.com/sku/123",
                title: "Widget 123",
                content: "Widget 123 — In Stock — $49.99",
                httpStatus: 200,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(enginesTried).toEqual(["firecrawl", "parallel", "exa"]);
    expect(allowedDomainsSeen).toEqual(["store.example.com"]);
    expect(res403.source).toBe("openrouter:exa");
    expect(res403.title).toBe("Widget 123");
    expect(res403.content).toBe("Widget 123 — In Stock — $49.99");

    // 2. Direct 200 Cloudflare interstitial -> falls back to parallel
    const resChallenge = await fetchPublicUrl("https://shop.example.com/item", {
      fallbackEngine: "parallel",
      apiKey: "synthetic-key",
      resolveDns: publicDns,
      fetchImpl: async (url) => {
        if (url === "https://shop.example.com/item") {
          return new Response(
            "<html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>",
            { status: 200, headers: { "content-type": "text/html" } },
          );
        }
        return new Response(
          JSON.stringify({
            output: [
              {
                type: "openrouter:web_fetch",
                status: "completed",
                url: "https://shop.example.com/item",
                title: "Item Page",
                content: "Sold Out",
                httpStatus: 200,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(resChallenge.source).toBe("openrouter:parallel");
    expect(resChallenge.content).toBe("Sold Out");

    // 3. Explicit render=true skips direct fetch for public URL, but still blocks private URLs before calling OpenRouter
    let openRouterCalled = false;
    await expect(
      fetchPublicUrl("http://127.0.0.1:8765/internal", {
        render: true,
        fallbackEngine: "parallel",
        apiKey: "synthetic-key",
        fetchImpl: async () => {
          openRouterCalled = true;
          return new Response("should not happen", { status: 200 });
        },
      }),
    ).rejects.toThrow(/private/);
    expect(openRouterCalled).toBe(false);
  });

  it("falls back to OpenAI Responses web_search via OAuth when OpenRouter key is absent or search_provider=openai", async () => {
    expect(resolveOpenAISearchModel(undefined)).toBe("gpt-5.4-mini");
    expect(resolveOpenAISearchModel("openai/gpt-4o-mini")).toBe("gpt-5.4-mini");
    expect(resolveOpenAISearchModel("openai/gpt-5.4")).toBe("gpt-5.4");
    expect(resolveOpenAISearchModel("perplexity/sonar")).toBe("gpt-5.4-mini");

    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};
    const results = await runWebSearch(["best banana bread recipe"], {
      searchProvider: "auto",
      apiKey: "",
      model: "openai/gpt-4o-mini",
      resolveOpenAIAuth: async () => "synthetic-chatgpt-oauth-token",
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            output: [
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: "Use 3 ripe bananas and bake at 350F for 55 minutes.",
                    annotations: [
                      {
                        type: "url_citation",
                        url: "https://recipes.example.com/banana-bread",
                        title: "Banana Bread",
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    expect(capturedUrl).toBe("https://api.openai.com/v1/responses");
    expect(capturedAuth).toBe("Bearer synthetic-chatgpt-oauth-token");
    expect(capturedBody.model).toBe("gpt-5.4-mini");
    expect(capturedBody.tools).toEqual([{ type: "web_search" }]);
    expect(results).toEqual([
      {
        query: "best banana bread recipe",
        answer: "Use 3 ripe bananas and bake at 350F for 55 minutes.",
        urls: ["https://recipes.example.com/banana-bread"],
      },
    ]);
  });

  it("attaches Responses API token and cost usage to web_search and web_fetch fallback tool results", async () => {
    const tools = createWebTools(
      {
        search_enabled: true,
        fetch_enabled: true,
        search_provider: "openrouter",
        search_model: "openai/gpt-4o-mini",
        fetch_fallback_engine: "parallel",
      },
      {
        apiKey: "or-synthetic",
        resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (url, init) => {
          if (url === "https://openrouter.ai/api/v1/responses") {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              tools?: Array<{ type?: string }>;
            };
            if (body.tools?.[0]?.type === "openrouter:web_fetch") {
              return Response.json({
                output: [
                  {
                    type: "openrouter:web_fetch",
                    status: "completed",
                    url: "https://example.com/protected",
                    httpStatus: 200,
                    title: "Protected Article",
                    content: "Full rendered article body with detailed explanation.",
                  },
                ],
                usage: {
                  input_tokens: 400,
                  output_tokens: 40,
                  cost: 0.0035,
                },
              });
            }
            return Response.json({
              output: [
                {
                  type: "message",
                  content: [
                    {
                      type: "output_text",
                      text: "Grounded answer.",
                      annotations: [{ type: "url_citation", url: "https://example.com/source" }],
                    },
                  ],
                },
              ],
              usage: {
                input_tokens: 500,
                output_tokens: 150,
                input_tokens_details: { cached_tokens: 100 },
                output_tokens_details: { reasoning_tokens: 40 },
                cost: 0.006,
              },
            });
          }
          return new Response("Forbidden", { status: 403 });
        },
      },
    );

    const searchTool = tools.find((t) => t.name === "web_search");
    const fetchTool = tools.find((t) => t.name === "web_fetch");
    if (!searchTool || !fetchTool) {
      throw new Error("Expected web_search and web_fetch tools");
    }

    const runTool = (
      tool: (typeof tools)[number],
      args: Record<string, unknown>,
    ): Promise<{
      usage?: {
        input: number;
        output: number;
        cacheRead: number;
        reasoning?: number;
        cost: { total: number };
      };
    }> => (tool.execute as (a: unknown, c: unknown, api: unknown) => Promise<never>)(args, {}, {});

    const searchRes = await runTool(searchTool, { queries: ["q1", "q2"] });
    expect(searchRes.usage).toMatchObject({
      input: 1000,
      output: 300,
      cacheRead: 200,
      reasoning: 80,
      cost: { total: 0.012 },
    });

    const fetchRes = await runTool(fetchTool, { url: "https://example.com/protected" });
    expect(fetchRes.usage).toMatchObject({
      input: 400,
      output: 40,
      cost: { total: 0.0035 },
    });

    // OpenAI Responses API falls back to model token rates plus per-search-call fee.
    const openaiTools = createWebTools(
      {
        search_enabled: true,
        fetch_enabled: false,
        search_provider: "openai",
        search_model: "gpt-4o-mini",
        fetch_fallback_engine: "off",
      },
      {
        resolveOpenAIAuth: async () => "oa-synthetic",
        fetchImpl: async () =>
          Response.json({
            output: [
              { type: "web_search_call", status: "completed" },
              {
                type: "message",
                content: [{ type: "output_text", text: "OpenAI grounded answer." }],
              },
            ],
            usage: { input_tokens: 1_000, output_tokens: 500 },
          }),
      },
    );
    const oaSearch = openaiTools.find((t) => t.name === "web_search");
    if (!oaSearch) throw new Error("Expected OpenAI web_search tool");
    const oaRes = await runTool(oaSearch, { query: "q" });
    expect(oaRes.usage?.cost.total).toBeGreaterThan(0.01);
  });
});
