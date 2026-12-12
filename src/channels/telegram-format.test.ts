import { describe, expect, it } from "bun:test";
import { markdownToTelegramHtml } from "./telegram-format.ts";

describe("markdownToTelegramHtml", () => {
  it("converts headings, bold, italic, spoilers, bullets, quotes, code, and safe links cleanly", () => {
    const md = [
      "### Today's Summary",
      "",
      "- **Calendar**: 2 meetings with *Alex* (***urgent***)",
      "- Check `snake_case_var` and my_other_var ||hidden||",
      "- Link: [Docs](https://example.com/a?x=1&y=2) and [Bad](javascript:alert(1))",
      "",
      "> Remember to ship <fast> & clean",
      "",
      "---",
      "",
      "```ts",
      "const ok = a < b && c > d;",
      "```",
    ].join("\n");

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Today's Summary</b>");
    expect(html).toContain("• <b>Calendar</b>: 2 meetings with <i>Alex</i> (<b><i>urgent</i></b>)");
    expect(html).toContain(
      "<code>snake_case_var</code> and my_other_var <tg-spoiler>hidden</tg-spoiler>",
    );
    expect(html).toContain('<a href="https://example.com/a?x=1&amp;y=2">Docs</a>');
    expect(html).not.toContain("javascript:");
    expect(html).toContain("<blockquote>Remember to ship &lt;fast&gt; &amp; clean</blockquote>");
    expect(html).toContain(
      '<pre><code class="language-ts">const ok = a &lt; b &amp;&amp; c &gt; d;</code></pre>',
    );
    expect(html).not.toContain("###");
    expect(html).not.toContain("**");
    expect(html).not.toContain("---");
  });

  it("renders <details> and multi-line blockquotes as Telegram expandable cards", () => {
    const longQuote = ["> Line 1", "> Line 2", "> Line 3", "> Line 4"].join("\n");
    expect(markdownToTelegramHtml(longQuote)).toBe(
      "<blockquote expandable>Line 1\nLine 2\nLine 3\nLine 4</blockquote>",
    );

    const details = "<details><summary>Log tail</summary>\n- **err**: timeout\n</details>";
    expect(markdownToTelegramHtml(details)).toBe(
      "<b>Log tail</b>\n<blockquote expandable>• <b>err</b>: timeout</blockquote>",
    );
  });

  it("flattens Markdown tables and preserves arithmetic asterisks", () => {
    const md = [
      "| Service | Status |",
      "| --- | --- |",
      "| API | OK |",
      "",
      "Compute 2 * 3 * 4 quickly.",
    ].join("\n");
    const html = markdownToTelegramHtml(md);
    expect(html).toContain("• Service — Status");
    expect(html).toContain("• API — OK");
    expect(html).not.toContain("| --- |");
    expect(html).toContain("Compute 2 * 3 * 4 quickly.");
  });
});
