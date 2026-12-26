import { describe, expect, it } from "bun:test";
import {
  assertSafeStaticSvg,
  rasterizeVisualSvg,
  renderTimelineSvg,
  renderVisualSvg,
  type VisualSpec,
} from "./visuals.ts";

const renderVisualToPng = (spec: VisualSpec) => rasterizeVisualSvg(renderVisualSvg(spec));

const PNG_MAGIC = "89504e470d0a1a0a";

describe("send_visual renderer", () => {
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

  it("lays out overlapping multi-calendar timeline events in side-by-side lanes", () => {
    const spec = {
      type: "timeline" as const,
      title: "Today",
      subtitle: "All calendars",
      legend: [
        { label: "work-a", accent: "blue" as const },
        { label: "personal", accent: "green" as const },
      ],
      all_day: [{ title: "Offsite", accent: "amber" as const }],
      now_time: "10:15",
      events: [
        {
          start: "09:00",
          end: "11:00",
          title: "Planning",
          source: "work-a",
          accent: "blue" as const,
        },
        {
          start: "10:00",
          end: "11:30",
          title: "Dentist",
          source: "personal",
          accent: "green" as const,
        },
        {
          start: "10:30",
          end: "11:00",
          title: "Sync",
          source: "work-b",
          accent: "violet" as const,
        },
        { start: "13:00", end: "14:00", title: "Solo" },
      ],
    };
    const { svg } = renderTimelineSvg(spec);
    const cards = [
      ...svg.matchAll(
        /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" rx="10"/g,
      ),
    ].map((m) => ({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) }));
    expect(cards).toHaveLength(4);
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        const a = cards[i];
        const b = cards[j];
        if (!a || !b) continue;
        const xOverlap = a.x < b.x + b.w && b.x < a.x + a.w;
        const yOverlap = a.y < b.y + b.h && b.y < a.y + a.h;
        expect(xOverlap && yOverlap).toBe(false);
      }
    }
    // Non-overlapping event keeps full width; now indicator is drawn.
    expect(cards[3]?.w).toBe(472);
    expect(svg).toContain('stroke="#fb7185" stroke-width="2"');
    const png = renderVisualToPng(spec);
    expect(Buffer.from(png.slice(0, 8)).toString("hex")).toBe(PNG_MAGIC);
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
