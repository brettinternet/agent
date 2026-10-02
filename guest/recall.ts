import type { ConversationId, Tx } from "@earendil-works/pi-durable";

export async function recall(
  tx: Tx,
  conversationId: ConversationId,
  args: { query: string; before?: number },
) {
  if (
    args.query.length < 1 ||
    args.query.length > 128 ||
    (args.before !== undefined &&
      (!Number.isSafeInteger(args.before) || args.before < 1))
  ) {
    throw new Error("Invalid recall bounds");
  }
  // The scope comes from the invocation, never model arguments or the cursor.
  const page = await tx.scanEntries(
    { conversationId },
    10,
    args.before === undefined ? undefined : { after: args.before },
  );
  const matches: { reference: string; excerpt: string }[] = [];
  for (const entry of page.items) {
    if (!["pi.user", "pi.assistant", "pi.tool-result"].includes(entry.kind))
      continue;
    const text = (entry.model ?? [])
      .flatMap((message) =>
        typeof message.content === "string"
          ? [message.content]
          : message.content
              .filter((block) => block.type === "text")
              .map((block) => block.text),
      )
      .join("\n");
    const index = text.toLowerCase().indexOf(args.query.toLowerCase());
    if (index !== -1)
      matches.push({
        reference: `${conversationId}:${entry.id}`,
        excerpt: text.slice(
          Math.max(0, index - 80),
          Math.max(0, index - 80) + 512,
        ),
      });
  }
  return { matches, next: page.next?.after ?? null };
}
