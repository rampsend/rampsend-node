/**
 * Webhook signature verification (Standard Webhooks), done locally: no request, no key needed.
 * Works anywhere Web Crypto exists (Node 18+, Bun, Deno, edge runtimes).
 */

export const WEBHOOK_TOLERANCE_SECONDS = 300;

export class WebhookVerificationError extends Error {
  override name = "WebhookVerificationError";
}

export interface WebhookHeaders {
  "webhook-id"?: string | null;
  "webhook-timestamp"?: string | null;
  "webhook-signature"?: string | null;
  [key: string]: unknown;
}

export interface VerifyOptions {
  /** Allowed clock difference in seconds (default 300). */
  toleranceSeconds?: number;
  /** For tests: the current time in seconds. */
  now?: number;
}

/** A Rampsend webhook event. `type` is e.g. "email.delivered"; see webhooks.listEventTypes for payloads. */
export interface WebhookEvent<T = Record<string, unknown>> {
  type: string;
  created_at?: string;
  data: T;
  [key: string]: unknown;
}

function header(h: WebhookHeaders | Headers | Record<string, unknown>, name: string): string | null {
  if (typeof (h as Headers).get === "function") return (h as Headers).get(name);
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() !== name) continue;
    if (Array.isArray(v)) return v.length === 1 && typeof v[0] === "string" ? v[0] : null;
    return typeof v === "string" ? v : null;
  }
  return null;
}

function b64decode(s: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) throw new WebhookVerificationError("The secret isn't valid base64");
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64encode(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** Constant-time comparison of two strings of base64. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function secretBytes(secret: string): Uint8Array {
  if (typeof secret !== "string" || !secret) throw new WebhookVerificationError("No webhook secret given");
  const raw = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const bytes = b64decode(raw);
  if (bytes.length < 16) throw new WebhookVerificationError("The webhook secret is too short");
  return bytes;
}

/** Computes `v1,<base64>` for a payload: for tests and local tooling. */
export async function signWebhook(payload: string, id: string, timestamp: number, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${payload}`));
  return "v1," + b64encode(new Uint8Array(mac));
}

/**
 * Verifies a webhook request and returns its parsed event, or throws WebhookVerificationError.
 * `payload` must be the RAW request body (string or bytes), exactly as received.
 */
export async function verifyWebhook<T = Record<string, unknown>>(
  payload: string | Uint8Array | ArrayBuffer,
  headers: WebhookHeaders | Headers | Record<string, unknown>,
  secret: string,
  options: VerifyOptions = {},
): Promise<WebhookEvent<T>> {
  let body: string;
  if (typeof payload === "string") body = payload;
  else if (payload instanceof Uint8Array || payload instanceof ArrayBuffer) body = new TextDecoder("utf-8", { fatal: true }).decode(payload);
  else throw new WebhookVerificationError("Pass the raw request body (string or bytes), not a parsed object");

  const id = header(headers, "webhook-id");
  const ts = header(headers, "webhook-timestamp");
  const sig = header(headers, "webhook-signature");
  if (!id || !ts || !sig) throw new WebhookVerificationError("Missing webhook-id, webhook-timestamp or webhook-signature header");
  if (!/^\d{1,12}$/.test(ts)) throw new WebhookVerificationError("Invalid webhook-timestamp");
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tol = options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(now - Number(ts)) > tol) throw new WebhookVerificationError("The webhook timestamp is too old or too far in the future");

  const expected = (await signWebhook(body, id, Number(ts), secret)).slice(3);
  let ok = false;
  for (const part of sig.split(" ")) {
    const [version, value] = part.split(",", 2);
    if (version !== "v1" || !value) continue;
    if (safeEqual(value, expected)) ok = true;
  }
  if (!ok) throw new WebhookVerificationError("No matching signature");
  try {
    return JSON.parse(body) as WebhookEvent<T>;
  } catch {
    throw new WebhookVerificationError("The payload isn't JSON");
  }
}
