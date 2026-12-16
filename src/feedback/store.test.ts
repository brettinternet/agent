import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { extractInboxCorrelation, ProactiveFeedbackStore } from "./store.ts";

describe("extractInboxCorrelation", () => {
  it("recovers inbox client and event id from triage, fail-open, escalated, and batch alerts", () => {
    expect(extractInboxCorrelation("msg_inbox_triage_evt_1", "inbox:triage:acme-bot")).toEqual({
      inboxClient: "acme-bot",
      inboxEventId: "evt_1",
    });
    expect(extractInboxCorrelation("msg_inbox_evt_2", "inbox:failopen:acme-bot")).toEqual({
      inboxClient: "acme-bot",
      inboxEventId: "evt_2",
    });
    expect(extractInboxCorrelation("msg_x", "inbox:acme-bot:high:evt_3")).toEqual({
      inboxClient: "acme-bot",
      inboxEventId: "evt_3",
    });
    expect(extractInboxCorrelation("msg_y", "inbox:batch:acme-bot:ab12cd34")).toEqual({
      inboxClient: "acme-bot",
    });
    expect(extractInboxCorrelation("msg_z", "inbox:digest:ab12cd34")).toBeNull();
    expect(extractInboxCorrelation("msg_w", "schedule:daily")).toBeNull();
    expect(extractInboxCorrelation("msg_inbox_evt_9")).toBeNull();
  });
});

describe("ProactiveFeedbackStore", () => {
  it("upserts, redacts and bounds text, lists by client/negative, and deletes on null rating", () => {
    let clock = 1_000;
    const store = new ProactiveFeedbackStore(new Database(":memory:"), { now: () => (clock += 1) });
    const base = {
      messageId: "msg_inbox_triage_evt_1",
      sessionId: "main",
      source: "inbox:triage:acme_bot",
    };

    store.setFeedback({
      ...base,
      rating: "down",
      note: `leaky token=secret_1234567890abcdef ${"x".repeat(900)}`,
      messageExcerpt: "y".repeat(900),
    });
    const stored = store.get(base.messageId);
    expect(stored?.note).not.toContain("secret_1234567890abcdef");
    expect(stored?.note?.length).toBeLessThanOrEqual(500);
    expect(stored?.messageExcerpt?.length).toBeLessThanOrEqual(240);

    // Upsert flips the rating on the same row; client lookup tolerates unsanitized names.
    store.setFeedback({ ...base, rating: "up" });
    expect(store.listRecentForClient("acme.bot", 5).map((r) => r.rating)).toEqual(["up"]);
    expect(store.listRecentNegative(5)).toEqual([]);

    store.setFeedback({ ...base, rating: "down" });
    expect(store.listRecentNegative(5, 0)).toHaveLength(1);
    expect(store.listRecentNegative(5, clock + 1)).toHaveLength(0);

    expect(store.setFeedback({ ...base, rating: null })).toBeNull();
    expect(store.get(base.messageId)).toBeNull();
  });
});
