import type { components } from "./generated/openapi.js";

/** A refusal code the API can send. The set is closed: see `spec/openapi.json`. */
export type ErrorCode = components["schemas"]["Error"]["code"];

/**
 * Codes the SDK itself raises when no API refusal was received:
 *
 * - `connection_error`: the request never got an HTTP response (DNS, TLS, reset...).
 * - `client_timeout`: no response arrived within `timeoutMs`.
 * - `unexpected_response`: an HTTP response that is not the API's `{code, error}` shape,
 *   for example an HTML page from a proxy, or a 200 whose body is not JSON.
 */
export type ClientErrorCode = "connection_error" | "client_timeout" | "unexpected_response";

/**
 * What to do after a refusal, per the API contract:
 *
 * - `never`: the same request will be refused again; fix the request, key or plan.
 * - `after_header`: wait for the `retry-after` header, then retry.
 * - `backoff`: transient; retry with exponential backoff.
 * - `after_publication`: the market does not serve this yet; retrying now will not help.
 */
export type RetryHint = "never" | "after_header" | "backoff" | "after_publication";

/** Every API refusal code with the HTTP status it is sent with and its retry hint. */
export const ERROR_CODES: Readonly<Record<ErrorCode, { status: number; retry: RetryHint }>> = {
  invalid_argument: { status: 400, retry: "never" },
  invalid_gtin: { status: 400, retry: "never" },
  unknown_parameter: { status: 400, retry: "never" },
  repeated_parameter: { status: 400, retry: "never" },
  region_mismatch: { status: 400, retry: "never" },
  unknown_category: { status: 400, retry: "never" },
  unknown_tool: { status: 404, retry: "never" },
  not_in_epoch: { status: 404, retry: "never" },
  capability_unavailable: { status: 503, retry: "after_publication" },
  jurisdiction_not_configured: { status: 404, retry: "never" },
  jurisdiction_not_ready: { status: 503, retry: "backoff" },
  draining: { status: 503, retry: "backoff" },
  select_jurisdiction: { status: 400, retry: "never" },
  missing_key: { status: 401, retry: "never" },
  invalid_key: { status: 401, retry: "never" },
  rate_limited: { status: 429, retry: "after_header" },
  quota_exhausted: { status: 429, retry: "never" },
  quota_unavailable: { status: 503, retry: "after_header" },
  out_of_scope: { status: 403, retry: "never" },
  app_budget_exhausted: { status: 429, retry: "after_header" },
  origin_not_allowed: { status: 403, retry: "never" },
  timeout: { status: 504, retry: "backoff" },
  unavailable: { status: 503, retry: "backoff" },
  internal: { status: 500, retry: "backoff" },
};

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.hasOwn(ERROR_CODES, value);
}

export interface CartIQErrorInit {
  code: ErrorCode | ClientErrorCode | (string & {});
  message: string;
  status: number;
  retry: RetryHint;
  requestId?: string | undefined;
  retryAfter?: number | undefined;
  body?: unknown;
  cause?: unknown;
}

/**
 * A refused or failed call. Branch on `code` (stable) rather than `message` (wording may change).
 */
export class CartIQError extends Error {
  /** The API's refusal code, or one of the SDK's own {@link ClientErrorCode}s. */
  readonly code: ErrorCode | ClientErrorCode | (string & {});
  /** HTTP status, or `0` when no response was received. */
  readonly status: number;
  /** What to do next. The client already retried `backoff` and `after_header` refusals. */
  readonly retry: RetryHint;
  /** The response's `x-request-id`. Quote it when reporting a problem. */
  readonly requestId: string | undefined;
  /** Seconds from the `retry-after` header, when one was sent. */
  readonly retryAfter: number | undefined;
  /** The parsed response body, when there was one. */
  readonly body: unknown;

  constructor(init: CartIQErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "CartIQError";
    this.code = init.code;
    this.status = init.status;
    this.retry = init.retry;
    this.requestId = init.requestId;
    this.retryAfter = init.retryAfter;
    this.body = init.body;
  }

  /** True for refusals the client retries automatically (`backoff`, `after_header`). */
  get retryable(): boolean {
    return this.retry === "backoff" || this.retry === "after_header";
  }
}

/** Parse a `retry-after` header (delta-seconds or an HTTP date) into seconds. */
export function parseRetryAfter(
  value: string | null,
  now: number = Date.now(),
): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  // Date.parse also accepts non-HTTP values such as "-1" and ISO dates.
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(trimmed)) {
    return undefined;
  }
  const date = Date.parse(trimmed);
  // Round-trip to reject impossible dates that Date.parse normalizes.
  if (Number.isNaN(date) || new Date(date).toUTCString() !== trimmed) return undefined;
  return Math.max(0, (date - now) / 1000);
}

/** Build a {@link CartIQError} from a non-2xx response body. */
export function errorFromResponse(status: number, headers: Headers, bodyText: string): CartIQError {
  const requestId = headers.get("x-request-id") ?? undefined;
  const retryAfter = parseRetryAfter(headers.get("retry-after"));
  let body: unknown = bodyText;
  try {
    body = JSON.parse(bodyText);
  } catch {
    // Not JSON; keep the text.
  }
  if (isRefusal(body)) {
    const known = isErrorCode(body.code) ? ERROR_CODES[body.code] : undefined;
    return new CartIQError({
      code: body.code,
      message: body.error,
      status,
      retry: known?.retry ?? fallbackRetry(status, retryAfter),
      requestId,
      retryAfter,
      body,
    });
  }
  return new CartIQError({
    code: "unexpected_response",
    message: `HTTP ${status} without an API error body`,
    status,
    retry: fallbackRetry(status, retryAfter),
    requestId,
    retryAfter,
    body,
  });
}

export function isRefusal(body: unknown): body is { code: string; error: string } {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { code?: unknown }).code === "string" &&
    typeof (body as { error?: unknown }).error === "string"
  );
}

/** Retry hint for a code this SDK version does not know, or a body that is not a refusal. */
function fallbackRetry(status: number, retryAfter: number | undefined): RetryHint {
  if (status === 429) return retryAfter === undefined ? "never" : "after_header";
  if (status === 502 || status === 503 || status === 504 || status === 500) {
    return retryAfter === undefined ? "backoff" : "after_header";
  }
  return "never";
}
