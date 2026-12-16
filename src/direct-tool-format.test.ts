import { describe, expect, test } from "bun:test";
import { parseCardArtifact } from "@unharness/protocol";
import { formatDirectApprovalOutput, parseDirectToolOutput } from "./direct-tool-format.ts";

describe("parseDirectToolOutput", () => {
  test("detects raw JSON objects and arrays", () => {
    const obj = parseDirectToolOutput('{"ok":true,"count":3}');
    expect(obj.provenance).toBeUndefined();
    expect(obj.json).toEqual({ ok: true, count: 3 });
    expect(obj.jsonText).toBe('{"ok":true,"count":3}');

    const arr = parseDirectToolOutput('  [{"id":1},{"id":2}]  ');
    expect(arr.provenance).toBeUndefined();
    expect(arr.json).toEqual([{ id: 1 }, { id: 2 }]);
    expect(arr.jsonText).toBe('[{"id":1},{"id":2}]');
  });

  test("parses [host=... server=...] provenance line separately from valid JSON body", () => {
    const payload = JSON.stringify({ focused_workspace_id: "w1", panes: [] });
    const parsed = parseDirectToolOutput(`[host=work-a server=mac_host]\n${payload}`);
    expect(parsed.provenance).toEqual({ host: "work-a", server: "mac_host" });
    expect(parsed.json).toEqual({ focused_workspace_id: "w1", panes: [] });
    expect(parsed.jsonText).toBe(payload);
  });

  test("preserves provenance and falls back to plain text when body is not valid JSON", () => {
    const parsed = parseDirectToolOutput("[host=work-a server=mac_host]\n{not valid json");
    expect(parsed.provenance).toEqual({ host: "work-a", server: "mac_host" });
    expect(parsed.json).toBeUndefined();
    expect(parsed.jsonText).toBeUndefined();
    expect(parsed.body).toBe("{not valid json");
  });
});

describe("formatDirectApprovalOutput", () => {
  test("emits a valid @unharness/protocol declarative card for MCP host-prefixed herdr_snapshot", () => {
    const snapshot = {
      focused_workspace_id: "w1",
      focused_pane_id: "w1:p2",
      workspaces: [
        {
          id: "w1",
          label: "agent",
          focused: true,
          tabs: 1,
          panes: 2,
          agent_status: "working",
        },
        {
          id: "w2",
          label: "watch",
          focused: false,
          tabs: 1,
          panes: 1,
          agent_status: "blocked",
        },
      ],
      agents: [
        {
          name: "worker-a",
          kind: "pi",
          status: "working",
          pane_id: "w1:p2",
          tab_id: "w1:t1",
          workspace_id: "w1",
          cwd: "/Users/example/dev/agent",
          focused: true,
        },
        {
          name: "worker-b",
          kind: "claude",
          status: "blocked",
          pane_id: "w2:p1",
          tab_id: "w2:t1",
          workspace_id: "w2",
          cwd: "/Users/example/dev/watch",
          focused: false,
        },
      ],
      panes: [
        {
          pane_id: "w1:p1",
          tab_id: "w1:t1",
          workspace_id: "w1",
          title: "shell",
          cwd: "/Users/example/dev/agent",
          agent: null,
          status: "done",
          focused: false,
        },
        {
          pane_id: "w1:p2",
          tab_id: "w1:t1",
          workspace_id: "w1",
          title: "pi",
          cwd: "/Users/example/dev/agent",
          agent: "pi",
          status: "working",
          focused: true,
        },
        {
          pane_id: "w2:p1",
          tab_id: "w2:t1",
          workspace_id: "w2",
          title: "claude",
          cwd: "/Users/example/dev/watch",
          agent: "claude",
          status: "blocked",
          focused: false,
        },
      ],
    };

    const raw = `[host=work-a server=mac_host]\n${JSON.stringify(snapshot)}`;
    const out = formatDirectApprovalOutput("mcp_mac_host_herdr_snapshot", "Herdr snapshot", raw);
    expect(out.mode).toBe("card");
    if (out.mode !== "card") throw new Error("expected card mode");

    expect(out.provenance).toEqual({ host: "work-a", server: "mac_host" });
    expect(out.reply).toContain("Herdr snapshot (work-a)");
    expect(out.reply).toContain("2 workspaces");
    expect(out.reply).toContain("3 panes");
    expect(out.reply).toContain("2 agents");
    expect(out.reply).toContain("w1:p2");
    expect(out.reply).not.toContain("{");

    const parsedCard = parseCardArtifact(out.cardJson);
    expect(parsedCard.ok).toBe(true);
    if (!parsedCard.ok) throw new Error(parsedCard.error);

    expect(parsedCard.card.version).toBe(1);
    expect(parsedCard.card.tone).toBe("warn");
    expect(parsedCard.card.badge).toBe("agent · w1:p2");

    const header = parsedCard.card.blocks[0];
    expect(header?.type).toBe("header");
    if (header?.type === "header") {
      expect(header.title).toBe("Herdr · work-a");
      expect(header.badge).toBe("agent · w1:p2");
    }

    const table = parsedCard.card.blocks[1];
    expect(table?.type).toBe("table");
    if (table?.type === "table") {
      expect(table.sortable).toBe(true);
      expect(table.rows).toHaveLength(3);
      expect(table.rows[1]?.workspace).toEqual({ text: "agent", badge: "focus", tone: "accent" });
      expect(table.rows[1]?.status).toEqual({ text: "working", badge: "pi", tone: "accent" });
      expect(table.rows[2]?.status).toEqual({ text: "blocked", badge: "claude", tone: "warn" });
      expect(table.rows[0]?.status).toEqual({ text: "done", tone: "ok" });
      expect(table.rows[1]?.cwd).toEqual({ text: "~/dev/agent", mono: true });
    }
  });

  test("emits a valid empty-state card for local herdr_snapshot with no panes", () => {
    const out = formatDirectApprovalOutput(
      "herdr_snapshot",
      "Inspect Herdr",
      JSON.stringify({
        focused_workspace_id: null,
        focused_pane_id: null,
        workspaces: [],
        panes: [],
        agents: [],
      }),
    );
    expect(out.mode).toBe("card");
    if (out.mode !== "card") throw new Error("expected card mode");
    const parsedCard = parseCardArtifact(out.cardJson);
    expect(parsedCard.ok).toBe(true);
    if (!parsedCard.ok) throw new Error(parsedCard.error);
    expect(parsedCard.card.blocks[1]).toEqual({
      type: "callout",
      tone: "neutral",
      text: "No active Herdr workspaces or panes.",
    });
  });

  test("routes unrecognized JSON outputs (including >4 KiB host-prefixed JSON) to json_artifact without truncation", () => {
    const items = Array.from({ length: 120 }, (_, i) => ({
      id: `item_${i}`,
      detail: "x".repeat(40),
    }));
    const rawJson = JSON.stringify(items);
    expect(Buffer.byteLength(rawJson, "utf8")).toBeGreaterThan(4096);

    const out = formatDirectApprovalOutput(
      "mcp_mac_host_custom_list",
      "List custom items",
      `[host=work-a server=mac_host]\n${rawJson}`,
    );
    expect(out.mode).toBe("json_artifact");
    if (out.mode !== "json_artifact") throw new Error("expected json_artifact mode");

    expect(out.reply).toContain("Completed mcp_mac_host_custom_list (work-a): 120 items");
    expect(out.reply).not.toContain("item_0");
    expect(out.reply).not.toContain("[{");
    expect(out.rawJsonText).toBe(rawJson);
    expect(JSON.parse(out.rawJsonText)).toHaveLength(120);
  });

  test("preserves existing dedicated human formatters for calendar_create and schedule_create", () => {
    const calOut = formatDirectApprovalOutput(
      "calendar_create",
      "Create event",
      JSON.stringify({
        created: true,
        title: "Dentist",
        calendar: "Personal",
        start: "2026-04-20T10:00",
        end: "2026-04-20T11:00",
      }),
    );
    expect(calOut.mode).toBe("formatted_text");
    expect(calOut.reply).toBe(
      "Added **Dentist** to **Personal** (2026-04-20T10:00 → 2026-04-20T11:00).",
    );

    const schedOut = formatDirectApprovalOutput(
      "schedule_create",
      "Create schedule",
      `[host=work-a server=mac_host]\n${JSON.stringify({
        created: true,
        id: "sched_1",
        label: "Morning Brief",
        schedule_display: "daily 08:00",
        next_run_iso: "2026-04-21T08:00:00Z",
      })}`,
    );
    expect(schedOut.mode).toBe("formatted_text");
    expect(schedOut.reply).toBe(
      "Created recurring schedule **Morning Brief** (`sched_1`, daily 08:00) · next run `2026-04-21T08:00:00Z`.",
    );
  });
});
