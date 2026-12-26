import { z } from "zod";
import { assertValidPositiveInt, redactMediaText } from "./client.ts";

export const NZBGET_INSPECT_ACTIONS = ["status", "queue", "history"] as const;
export type NzbgetInspectAction = (typeof NZBGET_INSPECT_ACTIONS)[number];

export const NZBGET_WRITE_ACTIONS = [
  "pause_all",
  "resume_all",
  "pause_group",
  "resume_group",
  "delete_group",
] as const;
export type NzbgetWriteAction = (typeof NZBGET_WRITE_ACTIONS)[number];

const MAX_NZBGET_LIMIT = 25;

export interface NzbgetRequestContext {
  requestJson<T>(params: {
    subsystem: "nzbget";
    path: string;
    query?: Record<string, string | number | undefined>;
    headers?: Record<string, string>;
    method?: "GET" | "POST" | "PUT" | "DELETE";
    body?: Record<string, unknown>;
    schema?: z.ZodType<T>;
    allowEmpty?: boolean;
  }): Promise<T>;
  resolveBasicAuthHeader(): Record<string, string>;
  getAllSecrets(): string[];
  assertMutationsAllowed(): void;
}

const NzbgetRpcEnvelopeSchema = z
  .object({
    version: z.string().optional(),
    result: z.unknown().optional(),
    error: z
      .object({
        name: z.string().optional(),
        code: z.number().optional(),
        message: z.string().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

const NzbgetStatusSchema = z
  .object({
    RemainingSizeMB: z.number().optional(),
    DownloadRate: z.number().optional(),
    DownloadPaused: z.boolean().optional(),
    PostPaused: z.boolean().optional(),
    ServerStandBy: z.boolean().optional(),
    FreeDiskSpaceMB: z.number().optional(),
    UpTimeSec: z.number().optional(),
  })
  .passthrough();

const NzbgetGroupSchema = z
  .object({
    NZBID: z.number().int(),
    NZBName: z.string().optional(),
    Category: z.string().optional(),
    Status: z.string().optional(),
    FileSizeMB: z.number().optional(),
    RemainingSizeMB: z.number().optional(),
    Health: z.number().optional(),
  })
  .passthrough();

const NzbgetHistorySchema = z
  .object({
    NZBID: z.number().int(),
    Name: z.string().optional(),
    Category: z.string().optional(),
    Status: z.string().optional(),
    FileSizeMB: z.number().optional(),
    HistoryTime: z.number().optional(),
  })
  .passthrough();

function clipText(
  value: string | null | undefined,
  maxChars: number,
): { text: string; clipped: boolean } {
  const normalized = (value ?? "").replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return { text: normalized, clipped: false };
  return { text: `${normalized.slice(0, Math.max(1, maxChars - 1))}…`, clipped: true };
}

async function callNzbgetRpc<T>(
  ctx: NzbgetRequestContext,
  method: string,
  params: unknown[],
  resultSchema: z.ZodType<T>,
): Promise<T> {
  const headers = ctx.resolveBasicAuthHeader();
  const secrets = ctx.getAllSecrets();
  const envelope = await ctx.requestJson({
    subsystem: "nzbget",
    path: "/jsonrpc",
    method: "POST",
    headers,
    body: {
      version: "1.1",
      method,
      params,
    },
    schema: NzbgetRpcEnvelopeSchema,
  });

  if (envelope.error) {
    const msg = redactMediaText(envelope.error.message ?? "NZBGet RPC error", secrets);
    throw new Error(`nzbget RPC error (${method}): ${msg}`);
  }

  const validated = resultSchema.safeParse(envelope.result);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const pathStr = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new Error(
      `nzbget returned unexpected ${method} payload${pathStr}: ${issue?.message ?? "validation failed"}`,
    );
  }
  return validated.data;
}

export async function inspectNzbget(
  ctx: NzbgetRequestContext,
  input: { action: NzbgetInspectAction; limit?: number },
): Promise<Record<string, unknown>> {
  const secrets = ctx.getAllSecrets();
  const limit = Math.min(Math.max(input.limit ?? 15, 1), MAX_NZBGET_LIMIT);

  switch (input.action) {
    case "status": {
      const st = await callNzbgetRpc(ctx, "status", [], NzbgetStatusSchema);
      return {
        action: "status",
        download_rate_kbps:
          typeof st.DownloadRate === "number" ? Math.round(st.DownloadRate / 1024) : 0,
        remaining_mb: st.RemainingSizeMB ?? 0,
        download_paused: Boolean(st.DownloadPaused),
        post_paused: Boolean(st.PostPaused),
        standby: Boolean(st.ServerStandBy),
        ...(typeof st.FreeDiskSpaceMB === "number" ? { free_disk_mb: st.FreeDiskSpaceMB } : {}),
        ...(typeof st.UpTimeSec === "number" ? { uptime_sec: st.UpTimeSec } : {}),
      };
    }

    case "queue": {
      const groups = await callNzbgetRpc(ctx, "listgroups", [0], z.array(NzbgetGroupSchema));
      let truncated = groups.length > limit;
      const items = groups.slice(0, limit).map((g) => {
        const name = clipText(redactMediaText(g.NZBName ?? "Untitled", secrets), 140);
        if (name.clipped) truncated = true;
        const pct =
          typeof g.FileSizeMB === "number" &&
          g.FileSizeMB > 0 &&
          typeof g.RemainingSizeMB === "number"
            ? Math.round(((g.FileSizeMB - g.RemainingSizeMB) / g.FileSizeMB) * 100)
            : undefined;
        return {
          nzb_id: g.NZBID,
          name: name.text,
          ...(g.Category ? { category: g.Category } : {}),
          ...(g.Status ? { status: g.Status } : {}),
          ...(g.FileSizeMB !== undefined ? { size_mb: g.FileSizeMB } : {}),
          ...(g.RemainingSizeMB !== undefined ? { remaining_mb: g.RemainingSizeMB } : {}),
          ...(pct !== undefined ? { progress_percent: pct } : {}),
        };
      });
      return {
        action: "queue",
        total: groups.length,
        count: items.length,
        truncated,
        groups: items,
      };
    }

    case "history": {
      const hist = await callNzbgetRpc(ctx, "history", [false], z.array(NzbgetHistorySchema));
      let truncated = hist.length > limit;
      const items = hist.slice(0, limit).map((h) => {
        const name = clipText(redactMediaText(h.Name ?? "Untitled", secrets), 140);
        if (name.clipped) truncated = true;
        return {
          nzb_id: h.NZBID,
          name: name.text,
          ...(h.Category ? { category: h.Category } : {}),
          ...(h.Status ? { status: h.Status } : {}),
          ...(h.FileSizeMB !== undefined ? { size_mb: h.FileSizeMB } : {}),
          ...(typeof h.HistoryTime === "number" && h.HistoryTime > 0
            ? { completed_at: new Date(h.HistoryTime * 1000).toISOString() }
            : {}),
        };
      });
      return {
        action: "history",
        total: hist.length,
        count: items.length,
        truncated,
        history: items,
      };
    }
  }
}

export async function runNzbgetAction(
  ctx: NzbgetRequestContext,
  input: { action: NzbgetWriteAction; nzbId?: number },
): Promise<Record<string, unknown>> {
  ctx.assertMutationsAllowed();

  switch (input.action) {
    case "pause_all": {
      const ok = await callNzbgetRpc(ctx, "pausedownload", [], z.boolean());
      return { ok, action: input.action };
    }
    case "resume_all": {
      const ok = await callNzbgetRpc(ctx, "resumedownload", [], z.boolean());
      return { ok, action: input.action };
    }
    case "pause_group": {
      const id = assertValidPositiveInt(input.nzbId ?? 0, "nzb_id");
      const ok = await callNzbgetRpc(ctx, "editqueue", ["GroupPause", "", [id]], z.boolean());
      return { ok, action: input.action, nzb_id: id };
    }
    case "resume_group": {
      const id = assertValidPositiveInt(input.nzbId ?? 0, "nzb_id");
      const ok = await callNzbgetRpc(ctx, "editqueue", ["GroupResume", "", [id]], z.boolean());
      return { ok, action: input.action, nzb_id: id };
    }
    case "delete_group": {
      const id = assertValidPositiveInt(input.nzbId ?? 0, "nzb_id");
      const ok = await callNzbgetRpc(ctx, "editqueue", ["GroupDelete", "", [id]], z.boolean());
      return { ok, action: input.action, nzb_id: id };
    }
  }
}
