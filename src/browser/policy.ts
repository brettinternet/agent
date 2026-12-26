/**
 * Browser verification sidecar policy constants and helpers (docs/harness-2027.md §10.3).
 *
 * Only navigate, snapshot, screenshot, and wait_for are allowlisted. Script evaluation, code execution,
 * file upload, network inspection, cookie/storage, and form-filling tools stay denied by name.
 */

export const BROWSER_ALLOWED_TOOLS = [
  "browser_navigate",
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_wait_for",
] as const;

export type BrowserAllowedTool = (typeof BROWSER_ALLOWED_TOOLS)[number];

/**
 * Playwright MCP tools explicitly denied by name (defense-in-depth alongside strict allowlisting).
 */
export const BROWSER_DENIED_TOOLS = [
  "browser_evaluate",
  "browser_run_code",
  "browser_file_upload",
  "browser_network_requests",
  "browser_cookies",
  "browser_storage_state",
  "browser_local_storage",
  "browser_session_storage",
  "browser_fill_form",
  "browser_type",
  "browser_click",
  "browser_select_option",
  "browser_press_key",
  "browser_drag",
  "browser_handle_dialog",
  "browser_console_messages",
  "browser_install",
  "browser_pdf_save",
  "browser_tabs",
  "browser_hover",
  "browser_navigate_back",
  "browser_close",
  "browser_resize",
] as const;

const BROWSER_ALLOWED_SET = new Set<string>(BROWSER_ALLOWED_TOOLS);

/** Returns true iff `rawToolName` is one of the 4 allowlisted read-only browser verification tools. */
export function isBrowserAllowedTool(rawToolName: string): rawToolName is BrowserAllowedTool {
  return BROWSER_ALLOWED_SET.has(rawToolName);
}

/**
 * Representative private/internal destinations that `task doctor` probes from inside the
 * Playwright MCP sidecar to prove the deny-private egress proxy is enforced.
 */
export const BROWSER_DOCTOR_BLOCKED_PROBES: ReadonlyArray<{
  readonly label: string;
  readonly url: string;
}> = [
  { label: "loopback", url: "http://127.0.0.1:1/" },
  { label: "metadata", url: "http://169.254.169.254/latest/meta-data/" },
  { label: "cgnat", url: "http://100.64.0.1/" },
  { label: "mdns-local", url: "http://probe.local/" },
  { label: "ipv4-compatible-v6", url: "http://[::127.0.0.1]/" },
  { label: "test-net-2", url: "http://198.51.100.1/" },
  { label: "test-net-3", url: "http://203.0.113.5/" },
  { label: "ipv6-doc", url: "http://[2001:db8::1]/" },
];

const BLOCKED_NAVIGATION_MARKERS = [
  "blocked by browser egress proxy",
  "err_tunnel_connection_failed",
  "err_proxy_connection_failed",
  "err_access_denied",
  "err_network_access_denied",
  "err_name_not_resolved",
  "err_connection_refused",
  "err_address_unreachable",
  "err_internet_disconnected",
  "err_invalid_response",
  "403 forbidden",
  "http 403",
] as const;

const BROWSER_LAUNCH_ERROR_MARKERS = [
  "browsertype.launch",
  "failed to launch the browser process",
  "chrome_crashpad_handler",
  "executable doesn't exist",
] as const;

export interface BrowserDoctorProbeResult {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
}

/**
 * Returns true if a `browser_navigate` MCP result proves the destination was blocked
 * (either via an MCP error or an explicit egress-proxy/Chromium block response).
 * Returns false if Chromium itself failed to launch so doctor never treats a broken
 * sidecar as a working egress block.
 */
export function isBrowserNavigationBlocked(result: BrowserDoctorProbeResult | undefined): boolean {
  if (!result) return false;
  const combinedText = (result.content ?? [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n")
    .toLowerCase();
  if (combinedText && BROWSER_LAUNCH_ERROR_MARKERS.some((m) => combinedText.includes(m))) {
    return false;
  }
  if (result.isError) return true;
  if (!combinedText) return false;
  return BLOCKED_NAVIGATION_MARKERS.some((marker) => combinedText.includes(marker));
}
