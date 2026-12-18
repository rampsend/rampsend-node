import { Rampsend } from "../src/index.js";

export interface Call { url: string; method: string; headers: Record<string, string>; body: string | undefined }

/** A fetch that answers from a queue of responses and records every call. */
export function mockFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> } | Error>) {
  const calls: Call[] = [];
  const queue = [...responses];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", headers: { ...(init.headers as Record<string, string>) }, body: init.body as string | undefined });
    const next = queue.shift() ?? { status: 200, body: {} };
    if (next instanceof Error) throw next;
    const text = next.body === undefined ? "" : typeof next.body === "string" ? next.body : JSON.stringify(next.body);
    return new Response(text || null, { status: next.status, headers: { "content-type": "application/json", "x-request-id": "req_123", ...(next.headers ?? {}) } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

export const KEY = "rs_test_0123456789abcdefSECRET";

export function client(responses: Parameters<typeof mockFetch>[0], opts: Record<string, unknown> = {}) {
  const m = mockFetch(responses);
  const c = new Rampsend(KEY, { baseUrl: "https://api.test/api/v1", fetch: m.f, ...opts });
  return { c, calls: m.calls };
}
