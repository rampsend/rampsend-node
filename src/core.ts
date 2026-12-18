import { type RampsendError, errorFromResponse, isRetryable, makeError } from "./errors.js";

export const VERSION = "0.1.0";
export const DEFAULT_BASE_URL = "https://app.rampsend.com/api/v1";
/** The API refuses JSON bodies over this many bytes (413 payload_too_large); we stop earlier. */
export const MAX_BODY_BYTES = 4_000_000;
const MAX_RETRIES_CAP = 5;
const MAX_RETRY_AFTER_S = 60;
const MAX_PAGES = 10_000;
const RESERVED_HEADERS = new Set(["authorization", "content-type", "user-agent", "idempotency-key"]);

export interface ClientOptions {
  /** Defaults to the RAMPSEND_API_KEY environment variable. Server-side only. */
  apiKey?: string;
  /** Defaults to RAMPSEND_BASE_URL, else https://app.rampsend.com/api/v1. Must be https (http only for localhost). */
  baseUrl?: string;
  /** Milliseconds per attempt. Default 30,000. */
  timeout?: number;
  /** Automatic retries for rate limits and transient failures (see README "Retries"). Default 2, at most 5. */
  maxRetries?: number;
  /** Extra headers on every request. Can't replace Authorization, Content-Type, User-Agent or Idempotency-Key. */
  headers?: Record<string, string>;
  /** A fetch implementation (defaults to the global fetch). Mainly for tests. */
  fetch?: typeof fetch;
}

export interface RequestOptions {
  /** Sent as Idempotency-Key where the operation accepts one. Generated (UUID v4) when omitted. */
  idempotencyKey?: string;
  timeout?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export type RampsendResponse<T> =
  | { data: T; error: null; headers: Record<string, string> }
  | { data: null; error: RampsendError; headers: Record<string, string> };

/** Pass a React element as `react` instead of `html`; rendered with @react-email/render (optional peer dependency). */
export type WithReact<T> = T & { react?: unknown };

/** @internal Per-operation wire facts, generated from the manifest. */
export interface OpSpec {
  m: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  p: string;
  in: "body" | "query";
  idem: boolean;
  safe: boolean;
  h?: Record<string, string>;
  prep?: "email" | "emailBatch";
  pg?: { style: "cursor" | "page"; param: string; next?: string; has_more?: string; items: string };
  /** The answer is text (e.g. CSV), returned as a string. */
  fmt?: "text";
  /** A long poll: the server may hold the request for `param` seconds (default `def`). */
  lp?: { param: string; def: number | null };
}

/** Extra time past a long poll's own wait before the SDK gives up on it. */
const LONG_POLL_GRACE_MS = 15_000;

/** @internal What generated resources call. */
export interface Transport {
  _request<T>(spec: OpSpec, pathArgs: string[], params: unknown, options?: RequestOptions): Promise<RampsendResponse<T>>;
  _paginate(spec: OpSpec, pathArgs: string[], params: unknown, options?: RequestOptions): AsyncIterable<unknown>;
}

export function checkBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new TypeError("Rampsend: baseUrl is not a valid URL");
  }
  if (u.username || u.password) throw new TypeError("Rampsend: baseUrl can't contain credentials");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new TypeError("Rampsend: baseUrl must use https");
  }
  if (u.search || u.hash) throw new TypeError("Rampsend: baseUrl can't have a query or fragment");
  return u.toString().replace(/\/+$/, "");
}

/** Percent-encodes one path segment, so an id can never change the endpoint. */
export function encodeSegment(v: string): string {
  if (typeof v !== "string" || v.length === 0) throw new TypeError("Rampsend: path parameters must be non-empty strings");
  return encodeURIComponent(v).replace(/\./g, "%2E");
}

export function buildPath(template: string, args: string[]): string {
  let i = 0;
  const out = template.replace(/\{[^}]+\}/g, () => encodeSegment(args[i++] as string));
  if (i !== args.length) throw new TypeError("Rampsend: wrong number of path parameters");
  return out;
}

/** Query string: arrays repeat the key, objects (deepObject) become key[sub]=v, null/undefined are left out. */
export function buildQuery(params: unknown): string {
  if (params == null) return "";
  if (typeof params !== "object" || Array.isArray(params)) throw new TypeError("Rampsend: query parameters must be an object");
  const q = new URLSearchParams();
  const scalar = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
  for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const x of v) q.append(k, scalar(x));
    else if (typeof v === "object" && !(v instanceof Date)) {
      for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) if (sv != null) q.append(`${k}[${sk}]`, scalar(sv));
    } else q.append(k, scalar(v));
  }
  const s = q.toString();
  return s ? "?" + s : "";
}

function uuid4(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Full-jitter exponential backoff: base 0.5 s, cap 8 s. */
export function backoffMs(attempt: number): number {
  return Math.random() * Math.min(8000, 500 * 2 ** attempt);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal!.reason); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function headersObject(h: Headers): Record<string, string> {
  const o: Record<string, string> = {};
  h.forEach((v, k) => { o[k] = v; });
  return o;
}

async function renderReact(element: unknown): Promise<string> {
  let mod: { render?: (el: unknown) => Promise<string> | string };
  try {
    const name = "@react-email/render";
    mod = await import(/* webpackIgnore: true */ name);
  } catch {
    throw new TypeError("Rampsend: to send `react`, install @react-email/render (npm i @react-email/render)");
  }
  if (typeof mod.render !== "function") throw new TypeError("Rampsend: @react-email/render has no render()");
  return await mod.render(element);
}

async function prepareEmail(e: unknown): Promise<unknown> {
  if (!e || typeof e !== "object" || !("react" in e)) return e;
  const { react, ...rest } = e as Record<string, unknown>;
  if (react == null) return rest;
  if ((rest as { html?: unknown }).html != null) throw new TypeError("Rampsend: give either react or html, not both");
  return { ...rest, html: await renderReact(react) };
}

export class HttpTransport implements Transport {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #timeout: number;
  readonly #maxRetries: number;
  readonly #headers: Record<string, string>;
  readonly #fetch: typeof fetch;

  constructor(apiKey: string, opts: ClientOptions, baseUrl: string) {
    this.#apiKey = apiKey;
    this.#baseUrl = baseUrl;
    this.#timeout = opts.timeout ?? 30_000;
    this.#maxRetries = clampRetries(opts.maxRetries ?? 2);
    this.#headers = filterHeaders(opts.headers);
    const f = opts.fetch ?? globalThis.fetch;
    if (typeof f !== "function") throw new TypeError("Rampsend: no fetch available (Node 18+ has one built in)");
    this.#fetch = f;
  }

  async _request<T>(spec: OpSpec, pathArgs: string[], params: unknown, options: RequestOptions = {}): Promise<RampsendResponse<T>> {
    let body: string | undefined;
    let url = this.#baseUrl + buildPath(spec.p, pathArgs);
      if (spec.in === "query") url += buildQuery(params);
      else if (params !== undefined) {
        let p: unknown = params;
        if (spec.prep === "email") p = await prepareEmail(p);
        else if (spec.prep === "emailBatch" && Array.isArray(p)) p = await Promise.all(p.map(prepareEmail));
        body = JSON.stringify(p);
        if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) {
          return { data: null, error: makeError({ status: 413, code: "payload_too_large", message: "The JSON body is over 4,000,000 bytes. Send large files with emails.attachments.create." }), headers: {} };
        }
      }

    const headers: Record<string, string> = {
      ...this.#headers,
      ...filterHeaders(options.headers),
      Authorization: `Bearer ${this.#apiKey}`,
      Accept: spec.fmt === "text" ? "text/csv, text/plain;q=0.9, application/json;q=0.8" : "application/json",
      "User-Agent": `rampsend-node/${VERSION}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (spec.idem) headers["Idempotency-Key"] = options.idempotencyKey ?? uuid4();
    for (const [opt, name] of Object.entries(spec.h ?? {})) {
      const v = (options as Record<string, unknown>)[opt];
      if (v != null) headers[name] = String(v);
    }
    const retrySafe = spec.safe || headers["Idempotency-Key"] !== undefined;
    const maxRetries = clampRetries(options.maxRetries ?? this.#maxRetries);
    let timeout = options.timeout ?? this.#timeout;
    if (spec.lp && options.timeout === undefined) {
      const wait = Number((params as Record<string, unknown> | undefined)?.[spec.lp.param] ?? spec.lp.def ?? 0);
      if (Number.isFinite(wait) && wait > 0) timeout = Math.max(timeout, wait * 1000 + LONG_POLL_GRACE_MS);
    }

    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController();
      const onAbort = () => ctl.abort(options.signal?.reason);
      if (options.signal?.aborted) ctl.abort(options.signal.reason);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => ctl.abort(new DOMException("timeout", "TimeoutError")), timeout);
      let res: Response | undefined;
      let error: RampsendError | undefined;
      let resHeaders: Record<string, string> = {};
      let data: unknown;
      try {
        res = await this.#fetch(url, { method: spec.m, headers, body, signal: ctl.signal, redirect: "manual" });
        resHeaders = headersObject(res.headers);
        if (res.status >= 300 && res.status < 400) {
          error = makeError({ status: res.status, code: "unexpected_redirect", message: "The API answered with a redirect, which the SDK never follows", requestId: resHeaders["x-request-id"] });
        } else {
          const text = await res.text();
          const isJson = /^application\/(?:[\w.+-]+\+)?json\b/i.test(res.headers.get("content-type") ?? "application/json");
          if (spec.fmt === "text" && res.ok && !isJson) data = text;
          else if (text) {
            try { data = JSON.parse(text); } catch {
              if (res.ok) error = makeError({ status: res.status, code: "invalid_response", message: "The API answered with something that isn't JSON", requestId: resHeaders["x-request-id"] });
            }
          }
          if (!res.ok) error = errorFromResponse(res.status, data, resHeaders);
        }
      } catch (e) {
        const timedOut = ctl.signal.aborted && !options.signal?.aborted;
        if (options.signal?.aborted) {
          error = makeError({ status: 0, code: "aborted", message: "The request was aborted" });
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          return { data: null, error, headers: {} };
        }
        error = timedOut
          ? makeError({ status: 0, code: "timeout", message: `No answer within ${timeout} ms` })
          : makeError({ status: 0, code: "network_error", message: "Couldn't reach the API" + (e instanceof Error && e.message ? `: ${e.message}` : "") });
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      }

      if (!error) return { data: data as T, error: null, headers: resHeaders };
      if (attempt >= maxRetries || !isRetryable(error, retrySafe, MAX_RETRY_AFTER_S)) {
        return { data: null, error, headers: resHeaders };
      }
      const wait = error.retryAfter != null ? error.retryAfter * 1000 : backoffMs(attempt);
      try {
        await sleep(wait, options.signal);
      } catch {
        return { data: null, error: makeError({ status: 0, code: "aborted", message: "The request was aborted" }), headers: {} };
      }
    }
  }

  async *_paginate(spec: OpSpec, pathArgs: string[], params: unknown, options?: RequestOptions): AsyncIterable<unknown> {
    const pg = spec.pg;
    if (!pg) throw new TypeError("Rampsend: this list isn't paginated");
    let p: Record<string, unknown> = { ...((params as Record<string, unknown>) ?? {}) };
    for (let n = 0; n < MAX_PAGES; n++) {
      const r = await this._request<Record<string, unknown>>(spec, pathArgs, p, options);
      if (r.error) throw r.error;
      const items = r.data?.[pg.items];
      if (Array.isArray(items)) yield* items;
      if (pg.style === "cursor") {
        const next = r.data?.[pg.next ?? "next_cursor"];
        if (typeof next !== "string" || !next) return;
        p = { ...p, [pg.param]: next };
      } else {
        if (r.data?.[pg.has_more ?? "has_more"] !== true || !Array.isArray(items) || !items.length) return;
        const cur = typeof p[pg.param] === "number" ? (p[pg.param] as number) : Number((r.data?.[pg.param] as number) ?? 1);
        p = { ...p, [pg.param]: cur + 1 };
      }
    }
  }

  /** Keeps the key out of console.log / util.inspect / JSON. */
  toJSON() { return { baseUrl: this.#baseUrl, apiKey: redact(this.#apiKey) }; }
  [Symbol.for("nodejs.util.inspect.custom")]() { return `HttpTransport { baseUrl: '${this.#baseUrl}', apiKey: '${redact(this.#apiKey)}' }`; }
}

export function redact(key: string): string {
  return key.slice(0, Math.min(8, key.indexOf("_", 3) + 1 || 3)) + "…redacted";
}

function clampRetries(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), MAX_RETRIES_CAP);
}

function filterHeaders(h?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) {
    if (RESERVED_HEADERS.has(k.toLowerCase())) continue;
    if (/[\r\n]/.test(k) || /[\r\n]/.test(String(v))) throw new TypeError("Rampsend: header names and values can't contain line breaks");
    out[k] = String(v);
  }
  return out;
}

/** The item type of a paginated list response. */
export type PageItem<R, K extends string> = R extends { [P in K]?: infer A } ? (NonNullable<A> extends readonly (infer I)[] ? I : unknown) : unknown;
