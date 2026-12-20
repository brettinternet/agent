import { describe, expect, test } from "bun:test";
import { ARTIFACT_CACHE_CONTROL, handleArtifactRequest } from "./artifacts.ts";

describe("src/channels/unharness/artifacts", () => {
  test("serves 200 bytes with ETag/Cache-Control/nosniff, 304 on matching ETag, and 404 when absent or throwing", async () => {
    const payload = new TextEncoder().encode("hello artifact");
    const deps = {
      readArtifact: async (id: string, opts?: { ifNoneMatch?: string | null }) => {
        if (id === "boom") throw new Error("disk failure");
        if (id !== "art_1") return null;
        if (opts?.ifNoneMatch === '"etag123"') {
          return {
            notModified: true as const,
            etag: "etag123",
            record: { mimeType: "text/plain; charset=utf-8" } as never,
          };
        }
        return {
          notModified: false as const,
          etag: "etag123",
          data: payload,
          record: { mimeType: "text/plain; charset=utf-8" } as never,
        };
      },
    };

    const res200 = await handleArtifactRequest(
      deps,
      new Request("http://localhost/art_1"),
      "art_1",
    );
    expect(res200.status).toBe(200);
    expect(res200.headers.get("etag")).toBe('"etag123"');
    expect(res200.headers.get("cache-control")).toBe(ARTIFACT_CACHE_CONTROL);
    expect(res200.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res200.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(await res200.text()).toBe("hello artifact");

    const res304 = await handleArtifactRequest(
      deps,
      new Request("http://localhost/art_1", { headers: { "if-none-match": '"etag123"' } }),
      "art_1",
    );
    expect(res304.status).toBe(304);
    expect(res304.headers.get("etag")).toBe('"etag123"');

    const res404 = await handleArtifactRequest(
      deps,
      new Request("http://localhost/missing"),
      "missing",
    );
    expect(res404.status).toBe(404);

    const resThrow = await handleArtifactRequest(
      deps,
      new Request("http://localhost/boom"),
      "boom",
    );
    expect(resThrow.status).toBe(404);
  });
});
