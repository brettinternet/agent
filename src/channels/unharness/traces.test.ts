import { describe, expect, test } from "bun:test";
import type { UspRunTraceResponse } from "../../telemetry/usp-traces.ts";
import { handleRunTraceRequest } from "./traces.ts";

describe("src/channels/unharness/traces", () => {
  test("returns 404 when session or trace is missing, and 200 with trace JSON when found", async () => {
    const sampleTrace = {
      run_id: "run_1",
      model: "test-model",
      spans: [],
    } as unknown as UspRunTraceResponse;

    const deps = {
      hasSession: (sid: string) => sid === "main",
      getRunTrace: (sid: string, rid: string) =>
        sid === "main" && rid === "run_1" ? sampleTrace : null,
    };

    const missingSession = handleRunTraceRequest(deps, "unknown", "run_1");
    expect(missingSession.status).toBe(404);

    const missingTrace = handleRunTraceRequest(deps, "main", "run_missing");
    expect(missingTrace.status).toBe(404);

    const ok = handleRunTraceRequest(deps, "main", "run_1");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(sampleTrace);
  });
});
