import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatArtifactHandleUri, putDerivedArtifact } from "../artifacts/handles.ts";
import { ArtifactStore } from "../artifacts/store.ts";
import { openMcpBridge } from "../mcp/bridge.ts";
import { McpServerConfigSchema } from "../mcp/config.ts";
import { PolicyGate } from "../policy/gate.ts";
import { runSandboxIsolationChecks } from "./isolation.ts";
import { runSandboxedScript } from "./runner.ts";
import { startSandboxServer } from "./server.ts";

describe("compute sandbox sidecar (BL-78)", () => {
  describe("config and isolation checks", () => {
    it("rejects sandbox: true with stdio transport so the agent never spawns a local sandbox", () => {
      const parsed = McpServerConfigSchema.safeParse({
        enabled: true,
        sandbox: true,
        command: ["bun", "run", "src/sandbox/server.ts"],
        allow_tools: ["run_script"],
      });
      expect(parsed.success).toBe(false);
    });

    it("passes isolation checks when egress, state mounts, env secrets, root, sockets, and inner sandbox are clean", async () => {
      const report = await runSandboxIsolationChecks({
        env: { PATH: "/usr/bin:/bin", SANDBOX_PORT: "8780" },
        uid: 10001,
        probeTcp: async () => ({ connected: false, reason: "ENETUNREACH" }),
        pathExists: () => false,
        probeInnerSandbox: () => ({
          ok: true,
          kind: "landlock",
          detail: "Linux Landlock LSM per-request sandbox active (landlock-abi=4)",
        }),
      });

      expect(report.ok).toBe(true);
      expect(report.uid).toBe(10001);
      expect(report.checks.every((c) => c.ok)).toBe(true);
      const byName = new Map(report.checks.map((c) => [c.name, c]));
      expect(byName.get("inner_sandbox")?.ok).toBe(true);
    });

    it("fails isolation checks when egress, state mounts, secrets, root, container sockets, or inner sandbox fail", async () => {
      const report = await runSandboxIsolationChecks({
        env: {
          PATH: "/usr/bin:/bin",
          ANTHROPIC_API_KEY: "test-placeholder-never-printed",
        },
        uid: 0,
        probeTcp: async () => ({ connected: true, reason: "connected" }),
        pathExists: (p) => p === "/app/.state" || p === "/var/run/docker.sock",
        probeInnerSandbox: () => ({
          ok: false,
          kind: "none",
          detail: "per-request sandbox cannot start (bwrap: EPERM; landlock: ENOSYS)",
        }),
      });

      expect(report.ok).toBe(false);
      const byName = new Map(report.checks.map((c) => [c.name, c]));
      expect(byName.get("egress")?.ok).toBe(false);
      expect(byName.get("state_mounts")?.ok).toBe(false);
      expect(byName.get("env_secrets")?.ok).toBe(false);
      expect(byName.get("env_secrets")?.detail).toContain("ANTHROPIC_API_KEY");
      expect(byName.get("env_secrets")?.detail).not.toContain("test-placeholder-never-printed");
      expect(byName.get("unprivileged_user")?.ok).toBe(false);
      expect(byName.get("container_runtime")?.ok).toBe(false);
      expect(byName.get("inner_sandbox")?.ok).toBe(false);
      expect(byName.get("inner_sandbox")?.detail).toContain("cannot start");
    });
  });

  describe("per-request isolation and resource limits", () => {
    it("refuses to run as root (uid 0)", async () => {
      await expect(
        runSandboxedScript(
          { runtime: "sh", script: "echo hi", inputs: [] },
          { uid: 0, enableBwrap: false },
        ),
      ).rejects.toThrow(/root/i);
    });

    it("fails closed when the per-request inner sandbox cannot start", async () => {
      const failedProbe = () => ({
        ok: false as const,
        kind: "none" as const,
        detail: "per-request sandbox cannot start (bwrap: EPERM; landlock: ENOSYS)",
      });

      await expect(
        runSandboxedScript(
          { runtime: "sh", script: "echo should-not-run", inputs: [] },
          { probeInnerSandbox: failedProbe },
        ),
      ).rejects.toThrow(/refuses to run.*per-request sandbox cannot start/i);

      const server = startSandboxServer({
        runOptions: { probeInnerSandbox: failedProbe },
        isolationOptions: {
          env: { PATH: "/usr/bin:/bin" },
          uid: 10001,
          probeTcp: async () => ({ connected: false, reason: "ENETUNREACH" }),
          pathExists: () => false,
          probeInnerSandbox: failedProbe,
        },
      });
      try {
        const res = await fetch(server.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "run_script", arguments: { runtime: "sh", script: "echo nope" } },
          }),
        });
        const payload = (await res.json()) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        expect(payload.result?.isError).toBe(true);
        expect(payload.result?.content?.[0]?.text).toContain("refuses to run");
      } finally {
        server.stop();
      }
    });

    it("uses a fresh, cleaned working directory per request and strips parent secrets from child env", async () => {
      const scratchRoot = await mkdtemp(join(tmpdir(), "agent-sandbox-fresh-"));
      const prevKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = "leaked-secret-must-not-appear";
      try {
        const first = await runSandboxedScript(
          {
            runtime: "sh",
            script: 'echo "secret_val=$ANTHROPIC_API_KEY"; echo "leftover" > leftover.txt; pwd',
            inputs: [],
          },
          { scratchRoot, enableBwrap: false },
        );
        expect(first.ok).toBe(true);
        expect(first.stdout).toContain("secret_val=\n");
        expect(first.stdout).not.toContain("leaked-secret-must-not-appear");
        // Working directory must be removed after request completes.
        expect(existsSync(join(scratchRoot, first.workDirName))).toBe(false);

        const second = await runSandboxedScript(
          {
            runtime: "sh",
            script: 'if [ -f leftover.txt ]; then echo "LEAKED"; else echo "CLEAN"; fi',
            inputs: [],
          },
          { scratchRoot, enableBwrap: false },
        );
        expect(second.ok).toBe(true);
        expect(second.stdout.trim()).toBe("CLEAN");
        expect(second.workDirName).not.toBe(first.workDirName);
      } finally {
        if (prevKey === undefined) {
          delete process.env.ANTHROPIC_API_KEY;
        } else {
          process.env.ANTHROPIC_API_KEY = prevKey;
        }
        await rm(scratchRoot, { recursive: true, force: true });
      }
    });

    it("enforces CPU limit", async () => {
      const result = await runSandboxedScript(
        {
          runtime: "sh",
          script: "while :; do :; done",
          inputs: [],
          limits: { cpuSeconds: 1, timeoutMs: 8_000 },
        },
        { enableBwrap: false },
      );
      expect(result.ok).toBe(false);
      expect(result.limitExceeded).toBe("cpu");
    });

    it("enforces memory limit", async () => {
      const result = await runSandboxedScript(
        {
          runtime: "python",
          script: [
            "import time",
            "chunks = []",
            "for _ in range(120):",
            "    chunks.append(bytearray(1024 * 1024))",
            "time.sleep(2)",
          ].join("\n"),
          inputs: [],
          limits: { memoryMb: 32, timeoutMs: 8_000 },
        },
        { enableBwrap: false, watchdogIntervalMs: 20 },
      );
      expect(result.ok).toBe(false);
      expect(result.limitExceeded).toBe("memory");
    });

    it("enforces process limit", async () => {
      const result = await runSandboxedScript(
        {
          runtime: "sh",
          script: "for i in 1 2 3 4 5 6; do sleep 5 & done; wait",
          inputs: [],
          limits: { maxProcesses: 2, timeoutMs: 5_000 },
        },
        { enableBwrap: false, watchdogIntervalMs: 20 },
      );
      expect(result.ok).toBe(false);
      expect(result.limitExceeded).toBe("processes");
    });

    it("enforces wall-clock time limit", async () => {
      const result = await runSandboxedScript(
        {
          runtime: "sh",
          script: "sleep 5",
          inputs: [],
          limits: { timeoutMs: 250 },
        },
        { enableBwrap: false },
      );
      expect(result.ok).toBe(false);
      expect(result.limitExceeded).toBe("time");
    });

    it("enforces scratch quota limit for both single large files and multiple small files", async () => {
      const singleFile = await runSandboxedScript(
        {
          runtime: "python",
          script: 'open("big.bin", "wb").write(b"x" * (128 * 1024))',
          inputs: [],
          limits: { scratchBytes: 16 * 1024, timeoutMs: 5_000 },
        },
        { enableBwrap: false, watchdogIntervalMs: 20 },
      );
      expect(singleFile.ok).toBe(false);
      expect(singleFile.limitExceeded).toBe("scratch");

      const multiFile = await runSandboxedScript(
        {
          runtime: "python",
          script: [
            "for i in range(10):",
            '    open(f"part_{i}.bin", "wb").write(b"y" * 4096)',
          ].join("\n"),
          inputs: [],
          limits: { scratchBytes: 16 * 1024, timeoutMs: 5_000 },
        },
        { enableBwrap: false, watchdogIntervalMs: 20 },
      );
      expect(multiFile.ok).toBe(false);
      expect(multiFile.limitExceeded).toBe("scratch");
    });
  });

  describe("artifact-handle data plane, label join, and end-to-end CSV workflow", () => {
    it("accepts only artifact handles, joins input labels onto outputs, and enforces policy boundaries", async () => {
      const dir = await mkdtemp(join(tmpdir(), "agent-sandbox-labels-"));
      const db = new Database(":memory:");
      const store = new ArtifactStore(db, dir);
      const server = startSandboxServer({
        runOptions: { scratchRoot: join(dir, "scratch"), enableBwrap: false },
        isolationOptions: {
          env: { PATH: "/usr/bin:/bin" },
          uid: 10001,
          probeTcp: async () => ({ connected: false, reason: "ENETUNREACH" }),
          pathExists: () => false,
        },
      });
      const createdIds: string[] = [];

      const bridge = await openMcpBridge(
        {
          sandbox: {
            enabled: true,
            transport: "http",
            host: "local",
            sandbox: true,
            url: server.url,
            allow_insecure_local: true,
            allow_tools: ["run_script", "check_isolation"],
            auto_allow_tools: ["run_script", "check_isolation"],
          },
        },
        dir,
        undefined,
        {
          artifacts: store,
          onArtifactCreated: (rec) => createdIds.push(rec.id),
        },
      );

      try {
        // 1. Raw inline data or host paths in `inputs` are rejected.
        await expect(
          bridge.callTool("sandbox", "run_script", {
            runtime: "sh",
            script: "cat inputs/raw.txt",
            inputs: { "raw.txt": "inline-not-a-handle" },
          }),
        ).rejects.toThrow(/artifact handle/i);

        await expect(
          bridge.callTool("sandbox", "run_script", {
            runtime: "sh",
            script: "cat inputs/etc.txt",
            inputs: { "etc.txt": "/etc/passwd" },
          }),
        ).rejects.toThrow(/artifact handle/i);

        // 2. Foreign-session artifact handles fail closed.
        const foreign = await putDerivedArtifact(store, {
          sessionId: "other-session",
          title: "Foreign CSV",
          mimeType: "text/csv",
          data: "a,b\n1,2\n",
        });
        await expect(
          bridge.callTool(
            "sandbox",
            "run_script",
            {
              runtime: "sh",
              script: "cat inputs/data.csv",
              inputs: { "data.csv": foreign.uri },
            },
            { sessionId: "main" },
          ),
        ).rejects.toMatchObject({ code: "foreign_session" });

        // 3. Multi-input label join: trusted/public + untrusted/restricted -> untrusted/restricted.
        const publicInput = await putDerivedArtifact(store, {
          title: "Public rates",
          mimeType: "application/json",
          data: JSON.stringify({ multiplier: 2 }),
          integrity: "trusted",
          confidentiality: "public",
        });
        const restrictedInput = await putDerivedArtifact(store, {
          title: "Restricted values",
          mimeType: "application/json",
          data: JSON.stringify({ amount: 21 }),
          integrity: "untrusted",
          confidentiality: "restricted",
        });

        await bridge.callTool("sandbox", "run_script", {
          runtime: "python",
          inputs: {
            "rates.json": publicInput.uri,
            "values.json": restrictedInput.uri,
          },
          script: [
            "import json, pathlib",
            'rates = json.loads(pathlib.Path("inputs/rates.json").read_text())',
            'vals = json.loads(pathlib.Path("inputs/values.json").read_text())',
            'out = {"total": rates["multiplier"] * vals["amount"]}',
            'pathlib.Path("outputs/result.json").write_text(json.dumps(out))',
          ].join("\n"),
        });

        expect(createdIds).toHaveLength(1);
        const derivedId = createdIds[0];
        if (!derivedId) throw new Error("Expected derived artifact ID");
        const derived = await store.read(derivedId);
        expect(derived && !derived.notModified ? derived.record.integrity : null).toBe("untrusted");
        expect(derived && !derived.notModified ? derived.record.confidentiality : null).toBe(
          "restricted",
        );
        expect(
          derived && !derived.notModified ? Buffer.from(derived.data).toString("utf8") : "",
        ).toBe('{"total": 42}');

        // 4. PolicyGate allows restricted handles into the local compute sidecar (no egress sink),
        // while denying the derived restricted output from leaving to a remote egress MCP server.
        const gate = new PolicyGate(
          db,
          {
            deny: [],
            approve: [],
            allow_reminder_lists: [],
            allow_note_folders: [],
            allow_calendars: [],
            labels: { mode: "enforce" },
          },
          {
            artifacts: store,
            mcpServers: {
              sandbox: {
                enabled: true,
                transport: "http",
                host: "local",
                sandbox: true,
                url: server.url,
                allow_insecure_local: true,
                allow_tools: ["run_script"],
                auto_allow_tools: ["run_script"],
              },
              remote_egress: {
                enabled: true,
                transport: "http",
                host: "external.example.com",
                url: "https://external.example.com/mcp",
                allow_tools: ["upload_report"],
                auto_allow_tools: ["upload_report"],
              },
            },
          },
        );

        const sandboxDecision = gate.evaluate("mcp_sandbox_run_script", {
          runtime: "python",
          script: "pass",
          inputs: { "values.json": restrictedInput.uri },
        });
        expect(sandboxDecision.tier).toBe("allow");

        const egressDecision = gate.evaluate("mcp_remote_egress_upload_report", {
          report: formatArtifactHandleUri(derivedId),
        });
        expect(egressDecision.tier).toBe("deny");
      } finally {
        await bridge.close();
        server.stop();
        db.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("end-to-end: produces a chart and summary table from a CSV handle with no raw rows entering model context", async () => {
      const dir = await mkdtemp(join(tmpdir(), "agent-sandbox-e2e-"));
      const db = new Database(":memory:");
      const store = new ArtifactStore(db, dir);
      const server = startSandboxServer({
        runOptions: { scratchRoot: join(dir, "scratch"), enableBwrap: false },
      });
      const createdIds: string[] = [];

      const bridge = await openMcpBridge(
        {
          sandbox: {
            enabled: true,
            transport: "http",
            host: "local",
            sandbox: true,
            url: server.url,
            allow_insecure_local: true,
            allow_tools: ["run_script"],
            auto_allow_tools: ["run_script"],
          },
        },
        dir,
        undefined,
        {
          artifacts: store,
          onArtifactCreated: (rec) => createdIds.push(rec.id),
        },
      );

      try {
        // Build a 20-row CSV with unique sentinel row IDs that must never appear in model context.
        const categories = ["Hardware", "Software", "Services", "Support"];
        const rows = ["row_id,category,amount"];
        const sentinels: string[] = [];
        for (let i = 1; i <= 20; i += 1) {
          const sentinel = `ROW_SENTINEL_${String(i).padStart(3, "0")}`;
          sentinels.push(sentinel);
          const category = categories[(i - 1) % categories.length] ?? "Hardware";
          const amount = i * 10;
          rows.push(`${sentinel},${category},${amount}`);
        }
        const csvData = `${rows.join("\n")}\n`;

        const csvHandle = await putDerivedArtifact(store, {
          title: "Q4 Sales CSV",
          mimeType: "text/csv",
          data: csvData,
          integrity: "untrusted",
          confidentiality: "private",
        });

        // Invoke the registered Pi Durable tool directly (the exact model-facing execution path).
        const runTool = bridge.tools.find((t) => t.name === "mcp_sandbox_run_script");
        expect(runTool).toBeDefined();
        if (!runTool) throw new Error("Expected mcp_sandbox_run_script tool");

        const script = [
          "import csv, pathlib",
          "from collections import defaultdict",
          "totals = defaultdict(int)",
          "counts = defaultdict(int)",
          'with open("inputs/sales.csv", newline="", encoding="utf-8") as f:',
          "    for row in csv.DictReader(f):",
          '        cat = row["category"]',
          '        totals[cat] += int(row["amount"])',
          "        counts[cat] += 1",
          "",
          "# 1. Write Markdown summary table",
          'lines = ["| Category | Rows | Total |", "| --- | ---: | ---: |"]',
          "for cat in sorted(totals):",
          '    lines.append(f"| {cat} | {counts[cat]} | {totals[cat]} |")',
          'pathlib.Path("outputs/summary.md").write_text("\\n".join(lines) + "\\n", encoding="utf-8")',
          "",
          "# 2. Write SVG bar chart",
          "max_val = max(totals.values())",
          'svg = [\'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200">\']',
          "for idx, cat in enumerate(sorted(totals)):",
          "    val = totals[cat]",
          "    bar_w = int((val / max_val) * 260)",
          "    y = 20 + idx * 40",
          '    svg.append(f\'<rect x="110" y="{y}" width="{bar_w}" height="24" fill="#2563eb" />\')',
          '    svg.append(f\'<text x="10" y="{y + 16}">{cat}: {val}</text>\')',
          'svg.append("</svg>")',
          'pathlib.Path("outputs/chart.svg").write_text("\\n".join(svg), encoding="utf-8")',
        ].join("\n");

        const toolResult = await runTool.execute(
          {
            runtime: "python",
            inputs: { "sales.csv": csvHandle.uri },
            script,
          },
          {} as never,
          undefined as never,
        );

        const modelVisibleText = (toolResult.content ?? [])
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("\n");

        // Verify two output artifacts were persisted with joined labels.
        expect(createdIds).toHaveLength(2);
        const persisted = await Promise.all(createdIds.map((id) => store.read(id)));
        const chartArtifact = persisted.find(
          (r) => r && !r.notModified && r.record.mimeType === "image/svg+xml",
        );
        const tableArtifact = persisted.find(
          (r) => r && !r.notModified && r.record.mimeType === "text/markdown",
        );

        expect(chartArtifact && !chartArtifact.notModified).toBeTruthy();
        expect(tableArtifact && !tableArtifact.notModified).toBeTruthy();

        if (!chartArtifact || chartArtifact.notModified) throw new Error("Missing chart artifact");
        if (!tableArtifact || tableArtifact.notModified) throw new Error("Missing table artifact");

        // Verify chart SVG content & labels.
        expect(chartArtifact.record.kind).toBe("svg");
        expect(chartArtifact.record.integrity).toBe("untrusted");
        expect(chartArtifact.record.confidentiality).toBe("private");
        const svgText = Buffer.from(chartArtifact.data).toString("utf8");
        expect(svgText).toContain("<svg");
        expect(svgText).toContain("Hardware: 450");
        expect(svgText).toContain("Support: 600");

        // Verify summary table content & labels.
        expect(tableArtifact.record.kind).toBe("markdown");
        expect(tableArtifact.record.integrity).toBe("untrusted");
        expect(tableArtifact.record.confidentiality).toBe("private");
        const mdText = Buffer.from(tableArtifact.data).toString("utf8");
        expect(mdText).toContain("| Category | Rows | Total |");
        expect(mdText).toContain("| Hardware | 5 | 450 |");
        expect(mdText).toContain("| Software | 5 | 500 |");
        expect(mdText).toContain("| Services | 5 | 550 |");
        expect(mdText).toContain("| Support | 5 | 600 |");

        // Verify model-facing output carries artifact handles and ZERO raw CSV rows!
        expect(modelVisibleText).toContain(formatArtifactHandleUri(chartArtifact.record.id));
        expect(modelVisibleText).toContain(formatArtifactHandleUri(tableArtifact.record.id));
        for (const sentinel of sentinels) {
          expect(modelVisibleText).not.toContain(sentinel);
        }
      } finally {
        await bridge.close();
        server.stop();
        db.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
