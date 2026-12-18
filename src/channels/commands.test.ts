import { describe, expect, it } from "bun:test";
import {
  formatApprovalsCommand,
  formatCompactNumber,
  formatCost,
  formatStatusCommand,
  formatUsageCommand,
} from "./commands.ts";
import { markdownToTelegramHtml } from "./telegram-format.ts";

const NOW = 1_700_000_000_000;

describe("Telegram slash command formatting", () => {
  it("formats compact token counts and USD costs cleanly", () => {
    expect(formatCompactNumber(0)).toBe("0");
    expect(formatCompactNumber(842)).toBe("842");
    expect(formatCompactNumber(12_000)).toBe("12k");
    expect(formatCompactNumber(123_456)).toBe("123.5k");
    expect(formatCompactNumber(1_250_000)).toBe("1.25M");

    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.0042)).toBe("$0.0042");
    expect(formatCost(0.42)).toBe("$0.42");
    expect(formatCost(12.345)).toBe("$12.35");
  });

  it("renders /status with watch hosts and herdr watches into scannable Telegram HTML", () => {
    const md = formatStatusCommand(
      {
        provider: "openrouter",
        modelId: "anthropic/claude-sonnet-4",
        thinkingLevel: "off",
        context: {
          estimatedTokens: 24_200,
          maxTokens: 60_000,
          keepRecentTokens: 12_000,
          turns: 18,
          entries: 42,
          lastUserTimestamp: NOW - 60_000,
        },
        pendingApprovals: 2,
        watchHosts: [
          {
            host: "macbook",
            sources: ["slack/acme", "linear/acme"],
            lastSeenAt: NOW - 4 * 60_000,
            itemCount: 12,
            openFollowupCount: 3,
          },
          {
            host: "work-mac",
            sources: [],
            lastSeenAt: NOW - 60 * 60_000,
            itemCount: 1,
            openFollowupCount: 0,
          },
        ],
        herdrWatches: [
          {
            name: "worker-1",
            until: ["blocked", "done", "idle", "unknown", "absent"],
            createdAt: NOW - 10_000,
            lastNotifiedSeq: null,
          },
        ],
      },
      NOW,
    );

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Status</b>");
    expect(html).toContain(
      "• <b>Model:</b> <code>openrouter/anthropic/claude-sonnet-4</code> · thinking <code>off</code>",
    );
    expect(html).toContain(
      "• <b>Context:</b> ~<code>24.2k</code> / <code>60k</code> tokens · 18 turns",
    );
    expect(html).toContain("• <b>Approvals:</b> 2 pending (/approvals)");
    expect(html).toContain("<b>Watch hosts (2)</b>");
    expect(html).toContain("• <b>macbook</b> · 4m ago · 12 items, 3 follow-ups");
    expect(html).toContain("<code>slack/acme</code> · <code>linear/acme</code>");
    expect(html).toContain("• <b>work-mac</b> · 1h ago · 1 item");
    expect(html).toContain("<i>no sources</i>");
    expect(html).toContain("<b>Herdr watches (1)</b>");
    expect(html).toContain(
      "• <code>worker-1</code> (<code>blocked</code>, <code>done</code>, <code>idle</code>)",
    );
  });

  it("renders /usage sorted by spend with total cost, cache, reasoning, and tool usage", () => {
    const md = formatUsageCommand({
      models: {
        "openrouter/openai/gpt-4o-mini": {
          input: 45_200,
          output: 3_100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 48_300,
          cost: { input: 0.03, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.04 },
        },
        "openrouter/anthropic/claude-sonnet-4": {
          input: 123_500,
          output: 7_900,
          cacheRead: 456_800,
          cacheWrite: 12_000,
          reasoning: 4_200,
          totalTokens: 600_200,
          cost: { input: 0.2, output: 0.1, cacheRead: 0.05, cacheWrite: 0.03, total: 0.38 },
        },
      },
      tools: {
        web_search: {
          input: 2_100,
          output: 480,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2_580,
          cost: { input: 0.005, output: 0.005, cacheRead: 0, cacheWrite: 0, total: 0.01 },
        },
      },
    });

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Usage</b> — <b>$0.43</b> total");
    expect(html.indexOf("claude-sonnet-4")).toBeLessThan(html.indexOf("gpt-4o-mini"));
    expect(html).toContain(
      "In <code>123.5k</code> · Out <code>7.9k</code> (<code>4.2k</code> reasoning) · Cache <code>456.8k</code> read / <code>12k</code> write",
    );
    expect(html).toContain("<b>Tool usage</b>");
    expect(html).toContain("• <code>web_search</code> — <b>$0.01</b>");
  });

  it("renders /approvals with tap-to-copy IDs and remaining expiry time", () => {
    const md = formatApprovalsCommand(
      [
        {
          id: "appr_abc123",
          sessionId: "main",
          toolName: "imessage_send",
          argsJson: "{}",
          argsHash: "hash",
          actionHash: "sha256:hash",
          summary: 'Send iMessage to +15551234567 : "Hello"',
          title: "Send iMessage to +15551234567",
          hostBadge: "local",
          warnings: [],
          previewJson: "{}",
          status: "pending",
          createdAt: NOW - 3 * 60_000,
          expiresAt: NOW + 12 * 60_000,
          resolvedAt: null,
        },
      ],
      NOW,
    );

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Pending approvals (1)</b>");
    expect(html).toContain("• <code>appr_abc123</code> · expires in 12m");
    expect(html).toContain(
      "Reply <code>/approve &lt;id&gt;</code> or <code>/deny &lt;id&gt;</code>.",
    );

    const multiMd = formatApprovalsCommand(
      [
        {
          id: "appr_1",
          sessionId: "main",
          toolName: "calendar_create",
          argsJson: "{}",
          argsHash: "h1",
          actionHash: "sha256:h1",
          summary: "Create event 1",
          title: "Create event 1",
          hostBadge: "local",
          warnings: [],
          previewJson: "{}",
          status: "pending",
          createdAt: NOW - 60_000,
          expiresAt: NOW + 10 * 60_000,
          resolvedAt: null,
        },
        {
          id: "appr_2",
          sessionId: "main",
          toolName: "calendar_create",
          argsJson: "{}",
          argsHash: "h2",
          actionHash: "sha256:h2",
          summary: "Create event 2",
          title: "Create event 2",
          hostBadge: "local",
          warnings: [],
          previewJson: "{}",
          status: "pending",
          createdAt: NOW - 30_000,
          expiresAt: NOW + 10 * 60_000,
          resolvedAt: null,
        },
      ],
      NOW,
    );
    expect(multiMd).toContain("`/approve all`");
    expect(multiMd).toContain("`/deny all`");
  });

  it("formatUsageCommand includes Live Voice call time even without model usage", () => {
    const output = formatUsageCommand(
      { models: {}, tools: {} },
      {
        todaySeconds: 135,
        totalSeconds: 330,
        totalCalls: 2,
        byProvider: [{ provider: "openai", transport: "websocket", seconds: 330, calls: 2 }],
      },
    );
    expect(output).toContain("**Live Voice**");
    expect(output).toContain("2m 15s");
    expect(output).toContain("5m 30s");
    expect(output).toContain("openai/websocket");
  });
});
