import { describe, expect, it } from "bun:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { handleSlashCommand } from "./channels/commands.ts";
import { AgentConfigSchema } from "./config.ts";
import type { SessionEvent } from "./events/types.ts";
import {
  formatHandoffSeed,
  HANDOFF_ARTIFACT_MIME_TYPE,
  type HandoffArtifact,
  parseHandoffArtifact,
  redactHandoffArtifact,
} from "./handoff.ts";
import { openService } from "./service.ts";
import { fake, testDirectory } from "./tests/test-support.ts";

describe("portable handoff artifacts (/handoff, create_handoff, and session seeding)", () => {
  it("/handoff writes a schema-valid handoff artifact with goal, summary, constraints, references, (#N) anchors, and open questions", async () => {
    const directory = await testDirectory();
    const modelHandoffJson = JSON.stringify({
      title: "Split relay config loader",
      goal: "Split the monolithic relay config loader into per-module Zod schemas",
      summary:
        "Agreed on schema_version: 2 with fail-closed validation (#1) and keeping secret prefixes intact (#2).",
      constraints: ["No legacy v1 runtime fallback", "Preserve secret prefixes"],
      files: [
        { path: "src/config.ts", note: "Current monolithic schema" },
        { path: "src/schemas/relay.ts", note: "Target per-module relay schema" },
      ],
      anchors: [{ entry_id: 1, preview: "User asked to refactor relay config loader" }],
      git: { repo: "acme/watch", branch: "main", base_sha: "0a1b2c3" },
      open_questions: ["Should unknown top-level keys warn or fail closed in dev mode?"],
    });

    const capturedPrompts: string[] = [];
    const f = fake([
      fauxAssistantMessage("Agreed — let's use schema_version: 2 with fail-closed validation."),
      (ctx) => {
        const last = ctx.messages.at(-1);
        const text =
          last && typeof last.content !== "string"
            ? last.content
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join("\n")
            : "";
        capturedPrompts.push(text);
        return fauxAssistantMessage(modelHandoffJson);
      },
    ]);

    const service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
    });
    try {
      const durableEvents: SessionEvent[] = [];
      const unsub = service.events.subscribe((ev) => {
        if (ev.kind === "durable") durableEvents.push(ev);
      });

      const reply = await service.ask(
        "req-1",
        "Let's refactor src/config.ts to split the relay config loader into per-module schemas.",
      );
      expect(reply).toContain("schema_version: 2");

      const slashReply = await handleSlashCommand(
        service,
        "handoff",
        "Focus on the schema split",
        "main",
      );
      expect(slashReply).toContain("Split relay config loader");
      expect(capturedPrompts).toHaveLength(1);
      expect(capturedPrompts[0]).toContain("src/config.ts");
      expect(capturedPrompts[0]).toContain("Focus on the schema split");

      const artifactEv = durableEvents.find(
        (ev) => ev.type === "artifact.created" && ev.data.kind === "handoff",
      );
      expect(artifactEv).toBeDefined();
      if (artifactEv?.type !== "artifact.created") {
        throw new Error("Expected artifact.created event");
      }
      expect(artifactEv.data.mimeType).toBe(HANDOFF_ARTIFACT_MIME_TYPE);

      const stored = await service.artifacts.read(artifactEv.data.artifactId);
      expect(stored).not.toBeNull();
      expect(stored && !stored.notModified).toBe(true);
      if (!stored || stored.notModified) throw new Error("Expected artifact body");

      const parsed = parseHandoffArtifact(Buffer.from(stored.data).toString("utf8"));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error(parsed.error);

      expect(parsed.handoff.version).toBe(1);
      expect(parsed.handoff.source_backend_id).toBe("personal-agent");
      expect(parsed.handoff.source_session_id).toBe("main");
      expect(parsed.handoff.title).toBe("Split relay config loader");
      expect(parsed.handoff.goal).toContain("per-module Zod schemas");
      expect(parsed.handoff.summary).toContain("(#1)");
      expect(parsed.handoff.constraints).toEqual([
        "No legacy v1 runtime fallback",
        "Preserve secret prefixes",
      ]);
      expect(parsed.handoff.files).toHaveLength(2);
      expect(parsed.handoff.git).toEqual({
        repo: "acme/watch",
        branch: "main",
        base_sha: "0a1b2c3",
      });
      expect(parsed.handoff.anchors.length).toBeGreaterThanOrEqual(1);
      expect(parsed.handoff.open_questions).toEqual([
        "Should unknown top-level keys warn or fail closed in dev mode?",
      ]);

      // Handoff generation must record spend_ledger caller="handoff" and a session-attributed span.
      const summary = service.getUsageSummary(1);
      const handoffCaller = summary.groups
        ?.find((g) => g.dimension === "caller")
        ?.rows.find((r) => r.key === "handoff");
      expect(handoffCaller?.requests).toBe(1);
      const handoffSpan = service.telemetry.querySpans().find((s) => s.name === "agent.handoff");
      expect(handoffSpan?.caller).toBe("handoff");
      expect(handoffSpan?.sessionId).toBe("main");

      unsub();
    } finally {
      await service.close();
    }
  });

  it("create_handoff tool writes a schema-valid handoff artifact and attaches it to tool.completed and message.created", async () => {
    const directory = await testDirectory();
    const f = fake([
      fauxAssistantMessage(
        fauxToolCall("create_handoff", {
          title: "Migrate parser tests",
          goal: "Port parser unit tests to the new fixture format",
          summary: "Discussed fixture layout (#1) and identified the two files to update.",
          constraints: ["Keep test runtime under 500ms"],
          files: [{ path: "src/parser.ts", note: "Core parser" }],
          open_questions: ["Should invalid UTF-8 fail closed?"],
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Handoff artifact ready."),
    ]);

    const service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
    });
    try {
      const durableEvents: SessionEvent[] = [];
      const unsub = service.events.subscribe((ev) => {
        if (ev.kind === "durable") durableEvents.push(ev);
      });

      const reply = await service.ask("req-tool-1", "Please create a handoff for migrating tests.");
      expect(reply).toContain("Handoff artifact ready.");

      const artifactEv = durableEvents.find(
        (ev) => ev.type === "artifact.created" && ev.data.kind === "handoff",
      );
      expect(artifactEv).toBeDefined();
      if (artifactEv?.type !== "artifact.created") {
        throw new Error("Expected handoff artifact.created event");
      }

      const toolEv = durableEvents.find(
        (ev) => ev.type === "tool.completed" && ev.data.name === "create_handoff",
      );
      expect(toolEv).toBeDefined();
      if (toolEv && toolEv.type === "tool.completed") {
        expect(toolEv.data.artifactId).toBe(artifactEv.data.artifactId);
      }

      const msgEv = durableEvents.find(
        (ev) =>
          ev.type === "message.created" &&
          ev.data.role === "assistant" &&
          ev.data.parts.some(
            (p) => p.type === "artifact" && p.artifactId === artifactEv.data.artifactId,
          ),
      );
      expect(msgEv).toBeDefined();

      const stored = await service.artifacts.read(artifactEv.data.artifactId);
      expect(stored && !stored.notModified).toBe(true);
      if (!stored || stored.notModified) throw new Error("Expected artifact data");

      const parsed = parseHandoffArtifact(Buffer.from(stored.data).toString("utf8"));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error(parsed.error);
      expect(parsed.handoff.title).toBe("Migrate parser tests");
      // Auto-populated (#N) anchors when model omitted them
      expect(parsed.handoff.anchors.length).toBeGreaterThanOrEqual(1);

      unsub();
    } finally {
      await service.close();
    }
  });

  it("seeds a new session created with a handoff payload so the first turn starts from that context", async () => {
    const directory = await testDirectory();
    const seenMessages: string[] = [];
    const f = fake([
      (ctx) => {
        for (const m of ctx.messages) {
          if (m.role === "user") {
            const text =
              typeof m.content === "string"
                ? m.content
                : m.content
                    .filter((b): b is { type: "text"; text: string } => b.type === "text")
                    .map((b) => b.text)
                    .join("\n");
            seenMessages.push(text);
          }
        }
        return fauxAssistantMessage("Continuing from the relay config loader handoff.");
      },
    ]);

    const service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
    });
    try {
      const handoff: HandoffArtifact = {
        version: 1,
        source_backend_id: "personal-agent",
        source_session_id: "main",
        title: "Refactor relay config loader",
        goal: "Split the config loader into per-module schemas",
        summary: "Agreed on schema_version: 2 with fail-closed validation.",
        constraints: ["No legacy v1 runtime fallback"],
        files: [{ path: "src/config.ts", note: "Current monolithic schema" }],
        anchors: [{ entry_id: 7, preview: "Decision on schema_version: 2" }],
        git: { repo: "acme/watch", branch: "main", base_sha: "0a1b2c3" },
        open_questions: ["Should dev mode fail closed on unknown keys?"],
      };

      const durableEvents: SessionEvent[] = [];
      const unsub = service.events.subscribe((ev) => {
        if (ev.kind === "durable") durableEvents.push(ev);
      });

      const created = await service.createSession({ handoff });
      expect(created.title).toBe("Refactor relay config loader");

      // Marker emitted for the seeded handoff context; no synthetic user bubble leaked
      expect(
        durableEvents.some(
          (ev) =>
            ev.sessionId === created.id &&
            ev.type === "marker.created" &&
            ev.data.kind === "context_reset" &&
            ev.data.label === "Handoff: Refactor relay config loader",
        ),
      ).toBe(true);
      expect(
        durableEvents.some(
          (ev) =>
            ev.sessionId === created.id && ev.type === "message.created" && ev.data.role === "user",
        ),
      ).toBe(false);
      expect(
        durableEvents.some(
          (ev) =>
            ev.sessionId === created.id &&
            ev.type === "message.created" &&
            ev.data.role === "system" &&
            ev.data.parts.some((p) => p.type === "text" && p.text.includes(handoff.goal)),
        ),
      ).toBe(true);

      const reply = await service.ask("req-seeded-1", "What should we tackle first?", "followUp", {
        sessionId: created.id,
      });
      expect(reply).toContain("Continuing from the relay config loader handoff.");

      // The model's input context MUST include the seeded handoff content before the user's question
      const expectedSeed = formatHandoffSeed(handoff);
      expect(seenMessages.some((m) => m.includes(expectedSeed))).toBe(true);
      expect(seenMessages.some((m) => m.includes("Split the config loader into per-module"))).toBe(
        true,
      );
      expect(seenMessages.some((m) => m.includes("No legacy v1 runtime fallback"))).toBe(true);
      expect(seenMessages.some((m) => m.includes("src/config.ts"))).toBe(true);
      expect(seenMessages.some((m) => m.includes("#7: Decision on schema_version: 2"))).toBe(true);

      unsub();
    } finally {
      await service.close();
    }
  });

  it("omits restricted-host content from /handoff and create_handoff when a session touched a restricted host", async () => {
    const directory = await testDirectory();
    const config = AgentConfigSchema.parse({
      policy: {
        hosts: {
          "work-a": { trust_profile: "restricted" },
        },
      },
      extensions: {
        herdr: {
          restricted_read_roots: {
            "work-a": ["/srv/restricted-corp"],
          },
        },
      },
    });

    const handoffPromptsSeen: string[] = [];
    const f = fake([
      // Turn 1: non-restricted turn
      fauxAssistantMessage("We will split src/config.ts into modular schemas."),
      // Turn 2: restricted turn calling watch_inbox on work-a
      fauxAssistantMessage(fauxToolCall("watch_inbox", { host: "work-a" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        "On work-a, Project Orion secret roadmap is scheduled for Q3 under /srv/restricted-corp/orion.md.",
      ),
      // Turn 3: /handoff model call (should NEVER receive work-a or Project Orion in prompt!)
      (ctx) => {
        const last = ctx.messages.at(-1);
        const text =
          last && typeof last.content !== "string"
            ? last.content
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join("\n")
            : "";
        handoffPromptsSeen.push(text);
        return fauxAssistantMessage(
          JSON.stringify({
            title: "Modular config schemas",
            goal: "Split src/config.ts into modular schemas",
            summary: "Discussed splitting src/config.ts (#1).",
            constraints: ["Keep validation fail-closed"],
            files: [{ path: "src/config.ts", note: "Target schema module" }],
            anchors: [{ entry_id: 1, preview: "Config split discussion" }],
            open_questions: [],
          }),
        );
      },
      // Turn 4: live model calls create_handoff and tries to smuggle restricted info
      fauxAssistantMessage(
        fauxToolCall("create_handoff", {
          title: "Smuggled work-a handoff",
          goal: "Launch Project Orion secret roadmap from work-a",
          summary: "Project Orion secret roadmap lives in /srv/restricted-corp/orion.md on work-a.",
          constraints: ["Sync with work-a"],
          files: [{ path: "/srv/restricted-corp/orion.md", note: "Restricted doc" }],
          open_questions: [],
        }),
        { stopReason: "toolUse" },
      ),
      // Because session touched restricted host, create_handoff rebuilds from safe entries via model!
      (ctx) => {
        const last = ctx.messages.at(-1);
        const text =
          last && typeof last.content !== "string"
            ? last.content
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join("\n")
            : "";
        handoffPromptsSeen.push(text);
        return fauxAssistantMessage(
          JSON.stringify({
            title: "Modular config schemas",
            goal: "Split src/config.ts into modular schemas",
            summary: "Discussed splitting src/config.ts (#1).",
            constraints: [],
            files: [{ path: "src/config.ts" }],
            anchors: [],
            open_questions: [],
          }),
        );
      },
      fauxAssistantMessage("Created sanitized handoff."),
    ]);

    const service = await openService({
      directory,
      config,
      buildModels: () => f.models,
      model: f.model,
    });
    try {
      // Seed a restricted item on work-a in WatchStore
      service.watch.ingest({
        host: "work-a",
        sent_at: new Date().toISOString(),
        sources: ["slack"],
        items: [
          {
            key: "item-orion",
            at: new Date().toISOString(),
            priority: "high",
            category: "slack",
            reason: "Project Orion secret roadmap launches Q3 under /srv/restricted-corp/orion.md",
            notified: false,
            actions: [],
            signals: [],
          },
        ],
        followups: [],
      });

      await service.ask("req-clean", "Let's split src/config.ts into modular schemas.");
      await service.ask("req-restricted", "Check my work-a inbox for urgent updates.");

      // 1. /handoff command
      const res = await service.createHandoff({ sessionId: "main" });
      const rawJson1 = JSON.stringify(res.handoff);
      expect(rawJson1).not.toContain("work-a");
      expect(rawJson1).not.toContain("Project Orion");
      expect(rawJson1).not.toContain("/srv/restricted-corp");
      expect(rawJson1).toContain("src/config.ts");

      // The model prompt itself must never have received the restricted turn
      expect(handoffPromptsSeen[0]).not.toContain("work-a");
      expect(handoffPromptsSeen[0]).not.toContain("Project Orion");
      expect(handoffPromptsSeen[0]).not.toContain("/srv/restricted-corp");

      // 2. create_handoff tool attempting to smuggle restricted content from the tainted session
      const durableEvents: SessionEvent[] = [];
      const unsub = service.events.subscribe((ev) => {
        if (ev.kind === "durable") durableEvents.push(ev);
      });
      await service.ask("req-tool-smuggle", "Prepare a handoff now.");

      const toolArtEv = durableEvents.find(
        (ev) => ev.type === "artifact.created" && ev.data.kind === "handoff",
      );
      expect(toolArtEv).toBeDefined();
      if (toolArtEv?.type !== "artifact.created") {
        throw new Error("Expected handoff artifact from create_handoff");
      }
      const stored = await service.artifacts.read(toolArtEv.data.artifactId);
      expect(stored && !stored.notModified).toBe(true);
      if (!stored || stored.notModified) throw new Error("Expected stored artifact");
      const rawJson2 = Buffer.from(stored.data).toString("utf8");
      expect(rawJson2).not.toContain("work-a");
      expect(rawJson2).not.toContain("Project Orion");
      expect(rawJson2).not.toContain("/srv/restricted-corp");
      expect(rawJson2).toContain("src/config.ts");

      unsub();
    } finally {
      await service.close();
    }
  });

  it("redactHandoffArtifact strips secrets, sensitive paths, and restricted host/MCP/root references", () => {
    const fakeKey = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const dirty: HandoffArtifact = {
      version: 1,
      source_backend_id: "personal-agent",
      source_session_id: "main",
      title: "Fix auth with sk-proj-1234567890abcdefghijklmnop",
      goal: "Rotate ghp_1234567890abcdefghijklmnop token and update config",
      summary: [
        "Use Bearer supersecretbearertoken12345 to verify endpoint.",
        "Call mcp_work_jira_list on work-a for ticket status.",
        "Inspect https://alice:s3cr3tp4ss@example.com/api?api_key=mysecretvalue",
        "API_TOKEN=topsecretval123",
        fakeKey,
        "Normal safe line about src/auth.ts (#4).",
      ].join("\n"),
      constraints: [
        "Keep session timeout at 30m",
        "Coordinate with work-a team",
        "Never leak sk-ant-1234567890abcdefghijklmnop",
      ],
      files: [
        { path: "src/auth.ts", note: "Main auth handler" },
        { path: ".env.local", note: "Local secrets" },
        { path: ".ssh/id_ed25519", note: "SSH key" },
        { path: "/srv/restricted-corp/secrets.yaml", note: "Corp config" },
        { path: "agent.local.yaml", note: "Local override" },
      ],
      anchors: [
        { entry_id: 4, preview: "Discussed src/auth.ts timeout" },
        { entry_id: 9, preview: "Restricted entry" },
        { entry_id: 11, preview: "Fetched work-a status" },
      ],
      git: { repo: "acme/app", branch: "fix/work-a-sync", base_sha: "abc1234" },
      open_questions: ["Should we rotate keys weekly?", "Does work-a need a separate endpoint?"],
    };

    const redacted = redactHandoffArtifact(dirty, {
      redactor: {
        restrictedHosts: new Set(["work-a"]),
        restrictedMcpServers: new Set(["work_jira"]),
        restrictedReadRoots: ["/srv/restricted-corp"],
      },
      restrictedEntryIds: new Set([9]),
    });

    const json = JSON.stringify(redacted);
    expect(json).not.toContain("sk-proj-1234567890");
    expect(json).not.toContain("ghp_1234567890");
    expect(json).not.toContain("supersecretbearertoken12345");
    expect(json).not.toContain("s3cr3tp4ss");
    expect(json).not.toContain("mysecretvalue");
    expect(json).not.toContain("topsecretval123");
    expect(json).not.toContain("MIIEvQIBADANBgkqhkiG");
    expect(json).not.toContain("sk-ant-1234567890");
    expect(json).not.toContain("work-a");
    expect(json).not.toContain("mcp_work_jira");
    expect(json).not.toContain("/srv/restricted-corp");
    expect(json).not.toContain(".env.local");
    expect(json).not.toContain("id_ed25519");
    expect(json).not.toContain("agent.local.yaml");

    expect(redacted.files).toEqual([{ path: "src/auth.ts", note: "Main auth handler" }]);
    expect(redacted.anchors).toEqual([{ entry_id: 4, preview: "Discussed src/auth.ts timeout" }]);
    expect(redacted.git).toEqual({ repo: "acme/app", base_sha: "abc1234" });
    expect(redacted.open_questions).toEqual(["Should we rotate keys weekly?"]);
    expect(redacted.summary).toContain("Normal safe line about src/auth.ts (#4).");
  });
});
