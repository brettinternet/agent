import { type ContentLabel, joinContentLabel } from "../policy/labels.ts";
import {
  type ArtifactHandle,
  artifactRecordToHandle,
  formatArtifactHandleStub,
  inferArtifactKindFromMimeType,
  isArtifactHandleUri,
  isTextMimeType,
  MAX_HANDLE_STUB_PREVIEW_BYTES,
  type ScopedArtifactResolver,
} from "./handles.ts";
import { type ArtifactRecord, type ArtifactStore, truncateUtf8Bytes } from "./store.ts";

export const MCP_RESOURCE_LINK_MIME_TYPE = "application/vnd.mcp.resource-link+json";

const MAX_EXPAND_DEPTH = 16;
const DEFAULT_MAX_TEXT_CHARS = 16_000;

export interface McpTextContentBlock {
  readonly type: "text";
  readonly text: string;
}

export interface McpImageContentBlock {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

export interface McpEmbeddedResourceBlock {
  readonly type: "resource";
  readonly resource: {
    readonly uri: string;
    readonly mimeType?: string;
    readonly text?: string;
    readonly blob?: string;
    readonly name?: string;
  };
}

export interface McpResourceLinkBlock {
  readonly type: "resource_link";
  readonly uri: string;
  readonly name?: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
}

export type McpContentBlock =
  | McpTextContentBlock
  | McpImageContentBlock
  | McpEmbeddedResourceBlock
  | McpResourceLinkBlock
  | { readonly type?: string; readonly [key: string]: unknown };

export interface McpRawToolResult {
  readonly content?: readonly McpContentBlock[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface McpReadResourceResult {
  readonly contents?: ReadonlyArray<{
    readonly uri?: string;
    readonly mimeType?: string;
    readonly text?: string;
    readonly blob?: string;
  }>;
}

export type McpArtifactContentBlock =
  | McpImageContentBlock
  | McpEmbeddedResourceBlock
  | McpResourceLinkBlock;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Converts a resolved artifact handle and its bytes into the matching MCP content block:
 * - `resource_link` descriptor artifacts -> `{ type: "resource_link", ... }`
 * - `image/*` artifacts -> `{ type: "image", data, mimeType }`
 * - Text MIME types -> `{ type: "resource", resource: { uri, mimeType, text } }`
 * - Binary MIME types -> `{ type: "resource", resource: { uri, mimeType, blob } }`
 */
export function artifactToMcpContent(
  handle: ArtifactHandle,
  data: Uint8Array,
): McpArtifactContentBlock {
  const baseMime = (handle.mimeType.split(";")[0] ?? "").trim().toLowerCase();

  if (baseMime === MCP_RESOURCE_LINK_MIME_TYPE) {
    try {
      const parsed = JSON.parse(new TextDecoder("utf-8").decode(data)) as unknown;
      if (
        isPlainRecord(parsed) &&
        parsed.type === "resource_link" &&
        typeof parsed.uri === "string" &&
        parsed.uri.length > 0
      ) {
        return {
          type: "resource_link",
          uri: parsed.uri,
          ...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
          ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
          ...(typeof parsed.description === "string" ? { description: parsed.description } : {}),
          ...(typeof parsed.mimeType === "string" ? { mimeType: parsed.mimeType } : {}),
          ...(typeof parsed.size === "number" ? { size: parsed.size } : {}),
        };
      }
    } catch {
      // Fall through to embedded resource if descriptor JSON is malformed.
    }
  }

  if (baseMime.startsWith("image/")) {
    return {
      type: "image",
      data: Buffer.from(data).toString("base64"),
      mimeType: handle.mimeType,
    };
  }

  if (isTextMimeType(handle.mimeType)) {
    return {
      type: "resource",
      resource: {
        uri: handle.uri,
        mimeType: handle.mimeType,
        text: new TextDecoder("utf-8").decode(data),
      },
    };
  }

  return {
    type: "resource",
    resource: {
      uri: handle.uri,
      mimeType: handle.mimeType,
      blob: Buffer.from(data).toString("base64"),
    },
  };
}

/**
 * Recursively expands any `artifact://<id>` handles passed inside MCP tool arguments
 * into matching MCP content blocks, using the invocation's capability-scoped resolver.
 * Never mutates the input object.
 */
export async function expandArtifactHandlesForMcpArgs(
  args: Record<string, unknown>,
  resolver: ScopedArtifactResolver,
): Promise<Record<string, unknown>> {
  if (resolver.allowedHandles.length === 0) return args;

  const transform = async (node: unknown, depth: number): Promise<unknown> => {
    if (depth > MAX_EXPAND_DEPTH || node == null) return node;
    if (typeof node === "string") {
      if (!isArtifactHandleUri(node)) return node;
      const { handle, data } = await resolver.read(node);
      return artifactToMcpContent(handle, data);
    }
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const item of node) {
        out.push(await transform(item, depth + 1));
      }
      return out;
    }
    if (isPlainRecord(node)) {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node)) {
        out[key] = await transform(val, depth + 1);
      }
      return out;
    }
    return node;
  };

  return (await transform(args, 0)) as Record<string, unknown>;
}

export interface IngestMcpToolResultOptions {
  readonly artifacts: ArtifactStore;
  readonly sessionId: string;
  readonly baseLabel: ContentLabel;
  readonly inputLabel?: ContentLabel | null;
  readonly readResource?: (uri: string) => Promise<McpReadResourceResult | null>;
  readonly onArtifactCreated?: (record: ArtifactRecord, sessionId: string) => void;
  readonly maxTextChars?: number;
  /**
   * When true (used for untrusted browser sidecar responses), non-empty text blocks are
   * persisted as `text/plain; charset=utf-8` artifact handles instead of returned inline.
   */
  readonly persistTextAsArtifact?: boolean;
}

export interface IngestMcpToolResultOutput {
  readonly text: string;
  readonly handles: readonly ArtifactHandle[];
}

function titleFromUri(uri: string, fallback: string): string {
  const trimmed = uri.trim();
  if (!trimmed) return fallback;
  const lastSlash = trimmed.lastIndexOf("/");
  const tail = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  return tail || trimmed;
}

function buildResourceLinkPreview(block: McpResourceLinkBlock): string {
  const parts: string[] = [];
  if (block.title) parts.push(block.title);
  else if (block.name) parts.push(block.name);
  parts.push(block.uri);
  if (block.description) parts.push(block.description);
  return truncateUtf8Bytes(parts.join(" — "), MAX_HANDLE_STUB_PREVIEW_BYTES);
}

/**
 * Ingests an MCP `tools/call` result into the artifact-as-handle data plane:
 * - `image`, embedded `resource` (`text` or `blob`), and `resource_link` blocks are
 *   persisted in `ArtifactStore` with the join of `baseLabel` and `inputLabel`.
 * - Each persisted artifact is replaced in the model-facing output by a short typed
 *   handle stub (`artifact://<id>`).
 */
export async function ingestMcpToolResult(
  toolName: string,
  result: McpRawToolResult | undefined,
  options: IngestMcpToolResultOptions,
): Promise<IngestMcpToolResultOutput> {
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const effectiveLabel = options.inputLabel
    ? joinContentLabel(options.baseLabel, options.inputLabel)
    : options.baseLabel;

  if (result?.isError) {
    const errorParts: string[] = [];
    if (Array.isArray(result.content)) {
      for (const block of result.content) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          errorParts.push(block.text);
        }
      }
    }
    const errText = errorParts.join("\n").slice(0, maxTextChars);
    throw new Error(errText || `MCP tool ${toolName} failed`);
  }

  const textParts: string[] = [];
  const stubParts: string[] = [];
  const handles: ArtifactHandle[] = [];

  const persist = async (input: {
    title: string;
    mimeType: string;
    data: Uint8Array;
    inlinePreview: string | null;
  }): Promise<void> => {
    const record = await options.artifacts.put({
      sessionId: options.sessionId,
      kind: inferArtifactKindFromMimeType(input.mimeType),
      title: input.title,
      mimeType: input.mimeType,
      data: input.data,
      inlinePreview: input.inlinePreview,
      integrity: effectiveLabel.integrity,
      confidentiality: effectiveLabel.confidentiality,
    });
    options.onArtifactCreated?.(record, options.sessionId);
    const handle = artifactRecordToHandle(record);
    handles.push(handle);
    stubParts.push(formatArtifactHandleStub(handle));
  };

  if (Array.isArray(result?.content)) {
    let textIdx = 0;
    let imageIdx = 0;
    let resourceIdx = 0;

    for (const block of result.content) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "text" && typeof block.text === "string") {
        if (block.text.length > 0) {
          if (options.persistTextAsArtifact) {
            textIdx += 1;
            const bytes = new Uint8Array(Buffer.from(block.text, "utf8"));
            await persist({
              title: `MCP extract ${textIdx} (${toolName})`,
              mimeType: "text/plain; charset=utf-8",
              data: bytes,
              inlinePreview: truncateUtf8Bytes(block.text, MAX_HANDLE_STUB_PREVIEW_BYTES),
            });
          } else {
            textParts.push(block.text);
          }
        }
        continue;
      }

      if (block.type === "image" && typeof block.data === "string") {
        imageIdx += 1;
        const mimeType =
          typeof block.mimeType === "string" && block.mimeType.trim()
            ? block.mimeType.trim()
            : "image/png";
        const bytes = new Uint8Array(Buffer.from(block.data, "base64"));
        await persist({
          title: `MCP image ${imageIdx} (${toolName})`,
          mimeType,
          data: bytes,
          inlinePreview: null,
        });
        continue;
      }

      if (block.type === "resource" && isPlainRecord(block.resource)) {
        resourceIdx += 1;
        const res = block.resource as McpEmbeddedResourceBlock["resource"];
        const uri = typeof res.uri === "string" ? res.uri : "";
        const hasBlob = typeof res.blob === "string";
        const hasText = typeof res.text === "string";
        if (!hasBlob && !hasText) continue;

        const mimeType =
          typeof res.mimeType === "string" && res.mimeType.trim()
            ? res.mimeType.trim()
            : hasBlob
              ? "application/octet-stream"
              : "text/plain; charset=utf-8";
        const bytes = hasBlob
          ? new Uint8Array(Buffer.from(res.blob as string, "base64"))
          : new Uint8Array(Buffer.from(res.text as string, "utf8"));
        const inlinePreview = hasText
          ? truncateUtf8Bytes(res.text as string, MAX_HANDLE_STUB_PREVIEW_BYTES)
          : null;
        const title =
          (typeof res.name === "string" && res.name.trim()) ||
          titleFromUri(uri, `MCP resource ${resourceIdx} (${toolName})`);
        await persist({ title, mimeType, data: bytes, inlinePreview });
        continue;
      }

      if (block.type === "resource_link" && typeof block.uri === "string" && block.uri.trim()) {
        resourceIdx += 1;
        const link = block as McpResourceLinkBlock;
        const title =
          (typeof link.title === "string" && link.title.trim()) ||
          (typeof link.name === "string" && link.name.trim()) ||
          titleFromUri(link.uri, `MCP resource link ${resourceIdx} (${toolName})`);

        let resolvedFromServer = false;
        if (options.readResource) {
          try {
            const readRes = await options.readResource(link.uri);
            const first = Array.isArray(readRes?.contents) ? readRes.contents[0] : undefined;
            if (first && (typeof first.blob === "string" || typeof first.text === "string")) {
              const hasBlob = typeof first.blob === "string";
              const mimeType =
                (typeof first.mimeType === "string" && first.mimeType.trim()) ||
                (typeof link.mimeType === "string" && link.mimeType.trim()) ||
                (hasBlob ? "application/octet-stream" : "text/plain; charset=utf-8");
              const bytes = hasBlob
                ? new Uint8Array(Buffer.from(first.blob as string, "base64"))
                : new Uint8Array(Buffer.from(first.text as string, "utf8"));
              const inlinePreview =
                typeof first.text === "string"
                  ? truncateUtf8Bytes(first.text, MAX_HANDLE_STUB_PREVIEW_BYTES)
                  : null;
              await persist({ title, mimeType, data: bytes, inlinePreview });
              resolvedFromServer = true;
            }
          } catch {
            // Fall back to storing the resource_link descriptor itself.
          }
        }

        if (!resolvedFromServer) {
          const descriptor: McpResourceLinkBlock = {
            type: "resource_link",
            uri: link.uri,
            ...(typeof link.name === "string" ? { name: link.name } : {}),
            ...(typeof link.title === "string" ? { title: link.title } : {}),
            ...(typeof link.description === "string" ? { description: link.description } : {}),
            ...(typeof link.mimeType === "string" ? { mimeType: link.mimeType } : {}),
            ...(typeof link.size === "number" ? { size: link.size } : {}),
          };
          const jsonBytes = new Uint8Array(Buffer.from(JSON.stringify(descriptor), "utf8"));
          await persist({
            title,
            mimeType: MCP_RESOURCE_LINK_MIME_TYPE,
            data: jsonBytes,
            inlinePreview: buildResourceLinkPreview(descriptor),
          });
        }
      }
    }
  }

  if (textParts.length === 0 && stubParts.length === 0 && result?.structuredContent !== undefined) {
    textParts.push(JSON.stringify(result.structuredContent));
  }

  const combinedStubs = stubParts.join("\n");
  const textBudget =
    combinedStubs.length > 0 ? Math.max(0, maxTextChars - combinedStubs.length - 1) : maxTextChars;
  const boundedText = textParts.join("\n").slice(0, textBudget);
  const combined = [boundedText, combinedStubs].filter((s) => s.length > 0).join("\n");
  return {
    text: combined || "{}",
    handles,
  };
}
