import { describe, expect, test } from "bun:test";
import { UspSessionHub } from "@unharness/protocol/server";
import type { AgentSessionRecord } from "../../sessions.ts";
import { handleHistoryRequest, stripMarkdownForPreview, UnharnessStreamBridge } from "./streams.ts";

function makeSessionRecord(id = "main"): AgentSessionRecord {
  return {
    id,
    conversationId: 1 as never,
    title: "Personal Assistant",
    titleSource: "default",
    derivedTitle: null,
    autoTitleTurns: 0,
    kind: "user",
    scheduleId: null,
    isDefault: id === "main",
    archived: false,
    archivedAt: null,
    model: null,
    thinkingLevel: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe("src/channels/unharness/streams", () => {
  test("translates durable bus events, drains queued follow-ups on run.finished, and serves history", async () => {
    const hub = new UspSessionHub({ now: () => 5000 });
    const submittedFollowUps: string[] = [];
    const emittedDurable: unknown[] = [];
    const mainSession = makeSessionRecord("main");

    const bridge = new UnharnessStreamBridge({
      sessionHub: hub,
      displayName: "Personal Assistant",
      listSessions: () => [mainSession],
      getSession: (sid) => (sid === "main" ? mainSession : null),
      getSessionBusMeta: () => ({ epoch: "ep_1", prunedThroughSeq: 0 }),
      replaySessionEvents: () => ({ events: [] }),
      emitDurableEvent: (ev) => {
        emittedDurable.push(ev);
      },
      listPendingApprovals: () => [],
      getApproval: () => null,
      listOpenQuestions: () => [],
      expireQuestions: () => [],
      getActiveWaitEntries: () => [],
      buildSessionOptions: () => [],
      loadPersistedReadSeq: () => 0,
      deletePersistedReadSeq: () => {},
      previewText: () => "preview",
      dispatchApprovalPush: () => {},
      dispatchQuestionPush: () => {},
      dispatchMessagePush: () => {},
      submitQueuedFollowUp: async (_sid, next) => {
        submittedFollowUps.push(next.requestId);
      },
      now: () => 5000,
    });

    const runtime = bridge.ensureSessionRuntime(mainSession);
    bridge.handleBusEvent({
      kind: "durable",
      epoch: "ep_1",
      seq: 1,
      sessionId: "main",
      ts: 5000,
      type: "run.started",
      data: { type: "run.started", runId: "run_1", trigger: "user", model: "test/m" },
    });
    expect(bridge.isSessionBusy(runtime)).toBe(true);

    runtime.queuedMessages.push({
      messageId: "msg_q1",
      requestId: "req_q1",
      content: "follow up",
    });

    bridge.handleBusEvent({
      kind: "durable",
      epoch: "ep_1",
      seq: 2,
      sessionId: "main",
      ts: 5100,
      type: "run.finished",
      data: { type: "run.finished", runId: "run_1", status: "completed" },
    });
    expect(submittedFollowUps).toEqual(["req_q1"]);
    expect(emittedDurable).toContainEqual({
      type: "message.updated",
      messageId: "msg_q1",
      status: "started",
    });

    const badHistory = handleHistoryRequest(runtime, new URL("http://localhost/history?limit=-5"));
    expect(badHistory.status).toBe(400);

    const okHistory = handleHistoryRequest(runtime, new URL("http://localhost/history?limit=10"));
    expect(okHistory.status).toBe(200);
    expect(stripMarkdownForPreview("**Hello** [world](https://example.com) `ok`")).toBe(
      "Hello world ok",
    );
  });
});
