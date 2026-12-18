/**
 * Converts standard LLM Markdown into Telegram-safe HTML (`parse_mode: "HTML"`).
 * Supports headings, bold/italic/strikethrough, spoilers (`||...||`), inline &
 * fenced code, safe links, auto-expandable blockquotes, `<details><summary>`,
 * bullet lists, and mobile-friendly flattened tables.
 */

const EXPANDABLE_QUOTE_LINES = 4;
const EXPANDABLE_QUOTE_CHARS = 240;

export interface TelegramSegment {
  readonly kind: "markdown" | "copy";
  readonly text: string;
  readonly title?: string;
  readonly channel?: string;
  readonly to?: string;
  readonly subject?: string;
}

const FENCED_CODE_RE = /```[a-zA-Z0-9_+-]*[ \t]*\n[\s\S]*?```/g;
const COPY_BLOCK_RE = /<copy(\s[^>]*)?>([\s\S]*?)<\/copy>/gi;
const COPY_ATTR_RE = /\b([a-z][a-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

function parseCopyAttributes(rawAttrs: string | undefined): {
  title?: string;
  channel?: string;
  to?: string;
  subject?: string;
} {
  if (!rawAttrs) return {};
  let title: string | undefined;
  let channel: string | undefined;
  let to: string | undefined;
  let subject: string | undefined;

  COPY_ATTR_RE.lastIndex = 0;
  for (
    let match = COPY_ATTR_RE.exec(rawAttrs);
    match !== null;
    match = COPY_ATTR_RE.exec(rawAttrs)
  ) {
    const key = match[1]?.toLowerCase();
    const value = (match[2] ?? match[3] ?? "").trim();
    if (!value) continue;
    if (key === "title") title = value;
    else if (key === "channel") channel = value;
    else if (key === "to") to = value;
    else if (key === "subject") subject = value;
  }
  return {
    ...(title ? { title } : {}),
    ...(channel ? { channel } : {}),
    ...(to ? { to } : {}),
    ...(subject ? { subject } : {}),
  };
}

function maskFencedCode(text: string): { masked: string; restore: (input: string) => string } {
  const blocks: string[] = [];
  const masked = text.replace(FENCED_CODE_RE, (match) => {
    const token = `\uE002CODE${blocks.length}\uE003`;
    blocks.push(match);
    return token;
  });
  return {
    masked,
    restore: (input: string) =>
      input.replace(/\uE002CODE(\d+)\uE003/g, (_m, idx: string) => blocks[Number(idx)] ?? ""),
  };
}

/**
 * Splits a reply containing `<copy>...</copy>` blocks into ordered Telegram segments.
 * Commentary outside `<copy>` stays `markdown`; each `<copy>` body becomes a standalone
 * `copy` segment sent as its own message so mobile users can long-press to copy it cleanly.
 * `<copy>` tags inside fenced code blocks are ignored.
 */
export function splitTelegramMessages(text: string): TelegramSegment[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.trim()) return [];

  const { masked, restore } = maskFencedCode(normalized);
  const segments: TelegramSegment[] = [];
  let lastIndex = 0;

  COPY_BLOCK_RE.lastIndex = 0;
  for (let match = COPY_BLOCK_RE.exec(masked); match !== null; match = COPY_BLOCK_RE.exec(masked)) {
    const before = restore(masked.slice(lastIndex, match.index)).trim();
    if (before) {
      segments.push({ kind: "markdown", text: before });
    }
    const attrs = parseCopyAttributes(match[1]);
    const copyBody = restore(match[2] ?? "").trim();
    if (copyBody) {
      segments.push({
        kind: "copy",
        text: copyBody,
        ...attrs,
      });
    }
    lastIndex = match.index + match[0].length;
  }

  const tail = restore(masked.slice(lastIndex)).trim();
  if (tail) {
    segments.push({ kind: "markdown", text: tail });
  }

  return segments;
}

/** Strips `<copy>`/`</copy>` wrappers for non-Telegram channels while preserving fenced code blocks. */
export function stripCopyTags(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!/<copy(?:\s|>)/i.test(normalized)) return text;
  const { masked, restore } = maskFencedCode(normalized);
  const stripped = masked.replace(COPY_BLOCK_RE, (_m, _attrs: string | undefined, body: string) => {
    const trimmed = body.trim();
    return trimmed ? `\n\n${trimmed}\n\n` : "";
  });
  return restore(stripped)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeAttr(url: string): string {
  return escapeHtml(url).replaceAll('"', "&quot;");
}

function isSafeLinkUrl(url: string): boolean {
  return /^(https?:\/\/|mailto:)/i.test(url.trim());
}

function extractSafePhoneTarget(url: string): string | null {
  const match = /^(?:tel|sms):(\+?[0-9][0-9().-]*)(?:;ext=[0-9]+|\?body=[^#\s]*)?$/i.exec(
    url.trim(),
  );
  if (!match?.[1]) return null;
  const digits = match[1].replace(/\D/g, "");
  return digits.length >= 3 && digits.length <= 15 ? match[1] : null;
}

interface EmphasisRun {
  remaining: number;
  canOpen: boolean;
  canClose: boolean;
  openHtml: string;
  closeHtml: string;
}

/**
 * Parses `*` / `**` / `***` emphasis runs using a delimiter stack so nested
 * combinations like `***Title* (year):**` and `**Prefix *Title***` always emit
 * properly nested `<b>`/`<i>` tags (never overlapping tags that Telegram rejects).
 */
function formatAsteriskEmphasis(text: string): string {
  type Token = { kind: "text"; value: string } | { kind: "run"; run: EmphasisRun };
  const tokens: Token[] = [];
  const tokenRe = /<[^>]+>|\*+/g;
  let lastIndex = 0;

  for (let match = tokenRe.exec(text); match !== null; match = tokenRe.exec(text)) {
    if (match.index > lastIndex) {
      tokens.push({ kind: "text", value: text.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith("<")) {
      tokens.push({ kind: "text", value: raw });
    } else {
      const prev = match.index > 0 ? (text[match.index - 1] ?? "") : "";
      const next = text[match.index + raw.length] ?? "";
      tokens.push({
        kind: "run",
        run: {
          remaining: raw.length,
          canOpen: next !== "" && !/\s/.test(next),
          canClose: prev !== "" && !/\s/.test(prev),
          openHtml: "",
          closeHtml: "",
        },
      });
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < text.length) {
    tokens.push({ kind: "text", value: text.slice(lastIndex) });
  }

  const stack: EmphasisRun[] = [];
  for (const token of tokens) {
    if (token.kind !== "run") continue;
    const closer = token.run;

    if (closer.canClose) {
      while (closer.remaining > 0 && stack.length > 0) {
        const opener = stack[stack.length - 1];
        if (!opener) break;

        const use =
          opener.remaining === 3 && closer.remaining === 3
            ? 1
            : opener.remaining >= 2 && closer.remaining >= 2
              ? 2
              : 1;
        const tag = use === 2 ? "b" : "i";
        opener.openHtml = `<${tag}>${opener.openHtml}`;
        closer.closeHtml = `${closer.closeHtml}</${tag}>`;
        opener.remaining -= use;
        closer.remaining -= use;

        if (opener.remaining === 0) {
          stack.pop();
        }
      }
    }

    if (closer.remaining > 0 && closer.canOpen) {
      stack.push(closer);
    }
  }

  let out = "";
  for (const token of tokens) {
    if (token.kind === "text") {
      out += token.value;
    } else {
      const { closeHtml, remaining, openHtml } = token.run;
      out += closeHtml + "*".repeat(remaining) + openHtml;
    }
  }
  return out;
}

function formatInline(escapedText: string): string {
  let out = escapedText;

  // Markdown links: [label](url)
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, label: string, rawUrl: string) => {
    const unescapedUrl = rawUrl.replaceAll("&amp;", "&");
    if (isSafeLinkUrl(unescapedUrl)) {
      return `<a href="${escapeAttr(unescapedUrl)}">${label}</a>`;
    }
    const phone = extractSafePhoneTarget(unescapedUrl);
    if (phone) {
      return label.includes(phone) ? label : `${label} (${escapeHtml(phone)})`;
    }
    return label;
  });

  // Telegram spoilers: ||hidden||
  out = out.replace(/\|\|([^\n|]+?)\|\|/g, "<tg-spoiler>$1</tg-spoiler>");

  // Asterisk bold / italic (handles nested ***Title* (year):** cleanly)
  out = formatAsteriskEmphasis(out);

  // Underscore bold: __text__
  out = out.replace(/(?<!\w)__([^\n_]+?)__(?!\w)/g, "<b>$1</b>");

  // Strikethrough: ~~text~~
  out = out.replace(/~~([^\n~]+?)~~/g, "<s>$1</s>");

  // Italic: _text_ only outside word characters (preserves snake_case_identifiers)
  out = out.replace(/(?<!\w)_(?!\s)([^\n_]+?)(?<!\s)_(?!\w)/g, "<i>$1</i>");

  return out;
}

export function markdownToTelegramHtml(markdown: string): string {
  const placeholders: string[] = [];
  const hold = (html: string): string => {
    const token = `\uE000TGPH${placeholders.length}\uE001`;
    placeholders.push(html);
    return token;
  };

  // 1. Extract explicit <details><summary>...</summary>...</details> into expandable cards.
  let working = markdown
    .replace(/\r\n/g, "\n")
    .replace(
      /<details>\s*(?:<summary>([\s\S]*?)<\/summary>)?\s*([\s\S]*?)<\/details>/gi,
      (_m, rawSummary: string | undefined, rawBody: string) => {
        const summary = rawSummary?.trim();
        const bodyHtml = markdownToTelegramHtml(rawBody.trim());
        const header = summary ? `<b>${formatInline(escapeHtml(summary))}</b>\n` : "";
        return hold(`${header}<blockquote expandable>${bodyHtml}</blockquote>`);
      },
    );

  // 2. Extract fenced code blocks before escaping/parsing.
  working = working.replace(
    /```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g,
    (_m, lang: string, code: string) => {
      const trimmed = code.replace(/\n$/, "");
      const escaped = escapeHtml(trimmed);
      const html = lang
        ? `<pre><code class="language-${escapeAttr(lang)}">${escaped}</code></pre>`
        : `<pre><code>${escaped}</code></pre>`;
      return hold(html);
    },
  );

  // 3. Extract inline code spans.
  working = working.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    return hold(`<code>${escapeHtml(code)}</code>`);
  });

  // 4. Escape remaining HTML entities.
  working = escapeHtml(working);

  // 5. Process block-level Markdown line by line.
  const lines = working.split("\n");
  const rendered: string[] = [];
  let quoteBuf: string[] = [];

  const flushQuote = () => {
    if (quoteBuf.length === 0) return;
    const joined = quoteBuf.join("\n");
    const expandable =
      quoteBuf.length >= EXPANDABLE_QUOTE_LINES || joined.length >= EXPANDABLE_QUOTE_CHARS;
    const tag = expandable ? "<blockquote expandable>" : "<blockquote>";
    rendered.push(`${tag}${joined}</blockquote>`);
    quoteBuf = [];
  };

  for (const line of lines) {
    // Blockquotes (`> text`, already escaped to `&gt; text`)
    const quoteMatch = /^&gt;[ \t]?(.*)$/.exec(line);
    if (quoteMatch) {
      quoteBuf.push(formatInline(quoteMatch[1] ?? ""));
      continue;
    }
    flushQuote();

    // Drop pure horizontal rules (`---`, `***`, `___`)
    if (/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
      continue;
    }

    // Drop Markdown table separator rows (`| --- | :---: |`)
    if (/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/.test(line)) {
      continue;
    }

    // Simplify Markdown table rows (`| a | b |`) into compact mobile-friendly lines
    if (/^[ \t]*\|.+\|[ \t]*$/.test(line)) {
      const cells = line
        .trim()
        .slice(1, -1)
        .split("|")
        .map((c) => formatInline(c.trim()))
        .filter((c) => c.length > 0);
      if (cells.length > 0) {
        rendered.push(`• ${cells.join(" — ")}`);
      }
      continue;
    }

    // Headings (`# Title` .. `###### Title`) -> bold line
    const headingMatch = /^#{1,6}[ \t]+(.+?)[ \t]*#*$/.exec(line);
    if (headingMatch) {
      rendered.push(`<b>${formatInline(headingMatch[1] ?? "")}</b>`);
      continue;
    }

    // Unordered bullets (`- item`, `* item`, `+ item`) -> `• item`
    const bulletMatch = /^([ \t]*)[-*+][ \t]+(.+)$/.exec(line);
    if (bulletMatch) {
      const indent = (bulletMatch[1] ?? "").length >= 2 ? "  " : "";
      rendered.push(`${indent}• ${formatInline(bulletMatch[2] ?? "")}`);
      continue;
    }

    rendered.push(formatInline(line));
  }
  flushQuote();

  let html = rendered
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // 6. Restore placeholders.
  html = html.replace(/\uE000TGPH(\d+)\uE001/g, (_m, idx: string) => {
    return placeholders[Number(idx)] ?? "";
  });

  return html;
}
