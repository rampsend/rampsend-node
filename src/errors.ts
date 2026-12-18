/** A field problem from a 4xx answer: `pointer` is a JSON pointer such as `#/to/1`. */
export interface FieldError {
  pointer?: string;
  detail?: string;
  [key: string]: unknown;
}

export interface RampsendErrorInit {
  status: number;
  code: string;
  message: string;
  requestId?: string;
  errors?: FieldError[];
  retryAfter?: number;
  body?: unknown;
}

/**
 * Every failure the SDK reports. `code` is the API's stable code (see the API reference), or one of
 * the client-side codes: network_error, timeout, aborted, invalid_response, unexpected_redirect.
 * Never contains your API key.
 */
export class RampsendError extends Error {
  override name = "RampsendError";
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly errors: FieldError[];
  /** Seconds the API asked us to wait (429 / 503). */
  readonly retryAfter: number | undefined;
  /** The parsed error body, when there was one. */
  readonly body: unknown;

  constructor(init: RampsendErrorInit) {
    super(init.message);
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.errors = init.errors ?? [];
    this.retryAfter = init.retryAfter;
    this.body = init.body;
  }
}

export class AuthenticationError extends RampsendError { override name = "AuthenticationError"; }
export class PermissionError extends RampsendError { override name = "PermissionError"; }
export class NotFoundError extends RampsendError { override name = "NotFoundError"; }
export class ConflictError extends RampsendError { override name = "ConflictError"; }
export class ValidationError extends RampsendError { override name = "ValidationError"; }
export class RateLimitError extends RampsendError { override name = "RateLimitError"; }
export class ServerError extends RampsendError { override name = "ServerError"; }
export class ConnectionError extends RampsendError { override name = "ConnectionError"; }
export class TimeoutError extends RampsendError { override name = "TimeoutError"; }

function classFor(status: number, code: string): typeof RampsendError {
  if (code === "timeout") return TimeoutError;
  if (status === 0) return ConnectionError;
  if (status === 401) return AuthenticationError;
  if (status === 403) return PermissionError;
  if (status === 404) return NotFoundError;
  if (status === 409) return ConflictError;
  if (status === 429) return RateLimitError;
  if ([400, 413, 415, 422].includes(status)) return ValidationError;
  if (status >= 500) return ServerError;
  return RampsendError;
}

/** Builds the right error class (the constructor below picks it by status). */
export function makeError(init: RampsendErrorInit): RampsendError {
  const C = classFor(init.status, init.code);
  return new C(init);
}

export function errorFromResponse(status: number, body: unknown, headers: Record<string, string>): RampsendError {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const code = typeof b.code === "string" ? b.code : status >= 500 ? "internal_error" : `http_${status}`;
  const message =
    (typeof b.error === "string" && b.error) || (typeof b.detail === "string" && b.detail) || (typeof b.title === "string" && b.title) || `The API answered ${status}`;
  const ra = headers["retry-after"];
  const retryAfter = ra != null && /^\d+$/.test(ra.trim()) ? Number(ra.trim()) : undefined;
  return makeError({
    status,
    code,
    message,
    requestId: headers["x-request-id"] ?? (typeof b.instance === "string" ? b.instance : undefined),
    errors: Array.isArray(b.errors) ? (b.errors as FieldError[]) : [],
    retryAfter,
    body,
  });
}

/** The only codes retried on their own (CONVENTIONS.md §6.6). Quota answers are never retried. */
const ALWAYS_RETRY = new Set(["rate_limited", "recipient_rate_limited", "service_unavailable", "idempotency_conflict"]);

export function isRetryable(e: RampsendError, retrySafe: boolean, maxRetryAfterS: number): boolean {
  if (e.retryAfter != null && e.retryAfter > maxRetryAfterS) return false;
  if (ALWAYS_RETRY.has(e.code)) return true;
  if (!retrySafe) return false;
  if (e.code === "network_error" || e.code === "timeout") return true;
  if (e.status === 500 || e.status === 502 || e.status === 504) return true;
  return false;
}
