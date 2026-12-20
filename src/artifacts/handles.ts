import { Type } from "@earendil-works/pi-ai";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { type ArtifactKind, DEFAULT_SESSION_ID } from "../events/types.ts";
import {
  type ConfidentialityLabel,
  type ContentLabel,
  type IntegrityLabel,
  joinContentLabel,
} from "../policy/labels.ts";
import {
  type ArtifactRecord,
  type ArtifactStore,
  DEFAULT_MAX_ARTIFACT_BYTES,
  truncateUtf8Bytes,
} from "./store.ts";

export const ARTIFACT_HANDLE_PREFIX = "artifact://";
export const MAX_HANDLE_STUB_PREVIEW_BYTES = 512;

const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_WALK_DEPTH = 16;

export type ArtifactHandleUri = `artifact://${string}`;

export interface ArtifactHandle {
  readonly uri: ArtifactHandleUri;
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly etag: string;
  readonly labels: ContentLabel;
  readonly preview: string | null;
}

export interface ArtifactHandleDetails {
  readonly [key: string]: string | number | null | { readonly [key: string]: string };
  readonly uri: string;
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly etag: string;
  readonly labels: {
    readonly integrity: string;
    readonly confidentiality: string;
  };
  readonly preview: string | null;
}

/** TypeBox schema for a typed `artifact://<id>` handle argument. */
export const ArtifactHandleSchema = Type.String({
  pattern: "^artifact://[A-Za-z0-9_-]{1,64}$",
  description: "Typed artifact handle URI (artifact://<id>)",
});

export type ArtifactHandleErrorCode =
  | "invalid_handle"
  | "unauthorized_handle"
  | "foreign_session"
  | "not_found"
  | "size_exceeded";

export class ArtifactHandleAccessError extends Error {
  readonly code: ArtifactHandleErrorCode;

  constructor(code: ArtifactHandleErrorCode, message: string) {
    super(message);
    this.name = "ArtifactHandleAccessError";
    this.code = code;
  }
}

export function formatArtifactHandleUri(id: string): ArtifactHandleUri {
  if (!SAFE_ARTIFACT_ID_RE.test(id)) {
    throw new ArtifactHandleAccessError(
      "invalid_handle",
      `Invalid artifact ID "${id}": must match ${SAFE_ARTIFACT_ID_RE.source}`,
    );
  }
  return `${ARTIFACT_HANDLE_PREFIX}${id}`;
}

export function parseArtifactHandleUri(value: string): string | null {
  if (!value.startsWith(ARTIFACT_HANDLE_PREFIX)) return null;
  const id = value.slice(ARTIFACT_HANDLE_PREFIX.length);
  if (!SAFE_ARTIFACT_ID_RE.test(id)) return null;
  return id;
}

export function isArtifactHandleUri(value: unknown): value is ArtifactHandleUri {
  return typeof value === "string" && parseArtifactHandleUri(value) !== null;
}

/**
 * Recursively extracts all unique, valid `artifact://<id>` handle URIs present
 * in a tool's argument value (exact string values, nested objects, and arrays).
 */
export function extractArtifactHandleUris(value: unknown): ArtifactHandleUri[] {
  const found = new Set<ArtifactHandleUri>();
  const seen = new Set<object>();

  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || node == null) return;
    if (typeof node === "string") {
      if (isArtifactHandleUri(node)) {
        found.add(node);
      }
      return;
    }
    if (typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1);
      }
      return;
    }

    for (const val of Object.values(node as Record<string, unknown>)) {
      walk(val, depth + 1);
    }
  };

  walk(value, 0);
  return [...found];
}

function normalizeMimeType(mimeType: string): string {
  return (mimeType.split(";")[0] ?? "").trim().toLowerCase();
}

export function isTextMimeType(mimeType: string): boolean {
  const base = normalizeMimeType(mimeType);
  if (!base) return false;
  if (base.startsWith("text/")) return true;
  if (
    base === "application/json" ||
    base === "application/xml" ||
    base === "application/javascript" ||
    base === "application/x-yaml" ||
    base === "application/yaml" ||
    base === "image/svg+xml"
  ) {
    return true;
  }
  return base.endsWith("+json") || base.endsWith("+xml");
}

export function inferArtifactKindFromMimeType(mimeType: string): ArtifactKind {
  const base = normalizeMimeType(mimeType);
  if (base === "image/svg+xml") return "svg";
  if (base.startsWith("image/")) return "image";
  if (base === "application/json" || base.endsWith("+json")) return "json";
  if (base === "text/markdown" || base === "text/x-markdown") return "markdown";
  if (base === "text/html") return "html";
  if (base === "text/x-diff" || base === "text/x-patch") return "diff";
  return "text";
}

export function artifactRecordToHandle(
  record: ArtifactRecord,
  maxPreviewBytes = MAX_HANDLE_STUB_PREVIEW_BYTES,
): ArtifactHandle {
  const preview =
    record.inlinePreview !== null ? truncateUtf8Bytes(record.inlinePreview, maxPreviewBytes) : null;
  return {
    uri: formatArtifactHandleUri(record.id),
    id: record.id,
    kind: record.kind,
    title: record.title,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    etag: record.etag,
    labels: {
      integrity: record.integrity,
      confidentiality: record.confidentiality,
    },
    preview,
  };
}

export function toArtifactHandleDetails(handle: ArtifactHandle): ArtifactHandleDetails {
  return {
    uri: handle.uri,
    id: handle.id,
    kind: handle.kind,
    title: handle.title,
    mimeType: handle.mimeType,
    sizeBytes: handle.sizeBytes,
    etag: handle.etag,
    labels: {
      integrity: handle.labels.integrity,
      confidentiality: handle.labels.confidentiality,
    },
    preview: handle.preview,
  };
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * Formats a short, model-facing typed stub for an artifact handle (kind, MIME type,
 * byte size, labels, title, and a strictly bounded preview) so payloads never enter
 * model context.
 */
export function formatArtifactHandleStub(
  handle: ArtifactHandle,
  options: { readonly maxPreviewBytes?: number } = {},
): string {
  const maxPreview = options.maxPreviewBytes ?? MAX_HANDLE_STUB_PREVIEW_BYTES;
  const safeTitle = truncateUtf8Bytes(handle.title.replace(/\s+/g, " ").trim(), 120);
  const header =
    `[${handle.uri} | kind=${handle.kind} | mime=${handle.mimeType}` +
    ` | size=${formatByteSize(handle.sizeBytes)} (${handle.sizeBytes} bytes)` +
    ` | labels=${handle.labels.integrity}/${handle.labels.confidentiality}` +
    (safeTitle ? ` | title="${safeTitle}"` : "") +
    "]";
  if (!handle.preview) return header;
  const boundedPreview = truncateUtf8Bytes(handle.preview, maxPreview);
  if (!boundedPreview) return header;
  return `${header}\nPreview: ${boundedPreview}`;
}

export function formatArtifactToolResult(
  handle: ArtifactHandle,
  options: { readonly prefix?: string; readonly maxPreviewBytes?: number } = {},
): ToolExecutionResult<{ readonly artifactHandle: ArtifactHandleDetails }> {
  const stub = formatArtifactHandleStub(handle, { maxPreviewBytes: options.maxPreviewBytes });
  const text = options.prefix ? `${options.prefix}\n${stub}` : stub;
  return {
    content: [{ type: "text", text }],
    details: { artifactHandle: toArtifactHandleDetails(handle) },
  };
}

export type LabelSource = ArtifactHandle | ArtifactRecord | ContentLabel;

function extractContentLabel(source: LabelSource): ContentLabel {
  if ("labels" in source) {
    return source.labels;
  }
  return {
    integrity: source.integrity,
    confidentiality: source.confidentiality,
  };
}

/**
 * Computes the lattice join of one or more label sources. Returns `defaultLabel`
 * (`trusted`/`private`) only when no sources are supplied.
 */
export function joinArtifactLabels(
  sources: readonly LabelSource[],
  defaultLabel: ContentLabel = { integrity: "trusted", confidentiality: "private" },
): ContentLabel {
  if (sources.length === 0) return defaultLabel;
  let joined: ContentLabel = { integrity: "trusted", confidentiality: "public" };
  for (const source of sources) {
    joined = joinContentLabel(joined, extractContentLabel(source));
  }
  return joined;
}

export interface PutDerivedArtifactInput {
  readonly sessionId?: string;
  readonly kind?: ArtifactKind;
  readonly title: string;
  readonly mimeType: string;
  readonly data: Uint8Array | string;
  readonly inlinePreview?: string | null;
  readonly derivedFrom?: readonly LabelSource[];
  readonly labels?: Partial<ContentLabel>;
  readonly integrity?: IntegrityLabel;
  readonly confidentiality?: ConfidentialityLabel;
  readonly ttlMs?: number;
}

function buildAutoPreview(
  data: Uint8Array | string,
  mimeType: string,
  explicit: string | null | undefined,
): string | null {
  if (explicit !== undefined) {
    return explicit === null ? null : truncateUtf8Bytes(explicit, MAX_HANDLE_STUB_PREVIEW_BYTES);
  }
  if (!isTextMimeType(mimeType)) return null;
  if (typeof data === "string") {
    return truncateUtf8Bytes(data, MAX_HANDLE_STUB_PREVIEW_BYTES);
  }
  // Decode only a bounded prefix so multi-megabyte buffers are never decoded in full for a preview.
  const slice = data.subarray(0, MAX_HANDLE_STUB_PREVIEW_BYTES * 2);
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(slice);
  return truncateUtf8Bytes(decoded, MAX_HANDLE_STUB_PREVIEW_BYTES);
}

/**
 * Persists a new artifact whose information-flow labels are the monotone join of
 * all `derivedFrom` inputs and any explicit label overrides.
 */
export async function putDerivedArtifact(
  store: ArtifactStore,
  input: PutDerivedArtifactInput,
): Promise<ArtifactHandle> {
  const sources: LabelSource[] = [...(input.derivedFrom ?? [])];
  const explicitIntegrity = input.integrity ?? input.labels?.integrity;
  const explicitConfidentiality = input.confidentiality ?? input.labels?.confidentiality;
  const hasDerivedFrom = (input.derivedFrom?.length ?? 0) > 0;
  if (explicitIntegrity !== undefined || explicitConfidentiality !== undefined) {
    sources.push({
      integrity: explicitIntegrity ?? "trusted",
      confidentiality: explicitConfidentiality ?? (hasDerivedFrom ? "public" : "private"),
    });
  }
  const labels = joinArtifactLabels(sources);
  const record = await store.put({
    sessionId: input.sessionId ?? DEFAULT_SESSION_ID,
    kind: input.kind ?? inferArtifactKindFromMimeType(input.mimeType),
    title: input.title,
    mimeType: input.mimeType,
    data: input.data,
    inlinePreview: buildAutoPreview(input.data, input.mimeType, input.inlinePreview),
    integrity: labels.integrity,
    confidentiality: labels.confidentiality,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
  });
  return artifactRecordToHandle(record);
}

export interface ResolvedArtifact {
  readonly handle: ArtifactHandle;
  readonly data: Uint8Array;
}

export interface ResolvedTextArtifact {
  readonly handle: ArtifactHandle;
  readonly text: string;
}

export interface CreateDerivedArtifactInput {
  readonly sessionId?: string;
  readonly kind?: ArtifactKind;
  readonly title: string;
  readonly mimeType: string;
  readonly data: Uint8Array | string;
  readonly inlinePreview?: string | null;
  /** Optional explicit input handles (URIs are verified through this resolver). */
  readonly derivedFrom?: readonly (ArtifactHandleUri | LabelSource)[];
  readonly labels?: Partial<ContentLabel>;
  readonly integrity?: IntegrityLabel;
  readonly confidentiality?: ConfidentialityLabel;
  readonly ttlMs?: number;
}

export interface ScopedArtifactResolverOptions {
  /** When set, rejects handles belonging to any other session as foreign. */
  readonly sessionId?: string;
  /** Maximum bytes a single read may return (default: DEFAULT_MAX_ARTIFACT_BYTES). */
  readonly maxReadBytes?: number;
  /** Optional base label (e.g. tool label) joined into derived artifacts. */
  readonly baseLabel?: ContentLabel;
}

export interface ScopedArtifactResolver {
  /** All valid `artifact://<id>` handles passed in the tool's arguments. */
  readonly allowedHandles: readonly ArtifactHandleUri[];
  /** Returns true iff `uri` is a valid handle passed in the tool's arguments. */
  has(uri: string): boolean;
  /** Resolves metadata for an authorized handle and records its label. */
  inspect(uri: string): ArtifactHandle;
  /** Reads bounded bytes for an authorized handle and records its label. */
  read(uri: string, options?: { readonly maxBytes?: number }): Promise<ResolvedArtifact>;
  /** Reads bounded UTF-8 text for an authorized handle and records its label. */
  readText(uri: string, options?: { readonly maxBytes?: number }): Promise<ResolvedTextArtifact>;
  /**
   * Stores a derived artifact whose labels are the monotone join of `baseLabel`,
   * every handle resolved through this resolver, and any explicit `derivedFrom`/label inputs.
   */
  createDerived(input: CreateDerivedArtifactInput): Promise<ArtifactHandle>;
  /** Returns the joined label of all handles resolved so far, or `null` if none were resolved. */
  getJoinedLabel(): ContentLabel | null;
}

/**
 * Creates a per-invocation capability-scoped artifact resolver. A tool can resolve
 * ONLY `artifact://<id>` handles that were explicitly passed in `args` (and match
 * `options.sessionId` when set); guessed or foreign handles are rejected.
 */
export function createScopedArtifactResolver(
  store: ArtifactStore,
  args: unknown,
  options: ScopedArtifactResolverOptions = {},
): ScopedArtifactResolver {
  const allowedHandles = extractArtifactHandleUris(args);
  const allowedIds = new Set<string>();
  for (const uri of allowedHandles) {
    const id = parseArtifactHandleUri(uri);
    if (id) allowedIds.add(id);
  }

  const maxReadBytes = Math.max(1, Math.floor(options.maxReadBytes ?? DEFAULT_MAX_ARTIFACT_BYTES));
  const sessionId = options.sessionId?.trim() || undefined;
  const resolvedLabels: ContentLabel[] = [];

  const authorizeId = (uri: string): string => {
    const id = parseArtifactHandleUri(uri);
    if (!id) {
      throw new ArtifactHandleAccessError(
        "invalid_handle",
        `Invalid artifact handle URI: "${uri}"`,
      );
    }
    if (!allowedIds.has(id)) {
      throw new ArtifactHandleAccessError(
        "unauthorized_handle",
        `Artifact handle "${uri}" was not passed in tool arguments`,
      );
    }
    return id;
  };

  const assertSession = (record: ArtifactRecord, uri: string): void => {
    if (sessionId && record.sessionId !== sessionId) {
      throw new ArtifactHandleAccessError(
        "foreign_session",
        `Artifact handle "${uri}" belongs to a different session`,
      );
    }
  };

  const inspect = (uri: string): ArtifactHandle => {
    const id = authorizeId(uri);
    const record = store.get(id);
    if (!record) {
      throw new ArtifactHandleAccessError(
        "not_found",
        `Artifact handle "${uri}" not found or expired`,
      );
    }
    assertSession(record, uri);
    const handle = artifactRecordToHandle(record);
    resolvedLabels.push(handle.labels);
    return handle;
  };

  const read = async (
    uri: string,
    readOptions: { readonly maxBytes?: number } = {},
  ): Promise<ResolvedArtifact> => {
    const id = authorizeId(uri);
    const res = await store.read(id);
    if (!res || res.notModified) {
      throw new ArtifactHandleAccessError(
        "not_found",
        `Artifact handle "${uri}" not found or expired`,
      );
    }
    assertSession(res.record, uri);
    const limit = Math.min(
      maxReadBytes,
      readOptions.maxBytes !== undefined
        ? Math.max(1, Math.floor(readOptions.maxBytes))
        : maxReadBytes,
    );
    if (res.data.byteLength > limit) {
      throw new ArtifactHandleAccessError(
        "size_exceeded",
        `Artifact handle "${uri}" exceeds read limit (${res.data.byteLength} > ${limit} bytes)`,
      );
    }
    const handle = artifactRecordToHandle(res.record);
    resolvedLabels.push(handle.labels);
    return { handle, data: res.data };
  };

  const readText = async (
    uri: string,
    readOptions: { readonly maxBytes?: number } = {},
  ): Promise<ResolvedTextArtifact> => {
    const resolved = await read(uri, readOptions);
    return {
      handle: resolved.handle,
      text: new TextDecoder("utf-8").decode(resolved.data),
    };
  };

  const createDerived = async (input: CreateDerivedArtifactInput): Promise<ArtifactHandle> => {
    const sources: LabelSource[] = [];
    if (options.baseLabel) {
      sources.push(options.baseLabel);
    }
    for (const label of resolvedLabels) {
      sources.push(label);
    }
    if (input.derivedFrom) {
      for (const item of input.derivedFrom) {
        if (typeof item === "string") {
          sources.push(inspect(item));
        } else {
          sources.push(item);
        }
      }
    }
    return putDerivedArtifact(store, {
      sessionId: input.sessionId ?? sessionId ?? DEFAULT_SESSION_ID,
      kind: input.kind,
      title: input.title,
      mimeType: input.mimeType,
      data: input.data,
      inlinePreview: input.inlinePreview,
      derivedFrom: sources,
      labels: input.labels,
      integrity: input.integrity,
      confidentiality: input.confidentiality,
      ttlMs: input.ttlMs,
    });
  };

  const getJoinedLabel = (): ContentLabel | null => {
    if (resolvedLabels.length === 0) return null;
    return joinArtifactLabels(resolvedLabels);
  };

  return {
    allowedHandles,
    has(uri: string): boolean {
      const id = parseArtifactHandleUri(uri);
      return id !== null && allowedIds.has(id);
    },
    inspect,
    read,
    readText,
    createDerived,
    getJoinedLabel,
  };
}
