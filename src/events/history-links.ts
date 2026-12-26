/**
 * Channel-agnostic resolver for model-emitted historical message citations:
 * `[label](entry:<entryId>)` -> channel-native link or plain text.
 *
 * - Fast-path O(1) bailout when no `entry:` token is present.
 * - Single-pass scanner that skips fenced code blocks and inline code spans.
 */

export interface ResolvedHistoryMessageTarget {
  readonly messageId: string;
  readonly seq: number;
}

const ENTRY_HINT_RE = /entry:\s*[1-9]\d*/i;
const VALID_MESSAGE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export const USP_MESSAGE_LINK_SCHEME = "usp-msg:";

export function formatUspMessageLink(target: ResolvedHistoryMessageTarget): string | null {
  if (!VALID_MESSAGE_ID_RE.test(target.messageId)) return null;
  if (!Number.isSafeInteger(target.seq) || target.seq < 1) return null;
  return `${USP_MESSAGE_LINK_SCHEME}${target.messageId}?seq=${target.seq}`;
}

interface EntryLinkSpan {
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly entryId: number;
}

function isLineStart(text: string, index: number): boolean {
  return index === 0 || text.charCodeAt(index - 1) === 10;
}

function matchFenceOpen(text: string, index: number): { char: string; count: number } | null {
  let i = index;
  let spaces = 0;
  while (i < text.length && spaces < 3 && text.charCodeAt(i) === 32) {
    i += 1;
    spaces += 1;
  }
  const ch = text[i];
  if (ch !== "`" && ch !== "~") return null;
  let count = 0;
  while (i + count < text.length && text[i + count] === ch) {
    count += 1;
  }
  if (count < 3) return null;
  return { char: ch, count };
}

function findFenceCloseEnd(text: string, from: number, char: string, minCount: number): number {
  let i = from;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    const lineEnd = nl === -1 ? text.length : nl;
    let p = i;
    let spaces = 0;
    while (p < lineEnd && spaces < 3 && text.charCodeAt(p) === 32) {
      p += 1;
      spaces += 1;
    }
    let count = 0;
    while (p + count < lineEnd && text[p + count] === char) {
      count += 1;
    }
    if (count >= minCount) {
      let tail = p + count;
      while (tail < lineEnd && (text[tail] === " " || text[tail] === "\t" || text[tail] === "\r")) {
        tail += 1;
      }
      if (tail === lineEnd) {
        return nl === -1 ? text.length : nl + 1;
      }
    }
    if (nl === -1) return text.length;
    i = nl + 1;
  }
  return text.length;
}

function scanEntryLinks(text: string): EntryLinkSpan[] {
  if (!ENTRY_HINT_RE.test(text)) return [];
  const spans: EntryLinkSpan[] = [];
  let i = 0;

  while (i < text.length) {
    // Skip fenced code blocks at line start.
    if (isLineStart(text, i)) {
      const fence = matchFenceOpen(text, i);
      if (fence) {
        const nl = text.indexOf("\n", i);
        if (nl === -1) break;
        i = findFenceCloseEnd(text, nl + 1, fence.char, fence.count);
        continue;
      }
    }

    const ch = text[i];

    // Skip inline code spans (`...`, ``...``, etc.).
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const needle = "`".repeat(ticks);
      const close = text.indexOf(needle, i + ticks);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }

    // Match `[label](entry:<id>)` (ignore image syntax `![alt](...)`).
    if (ch === "[" && (i === 0 || text[i - 1] !== "!")) {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const label = text.slice(i + 1, closeBracket);
        if (label.length > 0 && !label.includes("\n") && !label.includes("[")) {
          const closeParen = text.indexOf(")", closeBracket + 2);
          if (closeParen !== -1) {
            const rawTarget = text.slice(closeBracket + 2, closeParen).trim();
            const match = /^entry:\s*([1-9]\d*)$/i.exec(rawTarget);
            if (match?.[1]) {
              const entryId = Number(match[1]);
              if (Number.isSafeInteger(entryId) && entryId > 0) {
                spans.push({
                  start: i,
                  end: closeParen + 1,
                  label,
                  entryId,
                });
                i = closeParen + 1;
                continue;
              }
            }
          }
        }
      }
    }

    i += 1;
  }

  return spans;
}

/**
 * Rewrites `[label](entry:<id>)` citations outside code blocks/spans into
 * `[label](usp-msg:<messageId>?seq=<seq>)`, or degrades unresolved citations
 * cleanly to plain `label`.
 */
export function rewriteEntryLinksForUsp(
  text: string,
  resolve: (entryId: number) => ResolvedHistoryMessageTarget | null,
): string {
  const spans = scanEntryLinks(text);
  if (spans.length === 0) return text;

  const cache = new Map<number, string | null>();
  let out = "";
  let cursor = 0;

  for (const span of spans) {
    out += text.slice(cursor, span.start);
    let href = cache.get(span.entryId);
    if (href === undefined) {
      const resolved = resolve(span.entryId);
      href = resolved ? formatUspMessageLink(resolved) : null;
      cache.set(span.entryId, href);
    }
    out += href ? `[${span.label}](${href})` : span.label;
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * Strips `[label](entry:<id>)` citations to plain `label` (for channels without
 * arbitrary in-chat deep links such as Telegram 1:1 DMs) and returns the unique
 * referenced entry IDs in order of first appearance.
 */
export function stripEntryLinks(text: string): {
  readonly text: string;
  readonly entryIds: readonly number[];
} {
  const spans = scanEntryLinks(text);
  if (spans.length === 0) return { text, entryIds: [] };

  const seen = new Set<number>();
  const entryIds: number[] = [];
  let out = "";
  let cursor = 0;

  for (const span of spans) {
    out += text.slice(cursor, span.start);
    out += span.label;
    cursor = span.end;
    if (!seen.has(span.entryId)) {
      seen.add(span.entryId);
      entryIds.push(span.entryId);
    }
  }
  out += text.slice(cursor);
  return { text: out, entryIds };
}
