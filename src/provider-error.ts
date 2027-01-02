import { isBudgetExceededMessage } from "./telemetry/spend-guard.ts";

export type ProviderErrorKind =
  | "out_of_credits"
  | "key_rejected"
  | "rate_limited"
  | "unavailable"
  | "other";

/** Why a model call has no answer, in our own words. Provider text is never shown or sent. */
export interface ModelFailure {
  readonly kind: ProviderErrorKind | "budget";
  /** Lower-case clause without a full stop, for use inside a sentence. */
  readonly reason: string;
}

const REASONS: Record<ModelFailure["kind"], string> = {
  out_of_credits: "the model provider is out of credits",
  key_rejected: "the model provider rejected the API key",
  rate_limited: "the model provider is rate limiting requests",
  unavailable: "the model provider is unavailable",
  budget: "the spending budget is used up",
  other: "the model call failed",
};

const STATUS_PATTERN =
  /^\s*(?:error:?\s*)?([45]\d\d)\b|"(?:code|status|status_code)"\s*:\s*([45]\d\d)\b/i;

const CREDIT_PATTERN =
  /insufficient[\s_-]*(?:credits|balance|funds)|requires more credits|payment required|credit balance is too low|billing_error|key limit exceeded/i;

const KEY_PATTERN =
  /invalid[\s_-]*(?:x-)?api[\s_-]*key|api[\s_-]*key[\s_-]*(?:not[\s_-]*valid|invalid|expired)|incorrect api key|no api key|no auth credentials|authentication[\s_-]*(?:error|failed|required)|invalid[\s_-]*auth|unauthorized|not authenticated|signed out/i;

const RATE_PATTERN =
  /rate[\s_-]*limit|too many requests|quota|usage[\s_-]*limit|ResourceExhausted|throttl/i;

const UNAVAILABLE_PATTERN =
  /overloaded|unavailable|timed?[\s_-]?out|fetch failed|ECONN\w+|ENOTFOUND|EAI_AGAIN|connection (?:error|refused|reset)|network[\s_-]*error|socket hang up|\bterminated\b/i;

function statusOf(raw: string): number | undefined {
  const match = STATUS_PATTERN.exec(raw);
  const status = match?.[1] ?? match?.[2];
  return status ? Number(status) : undefined;
}

/** True when the account has no credit left for this request; waiting does not help. */
export function isOutOfCredits(raw: string): boolean {
  return statusOf(raw) === 402 || CREDIT_PATTERN.test(raw);
}

export function classifyProviderError(raw: string | undefined): ProviderErrorKind {
  const text = raw ?? "";
  const status = statusOf(text);
  if (isOutOfCredits(text) || /insufficient_quota/i.test(text)) return "out_of_credits";
  if (status === 401 || KEY_PATTERN.test(text)) return "key_rejected";
  if (status === 429 || RATE_PATTERN.test(text)) return "rate_limited";
  if ((status !== undefined && status >= 500) || UNAVAILABLE_PATTERN.test(text)) {
    return "unavailable";
  }
  return "other";
}

export function describeModelError(raw: string | undefined): ModelFailure {
  const kind = isBudgetExceededMessage(raw) ? "budget" : classifyProviderError(raw);
  return { kind, reason: REASONS[kind] };
}

/**
 * Explains a submission that settled without an answer. Returns `null` when somebody stopped it,
 * which is not a failure.
 */
export function describeUnanswered(settled: {
  readonly status: string;
  readonly reason?: unknown;
  readonly detail?: unknown;
}): ModelFailure | null {
  if (settled.status !== "unanswered" || settled.reason === "aborted") return null;
  // Only a model error carries provider text; anything else is our own failure.
  if (settled.reason !== undefined && settled.reason !== "model_error") {
    return { kind: "other", reason: "the run did not finish" };
  }
  return describeModelError(typeof settled.detail === "string" ? settled.detail : undefined);
}

export function noReplyNotice(failure: ModelFailure): string {
  return `No reply is coming: ${failure.reason}.`;
}

export function asSentence(failure: ModelFailure): string {
  return `${failure.reason.charAt(0).toUpperCase()}${failure.reason.slice(1)}.`;
}
