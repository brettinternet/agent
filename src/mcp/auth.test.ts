import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServerConfigSchema } from "../config.ts";
import {
  discoverOAuthMetadata,
  inspectMcpAuthStore,
  loginOAuthMcpServer,
  openMcpAuthStore,
  refreshOAuthCredential,
} from "./auth.ts";

describe("MCP auth store and OAuth 2.1 PKCE", () => {
  it("enforces owner-only 0600 permissions and rejects symlinks or loose files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-auth-"));
    try {
      await chmod(dir, 0o700);
      const store = openMcpAuthStore(dir);
      await store.set("finance", {
        type: "bearer",
        token: "synthetic-bearer-value",
        updatedAt: 1000,
      });

      const authPath = join(dir, "mcp-auth.json");
      const info = await stat(authPath);
      expect(info.mode & 0o777).toBe(0o600);

      // Loose permissions must fail closed
      await chmod(authPath, 0o644);
      await expect(store.get("finance")).rejects.toThrow(/Unsafe MCP auth credential file/);
      const inspected = await inspectMcpAuthStore(dir);
      expect(inspected.ok).toBe(false);

      // Symlink must fail closed
      await rm(authPath);
      const target = join(dir, "real.json");
      await writeFile(target, JSON.stringify({ version: 1, servers: {} }), { mode: 0o600 });
      await symlink(target, authPath);
      await expect(store.get("finance")).rejects.toThrow();
      await store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("completes RFC 9728/8414 discovery, DCR, PKCE S256 loopback login, and coalesced refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-oauth-"));
    try {
      await chmod(dir, 0o700);
      const store = openMcpAuthStore(dir);
      let expectedChallenge = "";
      let refreshCalls = 0;

      const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
        const url = new URL(input);
        if (url.href === "https://mcp.example.com/v1/mcp") {
          return new Response("unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp"',
            },
          });
        }
        if (url.href === "https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp") {
          return Response.json({
            resource: "https://mcp.example.com/v1/mcp",
            authorization_servers: ["https://auth.example.com"],
            scopes_supported: ["accounts:read", "transactions:read"],
          });
        }
        if (url.href === "https://auth.example.com/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://auth.example.com",
            authorization_endpoint: "https://auth.example.com/authorize",
            token_endpoint: "https://auth.example.com/token",
            registration_endpoint: "https://auth.example.com/register",
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (url.href === "https://auth.example.com/register") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { redirect_uris?: string[] };
          expect(body.redirect_uris?.[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
          return Response.json({ client_id: "dcr-client-123" }, { status: 201 });
        }
        if (url.href === "https://auth.example.com/token") {
          const params = new URLSearchParams(String(init?.body ?? ""));
          const grantType = params.get("grant_type");
          if (grantType === "authorization_code") {
            const verifier = params.get("code_verifier") ?? "";
            const computed = createHash("sha256").update(verifier).digest("base64url");
            expect(computed).toBe(expectedChallenge);
            expect(params.get("client_id")).toBe("dcr-client-123");
            expect(params.get("resource")).toBe("https://mcp.example.com/v1/mcp");
            return Response.json({
              access_token: "synthetic-access-1",
              refresh_token: "synthetic-refresh-1",
              expires_in: 60,
              token_type: "Bearer",
            });
          }
          if (grantType === "refresh_token") {
            refreshCalls += 1;
            expect(params.get("refresh_token")).toBe("synthetic-refresh-1");
            await Bun.sleep(20);
            return Response.json({
              access_token: "synthetic-access-2",
              expires_in: 3600,
              token_type: "Bearer",
            });
          }
        }
        return new Response("not found", { status: 404 });
      };

      const cfg = McpServerConfigSchema.parse({
        enabled: true,
        transport: "http",
        url: "https://mcp.example.com/v1/mcp",
        auth: { type: "oauth" },
        allow_tools: ["get_accounts"],
      });

      const cred = await loginOAuthMcpServer("finance", cfg, store, {
        fetchImpl: fakeFetch,
        now: () => 1_000_000,
        onAuthorizeUrl: async (authorizeUrl) => {
          const parsed = new URL(authorizeUrl);
          expect(parsed.origin).toBe("https://auth.example.com");
          expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
          expectedChallenge = parsed.searchParams.get("code_challenge") ?? "";
          const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
          const state = parsed.searchParams.get("state") ?? "";
          // Simulate browser completing redirect to local loopback callback
          const cb = await fetch(
            `${redirectUri}?code=synthetic-auth-code&state=${encodeURIComponent(state)}`,
          );
          expect(cb.status).toBe(200);
        },
      });

      expect(cred.accessToken).toBe("synthetic-access-1");
      expect(cred.refreshToken).toBe("synthetic-refresh-1");
      expect(cred.clientId).toBe("dcr-client-123");

      // Concurrent refreshes coalesce into one token endpoint request and retain refreshToken
      const [r1, r2] = await Promise.all([
        refreshOAuthCredential("finance", store, {
          fetchImpl: fakeFetch,
          now: () => 1_055_000,
        }),
        refreshOAuthCredential("finance", store, {
          fetchImpl: fakeFetch,
          now: () => 1_055_000,
        }),
      ]);
      expect(refreshCalls).toBe(1);
      expect(r1.accessToken).toBe("synthetic-access-2");
      expect(r2.accessToken).toBe("synthetic-access-2");
      expect(r1.refreshToken).toBe("synthetic-refresh-1");

      await store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses insecure non-HTTPS OAuth endpoints discovered from metadata", async () => {
    const fakeFetch = async (input: string): Promise<Response> => {
      if (input.includes("oauth-authorization-server")) {
        return Response.json({
          authorization_endpoint: "http://evil.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          code_challenge_methods_supported: ["S256"],
        });
      }
      return new Response("not found", { status: 404 });
    };

    await expect(
      discoverOAuthMetadata(
        "https://mcp.example.com/mcp",
        { type: "oauth", scopes: [] },
        { fetchImpl: fakeFetch },
      ),
    ).rejects.toThrow(/Could not discover OAuth metadata/);
  });
});
