import { problemResponse } from "@unharness/protocol/server";
import { type ArtifactReadResult, formatHttpEtag } from "../../artifacts/store.ts";

export const ARTIFACT_CACHE_CONTROL = "private, max-age=3600, must-revalidate";

export interface UnharnessArtifactsDeps {
  readonly readArtifact: (
    artifactId: string,
    options?: { ifNoneMatch?: string | null },
  ) => Promise<ArtifactReadResult | null>;
}

export async function handleArtifactRequest(
  deps: UnharnessArtifactsDeps,
  request: Request,
  artifactId: string,
): Promise<Response> {
  let result: ArtifactReadResult | null;
  try {
    result = await deps.readArtifact(artifactId, {
      ifNoneMatch: request.headers.get("if-none-match"),
    });
  } catch {
    return problemResponse(404, "not_found", {
      detail: `Artifact "${artifactId}" not found`,
    });
  }

  if (!result) {
    return problemResponse(404, "not_found", {
      detail: `Artifact "${artifactId}" not found or expired`,
    });
  }

  const baseHeaders = {
    etag: formatHttpEtag(result.etag),
    "cache-control": ARTIFACT_CACHE_CONTROL,
    "x-content-type-options": "nosniff",
  };

  if (result.notModified) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  return new Response(new Uint8Array(result.data), {
    status: 200,
    headers: {
      ...baseHeaders,
      "content-type": result.record.mimeType,
      "content-length": String(result.data.byteLength),
    },
  });
}
