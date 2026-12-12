import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { startWatchIngestServer } from "./ingest.ts";
import { WatchStore } from "./store.ts";

describe("Watch multi-host ingest and consolidation", () => {
  it("authenticates snapshots, consolidates multiple LAN hosts, and queries across them", async () => {
    const db = new Database(":memory:");
    const store = new WatchStore(db, { retentionDays: 14 });
    const token = "synthetic-watch-token-0123456789abcdef";
    const server = startWatchIngestServer({
      bind: "127.0.0.1",
      port: 0,
      token,
      store,
    });
    try {
      // Unauthenticated request rejected.
      const unauth = await fetch(`${server.url}/v1/watch/snapshot`, {
        method: "POST",
        body: "{}",
      });
      expect(unauth.status).toBe(401);

      // Push snapshot from host A (work machine: Slack + Linear).
      const hostA = await fetch(`${server.url}/v1/watch/snapshot`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          host: "work-laptop",
          sources: ["slack/work", "linear/work"],
          items: [
            {
              key: "item-1",
              at: new Date().toISOString(),
              priority: "high",
              category: "incident",
              reason: "API 502 spike reported in #incidents",
              notified: true,
              signals: [
                {
                  key: "sig-1",
                  kind: "slack",
                  source: "work",
                  channel: "#incidents",
                  author: "Pat",
                  time: new Date().toISOString(),
                  text: "Seeing 502s after deploy",
                },
              ],
            },
          ],
          followups: [
            {
              id: "fu-1",
              ask: "Review postmortem draft",
              priority: "high",
              status: "open",
              source: "slack/work",
            },
          ],
        }),
      });
      expect(hostA.status).toBe(200);

      // Push snapshot from host B (home Mac: GitHub + Mail).
      const hostB = await fetch(`${server.url}/v1/watch/snapshot`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          host: "home-mini",
          sources: ["github/personal", "mail/personal"],
          items: [
            {
              key: "item-2",
              at: new Date().toISOString(),
              priority: "normal",
              category: "pr",
              reason: "PR #42 approved and ready to merge",
              notified: false,
              signals: [
                {
                  key: "sig-2",
                  kind: "github",
                  source: "personal",
                  channel: "me/agent",
                  author: "Alex",
                  time: new Date().toISOString(),
                  text: "LGTM",
                },
              ],
            },
          ],
          followups: [],
        }),
      });
      expect(hostB.status).toBe(200);

      const hosts = store.listHosts();
      expect(hosts.map((h) => h.host).sort()).toEqual(["home-mini", "work-laptop"]);

      const highItems = store.queryItems({ minPriority: "high" });
      expect(highItems.length).toBe(1);
      expect(highItems[0]?.host).toBe("work-laptop");

      const ghItems = store.queryItems({ source: "github/personal" });
      expect(ghItems.length).toBe(1);
      expect(ghItems[0]?.host).toBe("home-mini");

      const openFollowups = store.queryFollowups({ status: "open" });
      expect(openFollowups.length).toBe(1);
      expect(openFollowups[0]?.ask).toBe("Review postmortem draft");
    } finally {
      server.stop();
      db.close();
    }
  });
});
