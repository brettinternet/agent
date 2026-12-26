import { describe, expect, test } from "bun:test";
import { formatUspMessageLink, rewriteEntryLinksForUsp, stripEntryLinks } from "./history-links.ts";

describe("history-links", () => {
  test("rewrites resolved entry citations and degrades unresolved ones to plain text", () => {
    let lookups = 0;
    const result = rewriteEntryLinksForUsp(
      "See [March 12 summary](entry:42), [same turn again](ENTRY:42), and [old turn](entry:99).",
      (entryId) => {
        lookups += 1;
        if (entryId === 42) return { messageId: "msg_abc123", seq: 17 };
        return null;
      },
    );

    expect(result).toBe(
      "See [March 12 summary](usp-msg:msg_abc123?seq=17), [same turn again](usp-msg:msg_abc123?seq=17), and old turn.",
    );
    // Repeated entryId in the same message hits the per-call cache.
    expect(lookups).toBe(2);
  });

  test("ignores entry citations inside fenced code blocks, inline code, images, and invalid IDs", () => {
    const input = [
      "Real: [note](entry:7)",
      "Inline: `[code](entry:7)` and ``[code2](entry:7)``",
      "Image: ![img](entry:7)",
      "Invalid: [zero](entry:0) [neg](entry:-1) [alpha](entry:abc)",
      "```md",
      "[fenced](entry:7)",
      "```",
      "~~~",
      "[tilde](entry:7)",
      "~~~",
    ].join("\n");

    const rewritten = rewriteEntryLinksForUsp(input, () => ({ messageId: "msg_7", seq: 3 }));
    expect(rewritten).toContain("Real: [note](usp-msg:msg_7?seq=3)");
    expect(rewritten).toContain("Inline: `[code](entry:7)` and ``[code2](entry:7)``");
    expect(rewritten).toContain("Image: ![img](entry:7)");
    expect(rewritten).toContain("Invalid: [zero](entry:0) [neg](entry:-1) [alpha](entry:abc)");
    expect(rewritten).toContain("[fenced](entry:7)");
    expect(rewritten).toContain("[tilde](entry:7)");
  });

  test("stripEntryLinks returns plain text and unique entry IDs in appearance order", () => {
    const stripped = stripEntryLinks(
      "Compare [first](entry:10), [second](entry:20), and [first again](entry:10). Keep `[code](entry:30)`.",
    );
    expect(stripped.text).toBe("Compare first, second, and first again. Keep `[code](entry:30)`.");
    expect(stripped.entryIds).toEqual([10, 20]);
  });

  test("formatUspMessageLink rejects unsafe message IDs and invalid seqs", () => {
    expect(formatUspMessageLink({ messageId: "msg_1.a-b", seq: 5 })).toBe(
      "usp-msg:msg_1.a-b?seq=5",
    );
    expect(formatUspMessageLink({ messageId: "msg/evil?x=1", seq: 5 })).toBeNull();
    expect(formatUspMessageLink({ messageId: "msg_1", seq: 0 })).toBeNull();
  });
});
