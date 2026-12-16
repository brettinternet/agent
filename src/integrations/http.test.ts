import { describe, expect, it } from "bun:test";
import {
  assertSafeHomelabUrl,
  type DnsResolver,
  type FetchFn,
  fetchBounded,
  isBlockedIntegrationIp,
  joinEndpointPath,
  readBoundedBody,
  redactHomelabText,
  redactSecretText,
  validateHomelabEndpointUrl,
} from "./http.ts";

describe("isBlockedIntegrationIp", () => {
  it("blocks cloud metadata, link-local, unspecified, multicast, and IPv4-mapped metadata IPs", () => {
    expect(isBlockedIntegrationIp("169.254.169.254")).toBe(true);
    expect(isBlockedIntegrationIp("100.100.100.200")).toBe(true);
    expect(isBlockedIntegrationIp("0.0.0.0")).toBe(true);
    expect(isBlockedIntegrationIp("224.0.0.1")).toBe(true);
    expect(isBlockedIntegrationIp("::")).toBe(true);
    expect(isBlockedIntegrationIp("fd00:ec2::254")).toBe(true);
    expect(isBlockedIntegrationIp("fe80::1")).toBe(true);
    expect(isBlockedIntegrationIp("ff02::1")).toBe(true);
    expect(isBlockedIntegrationIp("::ffff:169.254.169.254")).toBe(true);
    expect(isBlockedIntegrationIp("not-an-ip")).toBe(true);
  });

  it("allows loopback, private LAN/tailnet, and public routable IPs", () => {
    expect(isBlockedIntegrationIp("127.0.0.1")).toBe(false);
    expect(isBlockedIntegrationIp("::1")).toBe(false);
    expect(isBlockedIntegrationIp("10.0.0.5")).toBe(false);
    expect(isBlockedIntegrationIp("192.168.1.50")).toBe(false);
    expect(isBlockedIntegrationIp("100.64.0.1")).toBe(false);
    expect(isBlockedIntegrationIp("93.184.216.34")).toBe(false);
  });
});

describe("validateHomelabEndpointUrl", () => {
  it("rejects invalid URLs, non-http(s) schemes, embedded credentials, queries, fragments, and traversal", () => {
    expect(validateHomelabEndpointUrl("not a url", false, "svc.base_url")).toContain("valid URL");
    expect(validateHomelabEndpointUrl("file:///etc/passwd", true, "svc.base_url")).toContain(
      "https:// or http://",
    );
    expect(validateHomelabEndpointUrl("ftp://example.com", true, "svc.base_url")).toContain(
      "https:// or http://",
    );
    expect(
      validateHomelabEndpointUrl("https://user:pass@svc.example.com", false, "svc.base_url"),
    ).toContain("embedded credentials");
    expect(
      validateHomelabEndpointUrl("https://svc.example.com?token=abc", false, "svc.base_url"),
    ).toContain("query parameters or fragments");
    expect(
      validateHomelabEndpointUrl("https://svc.example.com#frag", false, "svc.base_url"),
    ).toContain("query parameters or fragments");
    expect(
      validateHomelabEndpointUrl("https://svc.example.com/api/../admin", false, "svc.base_url"),
    ).toContain("path traversal");
    expect(
      validateHomelabEndpointUrl("https://svc.example.com/api//v1", false, "svc.base_url"),
    ).toContain("path traversal");
  });

  it("blocks metadata hostnames and link-local/metadata IPs even with allowInsecureLocal", () => {
    expect(
      validateHomelabEndpointUrl("https://metadata.google.internal", true, "svc.base_url"),
    ).toContain("metadata host");
    expect(
      validateHomelabEndpointUrl("http://instance-data.ec2.internal", true, "svc.base_url"),
    ).toContain("metadata host");
    expect(validateHomelabEndpointUrl("http://169.254.169.254", true, "svc.base_url")).toContain(
      "metadata",
    );
    expect(validateHomelabEndpointUrl("http://[fe80::1]:8080", true, "svc.base_url")).toContain(
      "metadata",
    );
    expect(
      validateHomelabEndpointUrl("http://[fd00:ec2::254]/latest", true, "svc.base_url"),
    ).toContain("metadata");
  });

  it("enforces HTTPS by default and restricts plaintext HTTP to loopback or private IPs", () => {
    expect(validateHomelabEndpointUrl("http://127.0.0.1:8080", false, "svc.base_url")).toBeNull();
    expect(validateHomelabEndpointUrl("http://localhost:8080", false, "svc.base_url")).toBeNull();
    expect(validateHomelabEndpointUrl("http://[::1]:8080", false, "svc.base_url")).toBeNull();

    expect(validateHomelabEndpointUrl("http://192.168.1.20:8080", false, "svc.base_url")).toContain(
      "allow_insecure_local: true",
    );
    expect(validateHomelabEndpointUrl("http://192.168.1.20:8080", true, "svc.base_url")).toBeNull();
    expect(validateHomelabEndpointUrl("http://93.184.216.34:8080", true, "svc.base_url")).toContain(
      "private LAN/tailnet IPs",
    );
    expect(
      validateHomelabEndpointUrl("https://svc.example.com/api", false, "svc.base_url"),
    ).toBeNull();
  });
});

describe("assertSafeHomelabUrl", () => {
  it("blocks DNS rebinding to metadata/reserved IPs and empty DNS responses", async () => {
    const metadataDns: DnsResolver = async () => [{ address: "169.254.169.254", family: 4 }];
    await expect(
      assertSafeHomelabUrl("https://svc.example.com", {
        allowInsecureLocal: false,
        label: "svc.base_url",
        resolveDns: metadataDns,
      }),
    ).rejects.toThrow(/metadata\/reserved IP/);

    const ipv6ImdsDns: DnsResolver = async () => [{ address: "fd00:ec2::254", family: 6 }];
    await expect(
      assertSafeHomelabUrl("https://svc.example.com", {
        allowInsecureLocal: false,
        label: "svc.base_url",
        resolveDns: ipv6ImdsDns,
      }),
    ).rejects.toThrow(/metadata\/reserved IP/);

    const emptyDns: DnsResolver = async () => [];
    await expect(
      assertSafeHomelabUrl("https://svc.example.com", {
        allowInsecureLocal: false,
        label: "svc.base_url",
        resolveDns: emptyDns,
      }),
    ).rejects.toThrow(/no addresses/);
  });

  it("blocks plaintext HTTP resolving to a public IP and allows private LAN or HTTPS", async () => {
    const publicDns: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];
    await expect(
      assertSafeHomelabUrl("http://svc.example.com:8080", {
        allowInsecureLocal: true,
        label: "svc.base_url",
        resolveDns: publicDns,
      }),
    ).rejects.toThrow(/public IP/);

    const okHttps = await assertSafeHomelabUrl("https://svc.example.com/base", {
      allowInsecureLocal: false,
      label: "svc.base_url",
      resolveDns: publicDns,
    });
    expect(okHttps.origin).toBe("https://svc.example.com");

    const privateDns: DnsResolver = async () => [{ address: "10.0.0.12", family: 4 }];
    const okLocal = await assertSafeHomelabUrl("http://svc.local:8080", {
      allowInsecureLocal: true,
      label: "svc.base_url",
      resolveDns: privateDns,
    });
    expect(okLocal.origin).toBe("http://svc.local:8080");
  });
});

describe("readBoundedBody", () => {
  it("reads responses within the byte cap and flags oversized multi-chunk bodies", async () => {
    const exact = await readBoundedBody(new Response("12345"), 5);
    expect(exact).toEqual({ text: "12345", exceeded: false });

    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("abcd"));
        controller.enqueue(new TextEncoder().encode("efgh"));
        controller.enqueue(new TextEncoder().encode("ijkl"));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const oversized = await readBoundedBody(new Response(stream), 6);
    expect(oversized).toEqual({ text: "abcdef", exceeded: true });
    expect(cancelled).toBe(true);

    const empty = await readBoundedBody(new Response(null), 16);
    expect(empty).toEqual({ text: "", exceeded: false });
  });
});

describe("redactSecretText and redactHomelabText", () => {
  it("scrubs explicit secrets, headers, JWTs, URL credentials, query params, env vars, and PATs", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "signatureValue12345"].join(
      ".",
    );
    const pat = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyzABCD"].join("_");
    const credUrl = [
      "https://",
      "alice",
      ":",
      "pass1234",
      "@service.local/api?X-Plex-Token=plexq123&api_key=keyq456",
    ].join("");
    const raw = [
      "explicit=my-secret-value-42",
      "Authorization: Bearer topsecretbearer999",
      "Authorization: Token linkdingtoken999",
      "X-Auth-Token: minifluxkey999",
      "X-Plex-Token: plexsecret999",
      "X-Api-Key: seerrkey999",
      "Basic dXNlcjpwYXNzMTIzNA==",
      `jwt=${jwt}`,
      `url=${credUrl}`,
      "DB_PASSWORD=supersecretdb",
      `pat=${pat}`,
    ].join("\n");

    const redacted = redactSecretText(raw, ["my-secret-value-42", "abc"]);
    expect(redacted).not.toContain("my-secret-value-42");
    expect(redacted).not.toContain("topsecretbearer999");
    expect(redacted).not.toContain("linkdingtoken999");
    expect(redacted).not.toContain("minifluxkey999");
    expect(redacted).not.toContain("plexsecret999");
    expect(redacted).not.toContain("seerrkey999");
    expect(redacted).not.toContain("dXNlcjpwYXNzMTIzNA==");
    expect(redacted).not.toContain(jwt);
    expect(redacted).not.toContain("pass1234");
    expect(redacted).not.toContain("plexq123");
    expect(redacted).not.toContain("keyq456");
    expect(redacted).not.toContain("supersecretdb");
    expect(redacted).not.toContain(pat);
    expect(redacted).toContain("[REDACTED]");
  });

  it("only scrubs sensitive host paths when redactHostPaths is enabled (e.g. redactHomelabText)", () => {
    const sample = "failed reading /Users/example/private/file.txt and /etc/hosts";
    expect(redactSecretText(sample)).toContain("/Users/example/private/file.txt");
    const homelabRedacted = redactHomelabText(sample);
    expect(homelabRedacted).not.toContain("/Users/example/private/file.txt");
    expect(homelabRedacted).not.toContain("/etc/hosts");
    expect(homelabRedacted).toContain("[REDACTED_PATH]");
  });
});

describe("fetchBounded and joinEndpointPath", () => {
  it("formats timeout errors and redacts secrets in network errors", async () => {
    const timeoutFetch: FetchFn = async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    };
    await expect(
      fetchBounded("https://svc.example.com/api", {
        timeoutMs: 250,
        fetchImpl: timeoutFetch,
        label: "Demo",
      }),
    ).rejects.toThrow("Demo request timed out after 250ms");

    const errUrl = ["https://", "user", ":", "pw", "@svc.local?token=tok123456"].join("");
    const leakyFetch: FetchFn = async () => {
      throw new Error(`connect ECONNREFUSED ${errUrl}`);
    };
    await expect(
      fetchBounded("https://svc.example.com/api", {
        timeoutMs: 250,
        fetchImpl: leakyFetch,
        label: "Demo",
        secrets: ["tok123456"],
      }),
    ).rejects.toThrow(/Demo request failed:.*\[REDACTED\]/);
  });

  it("joins base paths and relative API paths without dropping prefixes", () => {
    const base = new URL("https://svc.example.com/subpath/");
    expect(joinEndpointPath(base, "/v1/items")).toBe("https://svc.example.com/subpath/v1/items");
    expect(joinEndpointPath(base, "v1/items")).toBe("https://svc.example.com/subpath/v1/items");
    expect(joinEndpointPath(base, "")).toBe("https://svc.example.com/subpath");
  });
});
