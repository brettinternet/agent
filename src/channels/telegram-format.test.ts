import { describe, expect, it } from "bun:test";
import { markdownToTelegramHtml, splitTelegramMessages, stripCopyTags } from "./telegram-format.ts";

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

  it("nests bold and italic asterisk combinations without overlapping HTML tags", () => {
    expect(markdownToTelegramHtml("- ***Title* (2024):** summary")).toBe(
      "• <b><i>Title</i> (2024):</b> summary",
    );
    expect(markdownToTelegramHtml("**Prefix *Title***")).toBe("<b>Prefix <i>Title</i></b>");
    expect(markdownToTelegramHtml("***One* and *Two***")).toBe("<b><i>One</i> and <i>Two</i></b>");
    expect(markdownToTelegramHtml("*italic **bold***")).toBe("<i>italic <b>bold</b></i>");
    expect(markdownToTelegramHtml("***bold** italic*")).toBe("<i><b>bold</b> italic</i>");
    expect(markdownToTelegramHtml("[**Docs**](https://example.com/*v1*)")).toBe(
      '<a href="https://example.com/*v1*"><b>Docs</b></a>',
    );
  });

  it("preserves tappable phone numbers for tel:/sms: links and strips USSD codes", () => {
    expect(markdownToTelegramHtml("Call [Oakridge Dental](tel:+1-555-0199)")).toBe(
      "Call Oakridge Dental (+1-555-0199)",
    );
    expect(markdownToTelegramHtml("Call [+1-555-0199](tel:+1-555-0199)")).toBe("Call +1-555-0199");
    expect(markdownToTelegramHtml("[Text Alex](sms:+15550199?body=Hi)")).toBe(
      "Text Alex (+15550199)",
    );
    expect(markdownToTelegramHtml("[Bad](tel:*#06#)")).toBe("Bad");
  });
});

describe("splitTelegramMessages and stripCopyTags", () => {
  it("splits commentary and <copy> blocks into ordered segments and drops empty blocks", () => {
    const reply = [
      "Here is a draft reply:",
      "",
      "<copy>",
      "Does `session/heartbeat/` have a backend endpoint? I think I only saw it in a closed PR.",
      "</copy>",
      "",
      "<copy>   </copy>",
      "",
      "Want a shorter version?",
      "",
      "<copy>Short version.</copy>",
    ].join("\n");

    expect(splitTelegramMessages(reply)).toEqual([
      { kind: "markdown", text: "Here is a draft reply:" },
      {
        kind: "copy",
        text: "Does `session/heartbeat/` have a backend endpoint? I think I only saw it in a closed PR.",
      },
      { kind: "markdown", text: "Want a shorter version?" },
      { kind: "copy", text: "Short version." },
    ]);
  });

  it("ignores <copy> tags inside fenced code blocks", () => {
    const reply = ["Example:", "```html", "<copy>literal</copy>", "```"].join("\n");
    expect(splitTelegramMessages(reply)).toEqual([{ kind: "markdown", text: reply }]);
    expect(stripCopyTags(reply)).toBe(reply);
  });

  it("strips <copy> tags cleanly for non-Telegram channels", () => {
    const reply = 'Draft:\n<copy title="Team update">Hello team.</copy>\nLet me know.';
    expect(stripCopyTags(reply)).toBe("Draft:\n\nHello team.\n\nLet me know.");
    expect(splitTelegramMessages(reply)).toEqual([
      { kind: "markdown", text: "Draft:" },
      { kind: "copy", text: "Hello team.", title: "Team update" },
      { kind: "markdown", text: "Let me know." },
    ]);
  });

  it("parses optional channel, to, and subject attributes on <copy> while stripping them cleanly", () => {
    const reply = [
      "Ready to send:",
      '<copy title="Email Alex" channel="email" to="alex@example.com" subject="Q3 Launch">Hi Alex, all set.</copy>',
      "<copy channel='sms' to='+15550199'>On my way!</copy>",
    ].join("\n\n");

    expect(splitTelegramMessages(reply)).toEqual([
      { kind: "markdown", text: "Ready to send:" },
      {
        kind: "copy",
        text: "Hi Alex, all set.",
        title: "Email Alex",
        channel: "email",
        to: "alex@example.com",
        subject: "Q3 Launch",
      },
      {
        kind: "copy",
        text: "On my way!",
        channel: "sms",
        to: "+15550199",
      },
    ]);
    expect(stripCopyTags(reply)).toBe("Ready to send:\n\nHi Alex, all set.\n\nOn my way!");
  });
});
