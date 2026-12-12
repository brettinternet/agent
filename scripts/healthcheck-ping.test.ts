import { describe, expect, it } from "bun:test";
import { resolveHealthcheckPing, sendHealthcheckPing } from "./healthcheck-ping.ts";

describe("Noon healthcheck ping hook", () => {
  it("resolves healthy pings for succeeded/noop and /fail pings for failed/timed_out", () => {
    const base = {
      HEALTHCHECK_BASE_URL: "https://hc.example.test/ping/",
      WATCHDOG_HEALTHCHECK_UUID: "11111111-2222-3333-4444-555555555555",
      WATCH_PULL_HEALTHCHECK_UUID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    };

    expect(resolveHealthcheckPing({ ...base, NOON_JOB: "watchdog", NOON_STATUS: "noop" })).toEqual({
      job: "watchdog",
      status: "noop",
      url: "https://hc.example.test/ping/11111111-2222-3333-4444-555555555555",
      failed: false,
    });

    expect(
      resolveHealthcheckPing({ ...base, NOON_JOB: "watchdog", NOON_STATUS: "failed" }),
    ).toEqual({
      job: "watchdog",
      status: "failed",
      url: "https://hc.example.test/ping/11111111-2222-3333-4444-555555555555/fail",
      failed: true,
    });

    expect(
      resolveHealthcheckPing({ ...base, NOON_JOB: "watch-pull", NOON_STATUS: "succeeded" }),
    ).toEqual({
      job: "watch-pull",
      status: "succeeded",
      url: "https://hc.example.test/ping/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      failed: false,
    });

    expect(
      resolveHealthcheckPing({ ...base, NOON_JOB: "watch-pull", NOON_STATUS: "timed_out" }),
    ).toEqual({
      job: "watch-pull",
      status: "timed_out",
      url: "https://hc.example.test/ping/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/fail",
      failed: true,
    });
  });

  it("skips silently when unconfigured and omits URL/UUID from HTTP error messages", async () => {
    const skipped = await sendHealthcheckPing({ NOON_JOB: "watchdog", NOON_STATUS: "noop" });
    expect(skipped).toBe(false);

    const secretUuid = "99999999-8888-7777-6666-555555555555";
    await expect(
      sendHealthcheckPing(
        {
          NOON_JOB: "watchdog",
          NOON_STATUS: "noop",
          HEALTHCHECK_BASE_URL: "https://private-hc.example.test/ping",
          WATCHDOG_HEALTHCHECK_UUID: secretUuid,
        },
        async () => new Response("err", { status: 500 }),
      ),
    ).rejects.toThrow('Healthcheck ping for "watchdog" returned HTTP 500');
  });
});
