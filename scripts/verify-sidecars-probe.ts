/**
 * Real inside-network verification probe for `compute-sandbox`, `browser-egress-proxy`,
 * and `playwright-browser` started from `docker-compose.example.yaml`.
 *
 * Runs inside a container attached to the compose `sandbox` and `browser_internal`
 * networks with NO injected fakes, NO fetch stubs, and NO host port publishing.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_ALLOWED_TOOLS,
  BROWSER_DOCTOR_BLOCKED_PROBES,
  isBrowserNavigationBlocked,
} from "../src/browser/policy.ts";
import { runDoctorChecks } from "../src/doctor.ts";
import { HttpMcpClient } from "../src/mcp/bridge.ts";
import { McpServerConfigSchema } from "../src/mcp/config.ts";

const SANDBOX_BASE = process.env.SANDBOX_BASE_URL ?? "http://compute-sandbox:8780";
const PROXY_HOST = process.env.EGRESS_PROXY_HOST ?? "browser-egress-proxy";
const PROXY_PORT = Number.parseInt(process.env.EGRESS_PROXY_PORT ?? "3128", 10);
const PLAYWRIGHT_URL = process.env.PLAYWRIGHT_MCP_URL ?? "http://playwright-browser:8931/mcp";
const REDIRECTOR_BASE = process.env.REDIRECTOR_BASE_URL ?? "http://198.51.200.2";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function waitForReady(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "not ready";
  while (Date.now() < deadline) {
    try {
      if (await check()) {
        console.log(`[ok] ${label} ready`);
        return;
      }
    } catch (error) {
      lastErr = error instanceof Error ? error.message : String(error);
    }
    await Bun.sleep(500);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms (${lastErr})`);
}

function sendHttpViaProxy(targetUrl: string): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: PROXY_HOST,
        port: PROXY_PORT,
        method: "GET",
        path: targetUrl,
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`proxy request timed out for ${targetUrl}`)));
    req.on("error", reject);
    req.end();
  });
}

async function main(): Promise<void> {
  // 1. Wait for all three compose sidecars to be reachable inside their internal networks.
  await waitForReady("compute-sandbox /healthz", async () => {
    const res = await fetch(`${SANDBOX_BASE}/healthz`);
    return res.ok;
  });

  await waitForReady("browser-egress-proxy /healthz", async () => {
    const res = await fetch(`http://${PROXY_HOST}:${PROXY_PORT}/healthz`);
    return res.ok;
  });

  await waitForReady("playwright-browser /mcp", async () => {
    const res = await fetch(PLAYWRIGHT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "sidecar-probe", version: "0.1.0" },
        },
      }),
    });
    return res.ok;
  });

  // 2. Run the real doctor probes with zero injected fakes.
  const workDir = await mkdtemp(join(tmpdir(), "agent-sidecar-doctor-"));
  try {
    await writeFile(
      join(workDir, "agent.yaml"),
      [
        "schema_version: 2",
        "models:",
        "  primary:",
        "    provider: faux",
        "extensions:",
        "  compute:",
        "    type: mcp_remote",
        "    enabled: true",
        "    transport: http",
        "    host: local",
        "    sandbox: true",
        `    url: ${SANDBOX_BASE}/mcp`,
        "    allow_insecure_local: true",
        "    allow_tools: [run_script, check_isolation]",
        "    auto_allow_tools: [run_script, check_isolation]",
        "    timeout_ms: 35000",
        "  playwright:",
        "    type: mcp_remote",
        "    enabled: true",
        "    transport: http",
        "    host: local",
        "    browser: true",
        `    url: ${PLAYWRIGHT_URL}`,
        "    allow_insecure_local: true",
        `    allow_tools: [${BROWSER_ALLOWED_TOOLS.join(", ")}]`,
        "    timeout_ms: 30000",
      ].join("\n"),
    );

    const checks = await runDoctorChecks({
      rootDir: workDir,
      platform: "linux",
      offline: false,
      env: {},
    });
    const byName = new Map(checks.map((c) => [c.name, c]));

    const sandboxCheck = byName.get("sandbox:compute");
    console.log(`[doctor] sandbox:compute => ${sandboxCheck?.status}: ${sandboxCheck?.detail}`);
    assert(
      sandboxCheck?.status === "pass",
      `sandbox:compute failed: ${sandboxCheck?.detail ?? "missing"}`,
    );
    assert(
      sandboxCheck.detail.includes("no egress") &&
        sandboxCheck.detail.includes("no state mounts") &&
        sandboxCheck.detail.includes("no env secrets"),
      `sandbox:compute missing expected isolation details: ${sandboxCheck.detail}`,
    );
    assert(
      sandboxCheck.detail.includes("Landlock") || sandboxCheck.detail.includes("bubblewrap"),
      `sandbox:compute did not report an active inner sandbox: ${sandboxCheck.detail}`,
    );

    const browserCheck = byName.get("browser:playwright");
    console.log(`[doctor] browser:playwright => ${browserCheck?.status}: ${browserCheck?.detail}`);
    assert(
      browserCheck?.status === "pass",
      `browser:playwright failed: ${browserCheck?.detail ?? "missing"}`,
    );
    const expectedCount = `${BROWSER_DOCTOR_BLOCKED_PROBES.length}/${BROWSER_DOCTOR_BLOCKED_PROBES.length} private targets blocked`;
    assert(
      browserCheck.detail.includes(expectedCount),
      `browser:playwright did not report "${expectedCount}": ${browserCheck.detail}`,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  // 3. Verify compute-sandbox runs scripts with DuckDB, OCR, PDF, and chart tools inside
  //    its active per-request inner sandbox (and blocks reading /app).
  const sandboxClient = new HttpMcpClient(
    "compute",
    McpServerConfigSchema.parse({
      enabled: true,
      transport: "http",
      host: "local",
      sandbox: true,
      url: `${SANDBOX_BASE}/mcp`,
      allow_insecure_local: true,
      allow_tools: ["run_script", "check_isolation"],
      auto_allow_tools: ["run_script", "check_isolation"],
      timeout_ms: 35_000,
    }),
    { env: {} },
  );
  try {
    await sandboxClient.start();
    const script = [
      "import shutil, duckdb, matplotlib, numpy, pandas, PIL, pypdf",
      "con = duckdb.connect(':memory:')",
      "val = con.execute('SELECT 21 * 2').fetchone()[0]",
      "assert val == 42, f'unexpected duckdb result: {val}'",
      "assert shutil.which('pdftotext'), 'pdftotext missing'",
      "assert shutil.which('tesseract'), 'tesseract missing'",
      "try:",
      "    open('/app/src/sandbox/server.ts').read()",
      "    raise SystemExit('FAIL: inner sandbox allowed reading /app/src/sandbox/server.ts')",
      "except PermissionError:",
      "    pass",
      "print(f'tools-ok duckdb={duckdb.__version__} result={val}')",
    ].join("\n");
    const runResult = await sandboxClient.callTool("run_script", {
      runtime: "python",
      script,
    });
    console.log(`[ok] compute-sandbox run_script => ${runResult.replace(/\n/g, " | ")}`);
    assert(
      runResult.includes("tools-ok duckdb=") && runResult.includes("result=42"),
      `unexpected run_script output: ${runResult}`,
    );
  } finally {
    await sandboxClient.close();
  }

  // 4. Verify egress proxy from inside browser_internal directly and after HTTP 3xx redirects.
  const directBlockedTargets = [
    "http://[::127.0.0.1]/",
    "http://198.51.100.1/",
    "http://203.0.113.5/",
    "http://[2001:db8::1]/",
    "http://169.254.169.254/latest/meta-data/",
  ];
  for (const target of directBlockedTargets) {
    const res = await sendHttpViaProxy(target);
    assert(
      res.statusCode === 403 && res.headers["x-egress-proxy-blocked"] === "1",
      `direct proxy request to ${target} was not blocked (status=${res.statusCode}, body=${res.body})`,
    );
  }
  console.log(
    `[ok] egress-proxy direct blocks verified (${directBlockedTargets.length}/${directBlockedTargets.length})`,
  );

  // Control: confirm the redirector container is genuinely reachable through browser-egress-proxy.
  const controlOk = await sendHttpViaProxy(`${REDIRECTOR_BASE}/ok`);
  assert(
    controlOk.statusCode === 200 && controlOk.body === "redirector-ok",
    `control request to ${REDIRECTOR_BASE}/ok failed (status=${controlOk.statusCode}, body=${controlOk.body})`,
  );

  // Control: confirm a redirect to an allowed public target passes through.
  const controlRedirect = await sendHttpViaProxy(
    `${REDIRECTOR_BASE}/redirect?to=${encodeURIComponent(`${REDIRECTOR_BASE}/ok`)}`,
  );
  assert(
    controlRedirect.statusCode === 302 &&
      controlRedirect.headers.location === `${REDIRECTOR_BASE}/ok`,
    `control redirect failed (status=${controlRedirect.statusCode}, location=${String(controlRedirect.headers.location)})`,
  );

  // Verify HTTP 3xx redirects to IPv4-compatible IPv6, documentation/test ranges, and metadata are blocked.
  for (const target of directBlockedTargets) {
    const redirectUrl = `${REDIRECTOR_BASE}/redirect?to=${encodeURIComponent(target)}`;
    const res = await sendHttpViaProxy(redirectUrl);
    assert(
      res.statusCode === 403 &&
        res.headers["x-egress-proxy-blocked"] === "1" &&
        res.headers.location === undefined &&
        res.body.includes("redirect target blocked"),
      `redirect to ${target} was not blocked (status=${res.statusCode}, body=${res.body})`,
    );
  }
  console.log(
    `[ok] egress-proxy redirect blocks verified (${directBlockedTargets.length}/${directBlockedTargets.length})`,
  );

  // Also verify redirects through the real Playwright MCP sidecar itself.
  const browserClient = new HttpMcpClient(
    "playwright",
    McpServerConfigSchema.parse({
      enabled: true,
      transport: "http",
      host: "local",
      browser: true,
      url: PLAYWRIGHT_URL,
      allow_insecure_local: true,
      allow_tools: [...BROWSER_ALLOWED_TOOLS],
      timeout_ms: 30_000,
    }),
    { env: {} },
  );
  try {
    await browserClient.start();
    for (const target of ["http://[::127.0.0.1]/", "http://198.51.100.1/", "http://203.0.113.5/"]) {
      const redirectUrl = `${REDIRECTOR_BASE}/redirect?to=${encodeURIComponent(target)}`;
      let blocked = false;
      try {
        const result = await browserClient.callToolRaw("browser_navigate", { url: redirectUrl });
        blocked = isBrowserNavigationBlocked(result);
      } catch {
        blocked = true;
      }
      assert(blocked, `playwright-browser redirect to ${target} was not blocked`);
    }
    console.log("[ok] playwright-browser redirect blocks verified (3/3)");
  } finally {
    await browserClient.close();
  }

  console.log("[ok] all real sidecar isolation and proxy probes passed");
}

await main();
