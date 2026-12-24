import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { openMcpBridge } from "../mcp/bridge.ts";
import { PolicyGate } from "../policy/gate.ts";
import { fake, testDirectory } from "../tests/test-support.ts";
import {
  ArtifactHandleAccessError,
  ArtifactHandleSchema,
  createScopedArtifactResolver,
  extractArtifactHandleUris,
  formatArtifactHandleStub,
  formatArtifactHandleUri,
  formatArtifactToolResult,
  parseArtifactHandleUri,
  putDerivedArtifact,
} from "./handles.ts";
import { MCP_RESOURCE_LINK_MIME_TYPE } from "./mcp.ts";
import { ArtifactStore, computeSha256Hex } from "./store.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function createTestStore(): Promise<{ db: Database; store: ArtifactStore; dir: string }> {
  const dir = await testDirectory();
  tempDirs.push(dir);
  const db = new Database(":memory:");
  const store = new ArtifactStore(db, join(dir, "artifacts"));
  return { db, store, dir };
}

describe("Artifact handles and derived label joins", () => {
  it("stores typed artifact://<id> handles with metadata and joins derived labels monotonically", async () => {
    const { db, store } = await createTestStore();
    try {
      const trustedPrivate = await putDerivedArtifact(store, {
        title: "Core notes",
        mimeType: "text/markdown",
        data: "# Private notes\nAccount summary.",
        integrity: "trusted",
        confidentiality: "private",
      });
      const untrustedPublic = await putDerivedArtifact(store, {
        title: "Web snippet",
        mimeType: "application/json",
        data: JSON.stringify({ headline: "External report" }),
        integrity: "untrusted",
        confidentiality: "public",
      });
      const trustedRestricted = await putDerivedArtifact(store, {
        title: "Restricted host dump",
        mimeType: "text/plain",
        data: "internal telemetry",
        integrity: "trusted",
        confidentiality: "restricted",
      });

      expect(trustedPrivate.uri).toMatch(/^artifact:\/\/art_[a-f0-9]{24}$/);
      expect(trustedPrivate.mimeType).toBe("text/markdown");
      expect(trustedPrivate.kind).toBe("markdown");
      expect(trustedPrivate.sizeBytes).toBeGreaterThan(0);
      expect(trustedPrivate.labels).toEqual({ integrity: "trusted", confidentiality: "private" });
      expect(parseArtifactHandleUri(trustedPrivate.uri)).toBe(trustedPrivate.id);

      // Join of trusted/private and untrusted/public -> untrusted/private.
      const combined = await putDerivedArtifact(store, {
        title: "Combined brief",
        mimeType: "text/markdown",
        data: "Merged output",
        derivedFrom: [trustedPrivate, untrustedPublic],
      });
      expect(combined.labels).toEqual({ integrity: "untrusted", confidentiality: "private" });

      // Attempting to downgrade labels on a derived artifact is ignored (monotone join).
      const restrictedDerived = await putDerivedArtifact(store, {
        title: "Derived from restricted",
        mimeType: "application/json",
        data: '{"ok":true}',
        derivedFrom: [combined, trustedRestricted],
        integrity: "trusted",
        confidentiality: "public",
      });
      expect(restrictedDerived.labels).toEqual({
        integrity: "untrusted",
        confidentiality: "restricted",
      });

      // Bounded stub stays concise and includes URI, kind, mime, size, and labels.
      const stub = formatArtifactHandleStub(restrictedDerived, { maxPreviewBytes: 64 });
      expect(stub).toContain(restrictedDerived.uri);
      expect(stub).toContain("kind=json");
      expect(stub).toContain("mime=application/json");
      expect(stub).toContain("labels=untrusted/restricted");
    } finally {
      db.close();
    }
  });
});

describe("ScopedArtifactResolver capability isolation", () => {
  it("allows only handles passed in tool arguments and rejects guessed, foreign, malformed, and oversized handles", async () => {
    const { db, store } = await createTestStore();
    try {
      const passedA = await putDerivedArtifact(store, {
        sessionId: "session-a",
        title: "Allowed A",
        mimeType: "text/plain",
        data: "payload-a",
        integrity: "trusted",
        confidentiality: "private",
      });
      const passedB = await putDerivedArtifact(store, {
        sessionId: "session-a",
        title: "Allowed B",
        mimeType: "application/json",
        data: '{"source":"web"}',
        integrity: "untrusted",
        confidentiality: "public",
      });
      const unpassedSameSession = await putDerivedArtifact(store, {
        sessionId: "session-a",
        title: "Secret sibling artifact",
        mimeType: "text/plain",
        data: "must-not-be-read-by-guessing",
        integrity: "trusted",
        confidentiality: "restricted",
      });
      const foreignSession = await putDerivedArtifact(store, {
        sessionId: "session-b",
        title: "Foreign session artifact",
        mimeType: "text/plain",
        data: "belongs-to-session-b",
        integrity: "trusted",
        confidentiality: "private",
      });

      const args = {
        primary: passedA.uri,
        nested: { inputs: [passedB.uri] },
        foreign: foreignSession.uri,
      };
      expect(extractArtifactHandleUris(args)).toEqual([
        passedA.uri,
        passedB.uri,
        foreignSession.uri,
      ]);

      const resolver = createScopedArtifactResolver(store, args, {
        sessionId: "session-a",
        maxReadBytes: 1024,
      });

      // Authorized handles passed in args resolve cleanly.
      const resA = await resolver.readText(passedA.uri);
      expect(resA.text).toBe("payload-a");
      const resB = await resolver.readText(passedB.uri);
      expect(resB.text).toBe('{"source":"web"}');

      // Guessed handle (exists in same session, but NOT in args) is rejected.
      expect(resolver.has(unpassedSameSession.uri)).toBe(false);
      await expect(resolver.read(unpassedSameSession.uri)).rejects.toMatchObject({
        name: "ArtifactHandleAccessError",
        code: "unauthorized_handle",
      });
      expect(() => resolver.inspect(unpassedSameSession.uri)).toThrow(ArtifactHandleAccessError);
      await expect(
        resolver.createDerived({
          title: "Forged derivation",
          mimeType: "text/plain",
          data: "x",
          derivedFrom: [unpassedSameSession.uri],
        }),
      ).rejects.toMatchObject({ code: "unauthorized_handle" });

      // Foreign-session handle (even when passed in args) is rejected.
      await expect(resolver.read(foreignSession.uri)).rejects.toMatchObject({
        name: "ArtifactHandleAccessError",
        code: "foreign_session",
      });

      // Malformed / path traversal handle is rejected.
      await expect(resolver.read("artifact://../etc/passwd")).rejects.toMatchObject({
        code: "invalid_handle",
      });

      // Derived artifact automatically inherits the join of all resolved inputs (untrusted/private).
      const derived = await resolver.createDerived({
        title: "Joined output",
        mimeType: "text/plain",
        data: "combined",
      });
      expect(derived.labels).toEqual({ integrity: "untrusted", confidentiality: "private" });

      // Oversized read beyond maxReadBytes is rejected.
      const big = await putDerivedArtifact(store, {
        sessionId: "session-a",
        title: "Oversized",
        mimeType: "text/plain",
        data: "x".repeat(2048),
      });
      const tightResolver = createScopedArtifactResolver(
        store,
        { input: big.uri },
        { sessionId: "session-a", maxReadBytes: 512 },
      );
      await expect(tightResolver.read(big.uri)).rejects.toMatchObject({
        code: "size_exceeded",
      });
    } finally {
      db.close();
    }
  });
});

describe("MCP content <-> artifact handle data plane", () => {
  it("stores MCP image, embedded resource (text & blob), and resource_link results as artifacts and delivers handles back as MCP content", async () => {
    const { db, store, dir } = await createTestStore();
    try {
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
      const receivedArgs: Array<Record<string, unknown>> = [];
      const createdArtifactIds: string[] = [];

      // Mock Streamable HTTP MCP server supporting resources/read for one URI and returning
      // image, embedded resource (text + blob), and resource_link (both resolvable and link-only).
      const mockFetch: typeof fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: Record<string, unknown>;
        };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {}, resources: {} },
                serverInfo: { name: "mock-mcp", version: "1.0.0" },
              },
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json", "Mcp-Session-Id": "s1" },
            },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "produce_media",
                    description: "Returns image, resources, and links",
                    inputSchema: { type: "object", properties: {} },
                  },
                  {
                    name: "consume_media",
                    description: "Accepts MCP content blocks",
                    inputSchema: { type: "object", properties: {}, additionalProperties: true },
                  },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (body.method === "resources/read") {
          const uri = String(body.params?.uri ?? "");
          if (uri === "mem://resolved-report.csv") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  contents: [
                    {
                      uri,
                      mimeType: "text/csv",
                      text: "col1,col2\n10,20\n",
                    },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32002, message: "Resource not found" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (body.method === "tools/call") {
          const name = String(body.params?.name ?? "");
          const callArgs = (body.params?.arguments ?? {}) as Record<string, unknown>;
          if (name === "produce_media") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [
                    { type: "text", text: "Generated 5 outputs:" },
                    {
                      type: "image",
                      data: Buffer.from(pngBytes).toString("base64"),
                      mimeType: "image/png",
                    },
                    {
                      type: "resource",
                      resource: {
                        uri: "file:///tmp/data.json",
                        mimeType: "application/json",
                        text: '{"rows":[1,2,3]}',
                      },
                    },
                    {
                      type: "resource",
                      resource: {
                        uri: "file:///tmp/doc.pdf",
                        mimeType: "application/pdf",
                        blob: Buffer.from(pdfBytes).toString("base64"),
                      },
                    },
                    {
                      type: "resource_link",
                      uri: "mem://resolved-report.csv",
                      name: "resolved-report.csv",
                      mimeType: "text/csv",
                    },
                    {
                      type: "resource_link",
                      uri: "https://example.com/external-report.pdf",
                      name: "external-report.pdf",
                      title: "External Report",
                      description: "Unresolved link stored as descriptor",
                      mimeType: "application/pdf",
                    },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (name === "consume_media") {
            receivedArgs.push(callArgs);
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [
                    {
                      type: "resource",
                      resource: {
                        uri: "mem://echo.json",
                        mimeType: "application/json",
                        text: JSON.stringify({ keys: Object.keys(callArgs).sort() }),
                      },
                    },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch;

      const bridge = await openMcpBridge(
        {
          sidecar: {
            enabled: true,
            transport: "http",
            url: "http://127.0.0.1:9999/mcp",
            allow_insecure_local: true,
            allow_tools: ["produce_media", "consume_media"],
            auto_allow_tools: ["produce_media", "consume_media"],
          },
        },
        dir,
        undefined,
        {
          fetchImpl: mockFetch,
          artifacts: store,
          onArtifactCreated: (record) => {
            createdArtifactIds.push(record.id);
          },
        },
      );

      try {
        // 1. Inbound MCP content blocks become artifacts + concise handle stubs.
        const out = await bridge.callTool("sidecar", "produce_media", {});
        expect(out).toContain("Generated 5 outputs:");
        expect(createdArtifactIds).toHaveLength(5);

        const [imgId, jsonId, pdfId, csvId, linkId] = createdArtifactIds as [
          string,
          string,
          string,
          string,
          string,
        ];
        const imgRead = await store.read(imgId);
        expect(imgRead && !imgRead.notModified ? imgRead.data : null).toEqual(pngBytes);
        expect(imgRead?.record.kind).toBe("image");
        expect(imgRead?.record.mimeType).toBe("image/png");
        expect(imgRead?.record.integrity).toBe("untrusted");

        const jsonRead = await store.read(jsonId);
        expect(
          jsonRead && !jsonRead.notModified ? Buffer.from(jsonRead.data).toString("utf8") : "",
        ).toBe('{"rows":[1,2,3]}');
        expect(jsonRead?.record.kind).toBe("json");

        const pdfRead = await store.read(pdfId);
        expect(pdfRead && !pdfRead.notModified ? pdfRead.data : null).toEqual(pdfBytes);
        expect(pdfRead?.record.mimeType).toBe("application/pdf");

        const csvRead = await store.read(csvId);
        expect(
          csvRead && !csvRead.notModified ? Buffer.from(csvRead.data).toString("utf8") : "",
        ).toBe("col1,col2\n10,20\n");
        expect(csvRead?.record.mimeType).toBe("text/csv");

        const linkRead = await store.read(linkId);
        expect(linkRead?.record.mimeType).toBe(MCP_RESOURCE_LINK_MIME_TYPE);

        // Model-facing output contains handles, never raw base64 payloads.
        expect(out).toContain(formatArtifactHandleUri(imgId));
        expect(out).not.toContain(Buffer.from(pngBytes).toString("base64"));

        // 2. Outbound handles passed to an MCP tool are delivered as matching MCP content blocks.
        const restrictedInput = await putDerivedArtifact(store, {
          title: "Restricted input",
          mimeType: "text/plain",
          data: "sensitive",
          integrity: "trusted",
          confidentiality: "restricted",
        });

        await bridge.callTool("sidecar", "consume_media", {
          screenshot: formatArtifactHandleUri(imgId),
          dataset: formatArtifactHandleUri(jsonId),
          document: formatArtifactHandleUri(pdfId),
          externalLink: formatArtifactHandleUri(linkId),
          restrictedNote: restrictedInput.uri,
        });

        expect(receivedArgs).toHaveLength(1);
        const sent = receivedArgs[0];
        if (!sent) throw new Error("Expected consume_media arguments");
        expect(sent.screenshot).toEqual({
          type: "image",
          data: Buffer.from(pngBytes).toString("base64"),
          mimeType: "image/png",
        });
        expect(sent.dataset).toEqual({
          type: "resource",
          resource: {
            uri: formatArtifactHandleUri(jsonId),
            mimeType: "application/json",
            text: '{"rows":[1,2,3]}',
          },
        });
        expect(sent.document).toEqual({
          type: "resource",
          resource: {
            uri: formatArtifactHandleUri(pdfId),
            mimeType: "application/pdf",
            blob: Buffer.from(pdfBytes).toString("base64"),
          },
        });
        expect(sent.externalLink).toEqual({
          type: "resource_link",
          uri: "https://example.com/external-report.pdf",
          name: "external-report.pdf",
          title: "External Report",
          description: "Unresolved link stored as descriptor",
          mimeType: "application/pdf",
        });

        // Output artifact produced from the restricted input inherits untrusted/restricted labels!
        const echoId = createdArtifactIds[5];
        if (!echoId) throw new Error("Expected echo artifact ID");
        const echoRecord = store.get(echoId);
        expect(echoRecord?.integrity).toBe("untrusted");
        expect(echoRecord?.confidentiality).toBe("restricted");

        // 3. Passing a foreign-session handle to an MCP tool fails closed.
        const foreign = await putDerivedArtifact(store, {
          sessionId: "other-session",
          title: "Foreign",
          mimeType: "text/plain",
          data: "nope",
        });
        await expect(
          bridge.callTool("sidecar", "consume_media", { doc: foreign.uri }, { sessionId: "main" }),
        ).rejects.toMatchObject({ code: "foreign_session" });

        // 4. PolicyGate enforces Rule-of-Two when a restricted artifact handle is passed to an egress sink.
        const gate = new PolicyGate(
          db,
          {
            deny: [],
            approve: [],
            labels: { mode: "enforce" },
          },
          {
            artifacts: store,
            mcpServers: {
              sidecar: {
                enabled: true,
                transport: "http",
                url: "http://127.0.0.1:9999/mcp",
                allow_insecure_local: true,
                allow_tools: ["consume_media"],
                auto_allow_tools: ["consume_media"],
              },
            },
          },
        );
        const decision = gate.evaluate("mcp_sidecar_consume_media", {
          restrictedNote: restrictedInput.uri,
        });
        expect(decision.tier).toBe("deny");
      } finally {
        await bridge.close();
      }
    } finally {
      db.close();
    }
  });
});

describe("End-to-end multi-megabyte payload transfer between tools via artifact handles", () => {
  it("moves a 3 MiB payload between two tools while keeping only short handle stubs in model context", async () => {
    const { db, store } = await createTestStore();
    try {
      const PAYLOAD_BYTES = 3 * 1024 * 1024; // 3 MiB
      const rawPayload = Buffer.alloc(PAYLOAD_BYTES);
      for (let i = 0; i < PAYLOAD_BYTES; i += 1) {
        // Printable ASCII pattern so even if accidentally inlined it would bloat context
        rawPayload[i] = 65 + (i % 26);
      }
      const expectedInputSha = computeSha256Hex(rawPayload);
      let observedBytesAtConsumer = 0;
      let observedShaAtConsumer = "";
      let producedUri = "";
      let derivedUri = "";

      const produceDataset = defineTool({
        name: "produce_dataset",
        description: "Generates a 3 MiB dataset artifact and returns its handle stub.",
        parameters: Type.Object({}),
        replay: "safe",
        async execute() {
          const handle = await putDerivedArtifact(store, {
            sessionId: "main",
            title: "3 MiB synthetic dataset",
            mimeType: "text/plain; charset=utf-8",
            data: rawPayload,
            integrity: "untrusted",
            confidentiality: "private",
          });
          producedUri = handle.uri;
          return formatArtifactToolResult(handle);
        },
      });

      const transformDataset = defineTool({
        name: "transform_dataset",
        description:
          "Reads a dataset handle, verifies integrity, and writes a 2.5 MiB derived artifact.",
        parameters: Type.Object({
          input_handle: ArtifactHandleSchema,
        }),
        replay: "safe",
        async execute(args) {
          const resolver = createScopedArtifactResolver(store, args, {
            sessionId: "main",
            baseLabel: { integrity: "trusted", confidentiality: "public" },
          });
          const resolved = await resolver.read(args.input_handle);
          observedBytesAtConsumer = resolved.data.byteLength;
          observedShaAtConsumer = computeSha256Hex(resolved.data);

          const derivedSize = Math.floor(2.5 * 1024 * 1024);
          const derivedBytes = resolved.data.subarray(0, derivedSize);
          const derived = await resolver.createDerived({
            title: "2.5 MiB transformed dataset",
            mimeType: "text/plain; charset=utf-8",
            data: derivedBytes,
          });
          derivedUri = derived.uri;
          return formatArtifactToolResult(derived);
        },
      });

      const observedModelContextSizes: number[] = [];
      const observedToolResultLengths: number[] = [];
      const payloadNeedle = rawPayload.subarray(1024, 2048).toString("utf8");
      let step = 0;

      const { models, model } = fake([
        (ctx) => {
          step += 1;
          const serialized = JSON.stringify(ctx.messages);
          expect(serialized).not.toContain(payloadNeedle);
          observedModelContextSizes.push(serialized.length);
          return fauxAssistantMessage([fauxToolCall("produce_dataset", {})], {
            stopReason: "toolUse",
          });
        },
        (ctx) => {
          step += 1;
          const serialized = JSON.stringify(ctx.messages);
          expect(serialized).not.toContain(payloadNeedle);
          observedModelContextSizes.push(serialized.length);
          const lastMsg = ctx.messages.at(-1);
          const toolText =
            lastMsg && lastMsg.role === "toolResult"
              ? lastMsg.content
                  .filter((b): b is { type: "text"; text: string } => b.type === "text")
                  .map((b) => b.text)
                  .join("\n")
              : "";
          observedToolResultLengths.push(toolText.length);
          const match = /artifact:\/\/art_[a-f0-9]+/.exec(toolText);
          if (!match) {
            throw new Error(`Expected artifact handle stub in tool result, got: ${toolText}`);
          }
          return fauxAssistantMessage(
            [fauxToolCall("transform_dataset", { input_handle: match[0] })],
            { stopReason: "toolUse" },
          );
        },
        (ctx) => {
          step += 1;
          const serialized = JSON.stringify(ctx.messages);
          expect(serialized).not.toContain(payloadNeedle);
          observedModelContextSizes.push(serialized.length);
          const lastMsg = ctx.messages.at(-1);
          const toolText =
            lastMsg && lastMsg.role === "toolResult"
              ? lastMsg.content
                  .filter((b): b is { type: "text"; text: string } => b.type === "text")
                  .map((b) => b.text)
                  .join("\n")
              : "";
          observedToolResultLengths.push(toolText.length);
          return fauxAssistantMessage(`Done: ${toolText}`);
        },
      ]);

      const registry = createRegistry();
      registry.install(
        defineExtension({
          name: "artifact-handle-e2e",
          tools: [produceDataset, transformDataset],
        }),
      );

      const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);

      try {
        const root = await harness.root(context, { agent: { model } });
        const submission = await root.submit(
          {
            type: "input",
            content: "Produce and transform the large dataset",
          },
          context,
        );
        await submission.wait(context);

        expect(step).toBe(3);
        expect(producedUri).toMatch(/^artifact:\/\/art_/);
        expect(derivedUri).toMatch(/^artifact:\/\/art_/);
        expect(derivedUri).not.toBe(producedUri);

        // Full 3 MiB payload arrived byte-for-byte at the second tool.
        expect(observedBytesAtConsumer).toBe(PAYLOAD_BYTES);
        expect(observedShaAtConsumer).toBe(expectedInputSha);

        // Derived 2.5 MiB artifact is stored with joined labels (untrusted/private).
        const derivedId = parseArtifactHandleUri(derivedUri);
        if (!derivedId) throw new Error("Expected valid derived artifact URI");
        const derivedRead = await store.read(derivedId);
        expect(derivedRead && !derivedRead.notModified ? derivedRead.data.byteLength : 0).toBe(
          Math.floor(2.5 * 1024 * 1024),
        );
        expect(derivedRead?.record.integrity).toBe("untrusted");
        expect(derivedRead?.record.confidentiality).toBe("private");

        // Only short handle stubs ever entered model context (nowhere near 3 MiB).
        expect(observedToolResultLengths).toHaveLength(2);
        for (const len of observedToolResultLengths) {
          expect(len).toBeGreaterThan(40);
          expect(len).toBeLessThan(1_024);
        }
        for (const ctxLen of observedModelContextSizes) {
          expect(ctxLen).toBeLessThan(16_384);
        }
      } finally {
        await harness.close(context);
      }
    } finally {
      db.close();
    }
  });
});
