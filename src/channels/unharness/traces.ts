import { jsonResponse, problemResponse } from "@unharness/protocol/server";
import type { UspRunTraceResponse } from "../../telemetry/usp-traces.ts";

export interface UnharnessTracesDeps {
  readonly hasSession: (sessionId: string) => boolean;
  readonly getRunTrace: (sessionId: string, runId: string) => UspRunTraceResponse | null;
}

export function handleRunTraceRequest(
  deps: UnharnessTracesDeps,
  sessionId: string,
  runId: string,
): Response {
  if (!deps.hasSession(sessionId)) {
    return problemResponse(404, "not_found", {
      detail: `Session "${sessionId}" not found`,
    });
  }
  const trace = deps.getRunTrace(sessionId, runId);
  if (!trace) {
    return problemResponse(404, "not_found", {
      detail: `Run trace "${runId}" not found in session "${sessionId}"`,
    });
  }
  return jsonResponse(trace, 200);
}
