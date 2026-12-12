import { describe, expect, it } from "bun:test";
import { assertSafeStaticSvg, renderVisualToPng } from "./visuals.ts";

const PNG_MAGIC = "89504e470d0a1a0a";

describe("Telegram PNG visuals renderer", () => {
  it("renders valid PNGs for bar, line, timeline, and diagram specs", () => {
    const specs = [
      {
        type: "bar" as const,
        title: "Watch messages by source",
        subtitle: "Last 24h",
        unit: "msgs",
        items: [
          { label: "Slack", value: 142, accent: "blue" as const },
          { label: "GitHub", value: 38, accent: "green" as const },
          { label: "Linear", value: 19, accent: "violet" as const },
        ],
      },
      {
        type: "line" as const,
        title: "Daily Spend",
        unit: "$",
        points: [
          { label: "Mon", value: 0.42 },
          { label: "Tue", value: 0.85 },
          { label: "Wed", value: 0.61 },
        ],
      },
      {
        type: "timeline" as const,
        title: "Friday Schedule",
        subtitle: "Dec 12",
        events: [
          { start: "09:00", end: "10:00", title: "Standup & Review", location: "Zoom" },
          {
            start: "13:30",
            end: "15:00",
            title: "Architecture Deep Dive",
            accent: "amber" as const,
          },
        ],
      },
      {
        type: "diagram" as const,
        title: "Message Pipeline",
        nodes: [
          { id: "tg", label: "Telegram", sublabel: "Text & Voice" },
          { id: "agent", label: "Agent", sublabel: "pi-durable" },
          { id: "tools", label: "Tools", sublabel: "PolicyGate" },
        ],
        edges: [
          { from: "tg", to: "agent", label: "poll" },
          { from: "agent", to: "tools" },
        ],
      },
    ];

    for (const spec of specs) {
      const png = renderVisualToPng(spec);
      expect(png.byteLength).toBeGreaterThan(2000);
      expect(Buffer.from(png.slice(0, 8)).toString("hex")).toBe(PNG_MAGIC);
    }
  });

  it("blocks scripts, event handlers, foreignObject, and external URLs in raw SVG", () => {
    expect(() =>
      assertSafeStaticSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      ),
    ).toThrow(/Unsafe SVG/);
    expect(() =>
      assertSafeStaticSvg('<svg xmlns="http://www.w3.org/2000/svg" onload="evil()"></svg>'),
    ).toThrow(/Unsafe SVG/);
    expect(() =>
      assertSafeStaticSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
      ),
    ).toThrow(/Unsafe SVG/);
    expect(() =>
      assertSafeStaticSvg('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>'),
    ).toThrow(/Unsafe SVG/);

    const safe = renderVisualToPng({
      type: "svg",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#0f172a"/></svg>',
    });
    expect(Buffer.from(safe.slice(0, 8)).toString("hex")).toBe(PNG_MAGIC);
  });
});
