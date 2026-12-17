import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { Resvg } from "@resvg/resvg-js";

const FONT_FAMILY = "Helvetica Neue, Helvetica, Arial, sans-serif";
const BG_COLOR = "#0f172a";
const CARD_COLOR = "#1e293b";
const BORDER_COLOR = "#334155";
const TEXT_PRIMARY = "#f8fafc";
const TEXT_MUTED = "#94a3b8";

const ACCENT_HEX = {
  blue: "#38bdf8",
  green: "#34d399",
  amber: "#fbbf24",
  rose: "#fb7185",
  violet: "#a78bfa",
} as const;

export type VisualAccent = keyof typeof ACCENT_HEX;

const DEFAULT_ACCENTS: readonly VisualAccent[] = ["blue", "green", "violet", "amber", "rose"];

export interface BarVisualInput {
  type: "bar";
  title: string;
  subtitle?: string;
  unit?: string;
  items: Array<{ label: string; value: number; accent?: VisualAccent }>;
}

export interface LineVisualInput {
  type: "line";
  title: string;
  subtitle?: string;
  unit?: string;
  accent?: VisualAccent;
  points: Array<{ label: string; value: number }>;
}

export interface TimelineVisualInput {
  type: "timeline";
  title: string;
  subtitle?: string;
  events: Array<{
    start: string;
    end: string;
    title: string;
    location?: string;
    accent?: VisualAccent;
    /** Optional short source tag (e.g. calendar name) shown in the subtitle when space permits. */
    source?: string;
  }>;
  /** Compact colored pill strip rendered above the hourly grid. */
  all_day?: Array<{ title: string; accent?: VisualAccent }>;
  /** Colored dots + labels rendered in the header. */
  legend?: Array<{ label: string; accent: VisualAccent }>;
  /** Current time (`HH:MM`); draws an indicator line when inside the visible hour range. */
  now_time?: string;
}

export interface DiagramVisualInput {
  type: "diagram";
  title: string;
  subtitle?: string;
  direction?: "horizontal" | "vertical";
  nodes: Array<{ id: string; label: string; sublabel?: string; accent?: VisualAccent }>;
  edges?: Array<{ from: string; to: string; label?: string }>;
}

export interface RawSvgVisualInput {
  type: "svg";
  title?: string;
  svg: string;
}

export type VisualSpec =
  | BarVisualInput
  | LineVisualInput
  | TimelineVisualInput
  | DiagramVisualInput
  | RawSvgVisualInput;

export type VisualSender = (png: Uint8Array, caption?: string) => Promise<void>;

export interface VisualArtifactInput {
  readonly png: Uint8Array;
  readonly type: VisualSpec["type"];
  readonly title: string;
  readonly caption?: string;
}

export interface CreateVisualToolsOptions {
  readonly saveArtifact?: (input: VisualArtifactInput) => Promise<{ artifactId: string }>;
}

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function formatNum(value: number, unit?: string): string {
  const formatted = Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/\.?0+$/, "");
  return unit ? `${formatted}${unit.startsWith("%") ? "" : " "}${unit}` : formatted;
}

function parseClockMinutes(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) throw new Error(`Invalid HH:MM time: "${hhmm}"`);
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  if (hours < 0 || hours > 24 || mins < 0 || mins > 59 || (hours === 24 && mins > 0)) {
    throw new Error(`Out-of-range time: "${hhmm}"`);
  }
  return hours * 60 + mins;
}

function formatHourLabel(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  if (h === 0) return "12a";
  if (h < 12) return `${h}a`;
  if (h === 12) return "12p";
  return `${h - 12}p`;
}

function renderCardShell(
  width: number,
  height: number,
  title: string,
  subtitle?: string,
  body = "",
): string {
  const sub = subtitle
    ? `<text x="36" y="72" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="14">${esc(truncate(subtitle, 90))}</text>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" rx="20" fill="${BG_COLOR}"/>
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="19" fill="none" stroke="${BORDER_COLOR}" stroke-width="1.5"/>
  <text x="36" y="48" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="22" font-weight="700">${esc(truncate(title, 64))}</text>
  ${sub}
  ${body}
</svg>`;
}

export function renderBarSvg(spec: BarVisualInput): { svg: string; width: number } {
  const items = spec.items.slice(0, 14);
  if (items.length === 0) throw new Error("bar visual requires at least 1 item");
  const width = 760;
  const top = spec.subtitle ? 98 : 76;
  const rowH = 44;
  const height = top + items.length * rowH + 28;
  const maxVal = Math.max(...items.map((i) => Math.max(0, i.value)), 1e-6);
  const labelW = 190;
  const barX = 36 + labelW;
  const valueW = 96;
  const barMaxW = width - barX - valueW - 36;

  const rows = items
    .map((item, idx) => {
      const y = top + idx * rowH;
      const ratio = Math.max(0, item.value) / maxVal;
      const barW = Math.max(6, Math.round(ratio * barMaxW));
      const color =
        ACCENT_HEX[item.accent ?? DEFAULT_ACCENTS[idx % DEFAULT_ACCENTS.length] ?? "blue"];
      return `<text x="36" y="${y + 21}" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="14" font-weight="500">${esc(truncate(item.label, 24))}</text>
  <rect x="${barX}" y="${y + 6}" width="${barMaxW}" height="20" rx="6" fill="${CARD_COLOR}"/>
  <rect x="${barX}" y="${y + 6}" width="${barW}" height="20" rx="6" fill="${color}"/>
  <text x="${width - 36}" y="${y + 21}" text-anchor="end" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="13" font-weight="600">${esc(formatNum(item.value, spec.unit))}</text>`;
    })
    .join("\n  ");

  return { svg: renderCardShell(width, height, spec.title, spec.subtitle, rows), width };
}

export function renderLineSvg(spec: LineVisualInput): { svg: string; width: number } {
  const points = spec.points.slice(0, 32);
  if (points.length < 2) throw new Error("line visual requires at least 2 points");
  const width = 760;
  const height = 420;
  const top = spec.subtitle ? 104 : 84;
  const left = 72;
  const right = width - 40;
  const bottom = height - 62;
  const plotW = right - left;
  const plotH = bottom - top;

  const vals = points.map((p) => p.value);
  const minVal = Math.min(...vals);
  const maxVal = Math.max(...vals);
  const span = maxVal - minVal || 1;
  const padMin = minVal - span * 0.1;
  const padMax = maxVal + span * 0.1;
  const padSpan = padMax - padMin || 1;

  const color = ACCENT_HEX[spec.accent ?? "blue"];
  const coords = points.map((p, idx) => {
    const x = left + (idx / (points.length - 1)) * plotW;
    const y = bottom - ((p.value - padMin) / padSpan) * plotH;
    return { x, y, ...p };
  });

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const y = bottom - t * plotH;
      const val = padMin + t * padSpan;
      return `<line x1="${left}" y1="${y.toFixed(1)}" x2="${right}" y2="${y.toFixed(1)}" stroke="${BORDER_COLOR}" stroke-width="1" stroke-dasharray="4 4"/>
  <text x="${left - 12}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${esc(formatNum(val, spec.unit))}</text>`;
    })
    .join("\n  ");

  const linePath = coords
    .map((c, idx) => `${idx === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${right.toFixed(1)},${bottom.toFixed(1)} L${left.toFixed(1)},${bottom.toFixed(1)} Z`;

  const step = Math.max(1, Math.ceil(coords.length / 8));
  const xLabels = coords
    .filter((_, idx) => idx % step === 0 || idx === coords.length - 1)
    .map(
      (c) =>
        `<text x="${c.x.toFixed(1)}" y="${bottom + 26}" text-anchor="middle" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${esc(truncate(c.label, 12))}</text>`,
    )
    .join("\n  ");

  const dots = coords
    .map(
      (c) =>
        `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4" fill="${color}" stroke="${BG_COLOR}" stroke-width="2"/>`,
    )
    .join("\n  ");

  const body = `
  <defs>
    <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${color}" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="${color}" stop-opacity="0.02"/>
    </linearGradient>
  </defs>
  ${gridLines}
  <path d="${areaPath}" fill="url(#areaGrad)"/>
  <path d="${linePath}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
  ${dots}
  ${xLabels}`;

  return { svg: renderCardShell(width, height, spec.title, spec.subtitle, body), width };
}

/** Assigns each event a side-by-side column within its connected overlap cluster. */
function layoutOverlapLanes<T extends { startMin: number; endMin: number }>(
  events: readonly T[],
): Array<T & { col: number; cols: number }> {
  const sorted = [...events].sort(
    (a, b) => a.startMin - b.startMin || b.endMin - b.startMin - (a.endMin - a.startMin),
  );
  const out: Array<T & { col: number; cols: number }> = [];
  let cluster: Array<T & { col: number; cols: number }> = [];
  let colEnds: number[] = [];
  let clusterEnd = -1;
  const flush = () => {
    for (const ev of cluster) ev.cols = colEnds.length;
    out.push(...cluster);
    cluster = [];
    colEnds = [];
  };
  for (const ev of sorted) {
    if (cluster.length > 0 && ev.startMin >= clusterEnd) flush();
    let col = colEnds.findIndex((end) => end <= ev.startMin);
    if (col === -1) col = colEnds.length;
    colEnds[col] = ev.endMin;
    clusterEnd = cluster.length === 0 ? ev.endMin : Math.max(clusterEnd, ev.endMin);
    cluster.push({ ...ev, col, cols: 1 });
  }
  flush();
  return out;
}

/** Fits text to a pixel width using an average glyph width estimate, capped at `cap` chars. */
function fitText(value: string, widthPx: number, glyphPx: number, cap: number): string {
  return truncate(value, Math.max(4, Math.min(cap, Math.floor(widthPx / glyphPx))));
}

export function renderTimelineSvg(spec: TimelineVisualInput): { svg: string; width: number } {
  const parsed = spec.events.slice(0, 16).map((ev, idx) => {
    const startMin = parseClockMinutes(ev.start);
    const endMin = Math.max(startMin + 15, parseClockMinutes(ev.end));
    return {
      ...ev,
      startMin,
      endMin,
      color: ACCENT_HEX[ev.accent ?? DEFAULT_ACCENTS[idx % DEFAULT_ACCENTS.length] ?? "blue"],
    };
  });

  const minHour =
    parsed.length > 0
      ? Math.max(0, Math.floor(Math.min(...parsed.map((e) => e.startMin)) / 60))
      : 8;
  const maxHour =
    parsed.length > 0
      ? Math.min(
          24,
          Math.max(minHour + 4, Math.ceil(Math.max(...parsed.map((e) => e.endMin)) / 60)),
        )
      : 18;

  const width = 760;
  const left = 84;
  const right = width - 36;
  const hourH = 56;
  const baseTop = spec.subtitle ? 102 : 82;

  const legend = (spec.legend ?? []).slice(0, 8);
  const allDay = (spec.all_day ?? []).slice(0, 12);
  const legendY = baseTop - 6;
  const allDayY = baseTop + (legend.length > 0 ? 22 : 0) - 8;
  const top = baseTop + (legend.length > 0 ? 22 : 0) + (allDay.length > 0 ? 34 : 0);
  const height = top + (maxHour - minHour) * hourH + 34;

  const headerParts: string[] = [];
  let lx = 36;
  for (const item of legend) {
    const label = truncate(item.label, 24);
    const w = 18 + label.length * 6.6 + 16;
    if (lx + w > right) break;
    headerParts.push(
      `<circle cx="${lx + 5}" cy="${legendY - 4}" r="5" fill="${ACCENT_HEX[item.accent]}"/>
  <text x="${lx + 16}" y="${legendY}" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${esc(label)}</text>`,
    );
    lx += w;
  }

  let px = 36;
  for (const [idx, pill] of allDay.entries()) {
    const color =
      ACCENT_HEX[pill.accent ?? DEFAULT_ACCENTS[idx % DEFAULT_ACCENTS.length] ?? "blue"];
    const label = truncate(pill.title, 28);
    const w = Math.round(label.length * 6.6 + 24);
    if (px + w > right) {
      const more = allDay.length - idx;
      headerParts.push(
        `<text x="${px}" y="${allDayY + 16}" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">+${more}</text>`,
      );
      break;
    }
    headerParts.push(
      `<rect x="${px}" y="${allDayY}" width="${w}" height="22" rx="11" fill="${CARD_COLOR}" stroke="${color}" stroke-width="1.2"/>
  <text x="${px + 12}" y="${allDayY + 15}" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="12" font-weight="600">${esc(label)}</text>`,
    );
    px += w + 8;
  }

  const hourGrid: string[] = [];
  for (let h = minHour; h <= maxHour; h++) {
    const y = top + (h - minHour) * hourH;
    hourGrid.push(
      `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="${BORDER_COLOR}" stroke-width="1"/>
  <text x="${left - 14}" y="${y + 4}" text-anchor="end" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${formatHourLabel(h)}</text>`,
    );
  }

  const laneGap = 6;
  const areaX = left + 8;
  const areaW = right - areaX;
  const eventBlocks = layoutOverlapLanes(parsed)
    .map((ev) => {
      const y = top + ((ev.startMin - minHour * 60) / 60) * hourH + 2;
      const h = Math.max(26, ((ev.endMin - ev.startMin) / 60) * hourH - 4);
      const colW = (areaW - laneGap * (ev.cols - 1)) / ev.cols;
      const x = areaX + ev.col * (colW + laneGap);
      const textW = colW - 26 - 8;
      const showSub = h >= 44;
      let sub = ev.location ? `${ev.start}–${ev.end} · ${ev.location}` : `${ev.start}–${ev.end}`;
      const subMax = Math.max(4, Math.min(64, Math.floor(textW / 6.3)));
      if (ev.source && `${sub} · ${ev.source}`.length <= subMax) sub = `${sub} · ${ev.source}`;
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${colW.toFixed(1)}" height="${h.toFixed(1)}" rx="10" fill="${CARD_COLOR}" stroke="${ev.color}" stroke-width="1.5"/>
  <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="6" height="${h.toFixed(1)}" rx="3" fill="${ev.color}"/>
  <text x="${(x + 18).toFixed(1)}" y="${(y + (showSub ? 20 : 18)).toFixed(1)}" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="14" font-weight="600">${esc(fitText(ev.title, textW, 7.7, 54))}</text>
  ${showSub ? `<text x="${(x + 18).toFixed(1)}" y="${(y + 38).toFixed(1)}" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${esc(fitText(sub, textW, 6.3, 64))}</text>` : ""}`;
    })
    .join("\n  ");

  let nowLine = "";
  if (spec.now_time) {
    const nowMin = parseClockMinutes(spec.now_time);
    if (nowMin >= minHour * 60 && nowMin <= maxHour * 60) {
      const y = (top + ((nowMin - minHour * 60) / 60) * hourH).toFixed(1);
      nowLine = `<line x1="${left - 4}" y1="${y}" x2="${right}" y2="${y}" stroke="${ACCENT_HEX.rose}" stroke-width="2"/>
  <circle cx="${left - 4}" cy="${y}" r="5" fill="${ACCENT_HEX.rose}"/>`;
    }
  }

  const emptyNote =
    parsed.length === 0
      ? `<text x="${width / 2}" y="${top + 80}" text-anchor="middle" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="16">No scheduled events</text>`
      : "";

  return {
    svg: renderCardShell(
      width,
      height,
      spec.title,
      spec.subtitle,
      `${headerParts.join("\n  ")}\n  ${hourGrid.join("\n  ")}\n  ${eventBlocks}\n  ${nowLine}\n  ${emptyNote}`,
    ),
    width,
  };
}

export function renderDiagramSvg(spec: DiagramVisualInput): { svg: string; width: number } {
  const nodes = spec.nodes.slice(0, 10);
  if (nodes.length === 0) throw new Error("diagram visual requires at least 1 node");
  const vertical = spec.direction === "vertical" || nodes.length > 4;
  const top = spec.subtitle ? 104 : 84;
  const boxW = vertical ? 560 : 180;
  const boxH = 66;
  const gap = vertical ? 44 : 52;

  const width = vertical ? 720 : Math.max(640, 72 + nodes.length * boxW + (nodes.length - 1) * gap);
  const height = vertical
    ? top + nodes.length * boxH + (nodes.length - 1) * gap + 40
    : top + boxH + 72;

  const pos = new Map<string, { x: number; y: number; cx: number; cy: number }>();
  const nodeSvg = nodes
    .map((n, idx) => {
      const x = vertical ? Math.round((width - boxW) / 2) : 36 + idx * (boxW + gap);
      const y = vertical ? top + idx * (boxH + gap) : top + 16;
      pos.set(n.id, { x, y, cx: x + boxW / 2, cy: y + boxH / 2 });
      const color = ACCENT_HEX[n.accent ?? DEFAULT_ACCENTS[idx % DEFAULT_ACCENTS.length] ?? "blue"];
      const titleY = n.sublabel ? y + 29 : y + 38;
      return `<rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="12" fill="${CARD_COLOR}" stroke="${color}" stroke-width="2"/>
  <text x="${x + boxW / 2}" y="${titleY}" text-anchor="middle" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="15" font-weight="600">${esc(truncate(n.label, vertical ? 48 : 18))}</text>
  ${n.sublabel ? `<text x="${x + boxW / 2}" y="${y + 49}" text-anchor="middle" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${esc(truncate(n.sublabel, vertical ? 58 : 22))}</text>` : ""}`;
    })
    .join("\n  ");

  const edges: Array<{ from: string; to: string; label?: string }> =
    spec.edges && spec.edges.length > 0
      ? spec.edges
      : nodes.slice(0, -1).map((n, i) => ({ from: n.id, to: nodes[i + 1]?.id ?? "" }));

  const edgeSvg = edges
    .map((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return "";
      const x1 = vertical ? a.cx : a.x + boxW;
      const y1 = vertical ? a.y + boxH : a.cy;
      const x2 = vertical ? b.cx : b.x - 4;
      const y2 = vertical ? b.y - 4 : b.cy;
      const midX = (x1 + x2) / 2;
      const midY = (y1 + y2) / 2;
      const label = e.label
        ? `<text x="${midX + (vertical ? 12 : 0)}" y="${midY + (vertical ? 4 : -10)}" text-anchor="${vertical ? "start" : "middle"}" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${esc(truncate(e.label, 28))}</text>`
        : "";
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${TEXT_MUTED}" stroke-width="2" marker-end="url(#arrow)"/>${label}`;
    })
    .join("\n  ");

  const defs = `<defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${TEXT_MUTED}"/>
    </marker>
  </defs>`;

  return {
    svg: renderCardShell(
      width,
      height,
      spec.title,
      spec.subtitle,
      `${defs}\n  ${edgeSvg}\n  ${nodeSvg}`,
    ),
    width,
  };
}

/** Validates user/LLM-supplied SVG strictly as static local vector graphics (no scripts or external URLs). */
export function assertSafeStaticSvg(rawSvg: string): string {
  const trimmed = rawSvg.trim();
  if (!trimmed.startsWith("<svg") || !trimmed.endsWith("</svg>")) {
    throw new Error("Raw SVG must start with <svg and end with </svg>");
  }
  if (trimmed.length > 64_000) {
    throw new Error("Raw SVG exceeds 64 KiB limit");
  }
  const forbidden: readonly RegExp[] = [
    /<\s*script\b/i,
    /<\s*foreignObject\b/i,
    /<\s*iframe\b/i,
    /\bon[a-z]+\s*=/i,
    /javascript\s*:/i,
    /data\s*:\s*text\/html/i,
    /(?:xlink:)?href\s*=\s*["']\s*(?:https?:|file:|\/\/)/i,
    /url\(\s*["']?\s*(?:https?:|file:|\/\/)/i,
  ];
  for (const rule of forbidden) {
    if (rule.test(trimmed)) {
      throw new Error("Unsafe SVG construct rejected");
    }
  }
  return trimmed;
}

export function renderVisualToPng(spec: VisualSpec): Uint8Array {
  let svg: string;
  let width = 760;

  switch (spec.type) {
    case "bar":
      ({ svg, width } = renderBarSvg(spec));
      break;
    case "line":
      ({ svg, width } = renderLineSvg(spec));
      break;
    case "timeline":
      ({ svg, width } = renderTimelineSvg(spec));
      break;
    case "diagram":
      ({ svg, width } = renderDiagramSvg(spec));
      break;
    case "svg":
      svg = assertSafeStaticSvg(spec.svg);
      width = 800;
      break;
  }

  const targetWidth = Math.min(Math.max(width * 2, 800), 1800);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: targetWidth },
    font: {
      loadSystemFonts: true,
      defaultFontFamily: "Helvetica",
    },
  });
  return resvg.render().asPng();
}

const AccentSchema = Type.Union([
  Type.Literal("blue"),
  Type.Literal("green"),
  Type.Literal("amber"),
  Type.Literal("rose"),
  Type.Literal("violet"),
]);

export function createVisualTools(
  sendVisual?: VisualSender,
  options: CreateVisualToolsOptions = {},
) {
  const telegramSendVisual = defineTool({
    name: "telegram_send_visual",
    description:
      "Render a crisp PNG visual (bar chart, line chart, calendar day timeline, flow diagram, or safe static SVG) and attach it inline as an image artifact in Unharness (and send to Telegram when active). Always prefer this over ASCII art for charts, timelines, comparisons, trends, and diagrams.",
    parameters: Type.Object(
      {
        type: Type.Union([
          Type.Literal("bar"),
          Type.Literal("line"),
          Type.Literal("timeline"),
          Type.Literal("diagram"),
          Type.Literal("svg"),
        ]),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
        subtitle: Type.Optional(Type.String({ maxLength: 140 })),
        caption: Type.Optional(Type.String({ maxLength: 900 })),
        unit: Type.Optional(Type.String({ maxLength: 24 })),
        accent: Type.Optional(AccentSchema),
        direction: Type.Optional(
          Type.Union([Type.Literal("horizontal"), Type.Literal("vertical")]),
        ),
        items: Type.Optional(
          Type.Array(
            Type.Object({
              label: Type.String({ minLength: 1, maxLength: 60 }),
              value: Type.Number(),
              accent: Type.Optional(AccentSchema),
            }),
            { minItems: 1, maxItems: 14 },
          ),
        ),
        points: Type.Optional(
          Type.Array(
            Type.Object({
              label: Type.String({ minLength: 1, maxLength: 24 }),
              value: Type.Number(),
            }),
            { minItems: 2, maxItems: 32 },
          ),
        ),
        events: Type.Optional(
          Type.Array(
            Type.Object({
              start: Type.String({ pattern: "^\\d{1,2}:\\d{2}$" }),
              end: Type.String({ pattern: "^\\d{1,2}:\\d{2}$" }),
              title: Type.String({ minLength: 1, maxLength: 80 }),
              location: Type.Optional(Type.String({ maxLength: 60 })),
              accent: Type.Optional(AccentSchema),
              source: Type.Optional(Type.String({ maxLength: 24 })),
            }),
            { maxItems: 16 },
          ),
        ),
        all_day: Type.Optional(
          Type.Array(
            Type.Object({
              title: Type.String({ minLength: 1, maxLength: 60 }),
              accent: Type.Optional(AccentSchema),
            }),
            { maxItems: 12 },
          ),
        ),
        legend: Type.Optional(
          Type.Array(
            Type.Object({
              label: Type.String({ minLength: 1, maxLength: 24 }),
              accent: AccentSchema,
            }),
            { maxItems: 8 },
          ),
        ),
        now_time: Type.Optional(Type.String({ pattern: "^\\d{1,2}:\\d{2}$" })),
        nodes: Type.Optional(
          Type.Array(
            Type.Object({
              id: Type.String({ minLength: 1, maxLength: 32 }),
              label: Type.String({ minLength: 1, maxLength: 60 }),
              sublabel: Type.Optional(Type.String({ maxLength: 80 })),
              accent: Type.Optional(AccentSchema),
            }),
            { minItems: 1, maxItems: 10 },
          ),
        ),
        edges: Type.Optional(
          Type.Array(
            Type.Object({
              from: Type.String({ minLength: 1, maxLength: 32 }),
              to: Type.String({ minLength: 1, maxLength: 32 }),
              label: Type.Optional(Type.String({ maxLength: 40 })),
            }),
            { maxItems: 20 },
          ),
        ),
        svg: Type.Optional(Type.String({ minLength: 10, maxLength: 64_000 })),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      let spec: VisualSpec;
      switch (args.type) {
        case "bar":
          if (!args.title || !args.items?.length) {
            throw new Error("bar visual requires title and items");
          }
          spec = {
            type: "bar",
            title: args.title,
            subtitle: args.subtitle,
            unit: args.unit,
            items: args.items,
          };
          break;
        case "line":
          if (!args.title || !args.points || args.points.length < 2) {
            throw new Error("line visual requires title and at least 2 points");
          }
          spec = {
            type: "line",
            title: args.title,
            subtitle: args.subtitle,
            unit: args.unit,
            accent: args.accent,
            points: args.points,
          };
          break;
        case "timeline":
          if (!args.title || !args.events) {
            throw new Error("timeline visual requires title and events");
          }
          spec = {
            type: "timeline",
            title: args.title,
            subtitle: args.subtitle,
            events: args.events,
            all_day: args.all_day,
            legend: args.legend,
            now_time: args.now_time,
          };
          break;
        case "diagram":
          if (!args.title || !args.nodes?.length) {
            throw new Error("diagram visual requires title and nodes");
          }
          spec = {
            type: "diagram",
            title: args.title,
            subtitle: args.subtitle,
            direction: args.direction,
            nodes: args.nodes,
            edges: args.edges,
          };
          break;
        case "svg":
          if (!args.svg) throw new Error("svg visual requires svg markup");
          spec = { type: "svg", title: args.title, svg: args.svg };
          break;
      }

      const png = renderVisualToPng(spec);
      const title = args.title?.trim() || args.caption?.trim() || `${args.type} visual`;
      const saved = options.saveArtifact
        ? await options.saveArtifact({ png, type: args.type, title, caption: args.caption })
        : undefined;
      if (sendVisual) {
        await sendVisual(png, args.caption);
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              sent: Boolean(sendVisual),
              type: args.type,
              bytes: png.byteLength,
              ...(saved ? { artifact_id: saved.artifactId } : {}),
            }),
          },
        ],
      };
    },
  });

  return [telegramSendVisual];
}
