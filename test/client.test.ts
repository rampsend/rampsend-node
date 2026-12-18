import { describe, expect, it } from "vitest";
import { inspect } from "node:util";
import { Rampsend, RateLimitError, ValidationError, NotFoundError, VERSION } from "../src/index.js";
import { OPERATIONS } from "../src/generated/resources.js";
import { client, KEY, mockFetch } from "./helpers.js";

describe("surface", () => {
  it("exposes every manifest operation under its SDK name", () => {
    const { c } = client([]);
    for (const name of OPERATIONS) {
      const fn = name.split(".").reduce<any>((o, k) => o?.[k], c);
      expect(typeof fn, name).toBe("function");
    }
    expect(OPERATIONS.length).toBeGreaterThan(180);
  });
});

describe("requests", () => {
  it("sends an email with auth, user agent, JSON and a generated idempotency key", async () => {
    const { c, calls } = client([{ status: 200, body: { id: "e1", status: "queued", data: [] } }]);
    const r = await c.emails.send({ from: "Acme <hello@acme.com>", to: "ada@example.com", subject: "Hi", html: "<p>Hi</p>" });
    expect(r.error).toBeNull();
    expect(r.data?.id).toBe("e1");
    expect(r.headers["x-request-id"]).toBe("req_123");
    const call = calls[0]!;
    expect(call.url).toBe("https://api.test/api/v1/emails");
    expect(call.method).toBe("POST");
    expect(call.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers["User-Agent"]).toBe(`rampsend-node/${VERSION}`);
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(call.body!)).toEqual({ from: "Acme <hello@acme.com>", to: "ada@example.com", subject: "Hi", html: "<p>Hi</p>" });
  });

  it("uses the caller's idempotency key and operation header options", async () => {
    const { c, calls } = client([{ status: 200, body: { data: [] } }]);
    await c.emails.batch.send([{ from: "a@acme.com", to: "b@example.com", subject: "x", text: "y" }], { idempotencyKey: "order-42", batchValidation: "permissive" });
    expect(calls[0]!.headers["Idempotency-Key"]).toBe("order-42");
    expect(calls[0]!.headers["X-Batch-Validation"]).toBe("permissive");
  });

  it("percent-encodes path parameters so an id can't change the endpoint", async () => {
    const { c, calls } = client([{ status: 200, body: {} }, { status: 200, body: {} }]);
    await c.emails.get("../domains");
    await c.automations.emails.get("f/1", "n?x#y");
    expect(calls[0]!.url).toBe("https://api.test/api/v1/emails/%2E%2E%2Fdomains");
    expect(calls[1]!.url).toBe("https://api.test/api/v1/flows/f%2F1/messages/n%3Fx%23y");
    await expect(c.emails.get("")).rejects.toThrow(TypeError);
  });

  it("encodes query arrays and deep objects and drops empty values", async () => {
    const { c, calls } = client([{ status: 200, body: { data: [], next_cursor: null } }]);
    await c.emails.list({ status: "sent", tag: { campaign: "spring sale" }, to: undefined, limit: 50 });
    expect(calls[0]!.url).toBe("https://api.test/api/v1/emails?status=sent&tag%5Bcampaign%5D=spring+sale&limit=50");
  });

  it("never lets extra headers replace Authorization or reach the wire with line breaks", async () => {
    const { c, calls } = client([{ status: 200, body: {} }]);
    await c.account.get({ headers: { authorization: "Bearer stolen", "X-Trace": "1" } });
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.headers["X-Trace"]).toBe("1");
    await expect(c.account.get({ headers: { "X-Bad": "a\r\nInjected: 1" } })).rejects.toThrow(TypeError);
  });

  it("refuses bodies over the API's size limit before sending", async () => {
    const { c, calls } = client([]);
    const r = await c.emails.send({ from: "a@acme.com", to: "b@example.com", subject: "x", html: "x".repeat(4_000_001) });
    expect(r.error?.code).toBe("payload_too_large");
    expect(calls.length).toBe(0);
  });
});

describe("errors", () => {
  it("returns typed errors with code, request id and field pointers", async () => {
    const { c } = client([{ status: 422, body: { error: "to is required", code: "validation_error", errors: [{ pointer: "#/to", detail: "Required" }] } }]);
    const r = await c.emails.send({ from: "a@acme.com", to: "", subject: "x" });
    expect(r.data).toBeNull();
    expect(r.error).toBeInstanceOf(ValidationError);
    expect(r.error?.code).toBe("validation_error");
    expect(r.error?.requestId).toBe("req_123");
    expect(r.error?.errors[0]?.pointer).toBe("#/to");
  });

  it("maps 404 to NotFoundError", async () => {
    const { c } = client([{ status: 404, body: { error: "No such email", code: "not_found" } }]);
    const r = await c.emails.get("x");
    expect(r.error).toBeInstanceOf(NotFoundError);
  });

  it("reports a non-JSON success as invalid_response", async () => {
    const { c } = client([{ status: 200, body: "<html>" }]);
    const r = await c.account.get();
    expect(r.error?.code).toBe("invalid_response");
  });
});

describe("retries", () => {
  it("retries rate_limited with Retry-After and keeps the idempotency key", async () => {
    const { c, calls } = client([
      { status: 429, body: { error: "slow down", code: "rate_limited" }, headers: { "retry-after": "0" } },
      { status: 200, body: { id: "e1", data: [] } },
    ]);
    const r = await c.emails.send({ from: "a@acme.com", to: "b@example.com", subject: "x", text: "y" });
    expect(r.error).toBeNull();
    expect(calls.length).toBe(2);
    expect(calls[1]!.headers["Idempotency-Key"]).toBe(calls[0]!.headers["Idempotency-Key"]);
  });

  it.each(["plan_limit_reached", "daily_limit_reached", "trial_limit_reached", "agent_subscribe_limit", "scheduled_limit_reached"])(
    "never retries the quota answer %s",
    async (code) => {
      const { c, calls } = client([{ status: 429, body: { error: "limit", code }, headers: { "retry-after": "0" } }, { status: 200, body: {} }]);
      const r = await c.emails.send({ from: "a@acme.com", to: "b@example.com", subject: "x", text: "y" });
      expect(r.error).toBeInstanceOf(RateLimitError);
      expect(r.error?.code).toBe(code);
      expect(calls.length).toBe(1);
    },
  );

  it("doesn't retry when Retry-After is over 60 seconds", async () => {
    const { c, calls } = client([{ status: 429, body: { code: "rate_limited", error: "x" }, headers: { "retry-after": "120" } }]);
    const r = await c.account.get();
    expect(r.error?.retryAfter).toBe(120);
    expect(calls.length).toBe(1);
  });

  it("retries a 500 on a GET but not on a POST without an idempotency key", async () => {
    const a = client([{ status: 500, body: { code: "internal_error", error: "x" } }, { status: 200, body: {} }], { maxRetries: 1 });
    const r1 = await a.c.account.get();
    expect(r1.error).toBeNull();
    expect(a.calls.length).toBe(2);

    const b = client([{ status: 500, body: { code: "internal_error", error: "x" } }, { status: 200, body: {} }], { maxRetries: 1 });
    const r2 = await b.c.lists.create({ name: "VIP" } as never);
    expect(r2.error?.code).toBe("internal_error");
    expect(b.calls.length).toBe(1);
  });

  it("retries network errors on retry-safe calls and stops at maxRetries", async () => {
    const { c, calls } = client([new TypeError("socket hang up"), new TypeError("socket hang up"), new TypeError("socket hang up")], { maxRetries: 2 });
    const r = await c.account.get();
    expect(r.error?.code).toBe("network_error");
    expect(calls.length).toBe(3);
  }, 20_000);

  it("caps maxRetries at 5", async () => {
    const { c, calls } = client(Array.from({ length: 10 }, () => ({ status: 503, body: { code: "service_unavailable", error: "x" }, headers: { "retry-after": "0" } })), { maxRetries: 50 });
    await c.account.get();
    expect(calls.length).toBe(6);
  });
});

describe("security", () => {
  it("refuses http and credentials in the base URL, allows localhost", () => {
    expect(() => new Rampsend(KEY, { baseUrl: "http://api.example.com" })).toThrow(/https/);
    expect(() => new Rampsend(KEY, { baseUrl: "https://user:pw@api.example.com" })).toThrow(/credentials/);
    expect(new Rampsend(KEY, { baseUrl: "http://localhost:3000/api/v1" }).baseUrl).toBe("http://localhost:3000/api/v1");
  });

  it("needs a key", () => {
    const prev = process.env.RAMPSEND_API_KEY;
    delete process.env.RAMPSEND_API_KEY;
    expect(() => new Rampsend()).toThrow(/missing API key/);
    process.env.RAMPSEND_API_KEY = prev;
  });

  it("never shows the key in inspect, JSON or errors", async () => {
    const { c } = client([{ status: 401, body: { error: "The API key is missing, revoked or wrong", code: "invalid_api_key" } }]);
    expect(inspect(c, { depth: 5 })).not.toContain("SECRET");
    expect(JSON.stringify(c)).not.toContain("SECRET");
    const r = await c.account.get();
    expect(JSON.stringify({ ...r.error, message: r.error?.message, stack: r.error?.stack })).not.toContain("SECRET");
  });

  it("treats a redirect as an error and never follows it", async () => {
    const { c, calls } = client([{ status: 302, headers: { location: "https://evil.example/steal" } }]);
    const r = await c.account.get();
    expect(r.error?.code).toBe("unexpected_redirect");
    expect(calls.length).toBe(1);
  });

  it("refuses to run in a browser", () => {
    const g = globalThis as Record<string, unknown>;
    g.window = {};
    g.document = {};
    try {
      expect(() => new Rampsend(KEY)).toThrow(/servers only/);
    } finally {
      delete g.window;
      delete g.document;
    }
  });

  it("asks for @react-email/render only when react is used", async () => {
    const { c, calls } = client([]);
    await expect(c.emails.send({ from: "a@acme.com", to: "b@example.com", subject: "x", react: {} })).rejects.toThrow(/@react-email\/render/);
    expect(calls.length).toBe(0);
  });
});

describe("pagination", () => {
  it("follows cursors until next_cursor is null", async () => {
    const { c, calls } = client([
      { status: 200, body: { data: [{ id: "1" }, { id: "2" }], next_cursor: "c2" } },
      { status: 200, body: { data: [{ id: "3" }], next_cursor: null } },
    ]);
    const ids: string[] = [];
    for await (const e of c.emails.listAll({ limit: 2 })) ids.push((e as { id: string }).id);
    expect(ids).toEqual(["1", "2", "3"]);
    expect(calls[1]!.url).toContain("cursor=c2");
  });

  it("walks page-numbered lists while has_more", async () => {
    const { c, calls } = client([
      { status: 200, body: { data: [{ id: "1" }], page: 1, has_more: true } },
      { status: 200, body: { data: [{ id: "2" }], page: 2, has_more: false } },
    ]);
    const ids: string[] = [];
    for await (const p of c.profiles.listAll()) ids.push((p as { id: string }).id);
    expect(ids).toEqual(["1", "2"]);
    expect(calls[1]!.url).toContain("page=2");
  });

  it("throws the error from a failed page", async () => {
    const { c } = client([{ status: 403, body: { code: "missing_scope", error: "needs read" } }]);
    await expect(async () => { for await (const _ of c.emails.listAll()) void _; }).rejects.toMatchObject({ code: "missing_scope" });
  });
});

describe("special answers", () => {
  it("returns CSV answers as a string", async () => {
    const { c, calls } = client([{ status: 200, body: "email,status\nada@example.com,ok\n", headers: { "content-type": "text/csv; charset=utf-8" } }]);
    const r = await c.imports.getResultsCsv("imp_1");
    expect(r.error).toBeNull();
    expect(r.data).toBe("email,status\nada@example.com,ok\n");
    expect(calls[0]!.headers.Accept).toMatch(/^text\/csv/);
  });

  it("still reports a JSON error from a CSV endpoint as an error", async () => {
    const { c } = client([{ status: 404, body: { error: { code: "not_found", message: "No such import" } } }]);
    const r = await c.imports.getResultsCsv("imp_1");
    expect(r.error).toBeInstanceOf(NotFoundError);
  });

  it("waits past the client timeout for a long poll", async () => {
    const slow = (async (_url: string, init: RequestInit) => {
      await new Promise((res, rej) => {
        const t = setTimeout(res, 80);
        init.signal?.addEventListener("abort", () => { clearTimeout(t); rej(init.signal!.reason); });
      });
      return new Response(JSON.stringify({ messages: [], cursor: "c1", timed_out: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const c = new Rampsend(KEY, { baseUrl: "https://api.test/api/v1", fetch: slow, timeout: 20, maxRetries: 0 });
    const r = await c.inboxes.waitForMessages("11111111-1111-4111-8111-111111111111", { timeout: 1 });
    expect(r.error).toBeNull();
    expect(r.data?.cursor).toBe("c1");
    // An explicit per-call timeout still wins.
    const r2 = await c.inboxes.waitForMessages("11111111-1111-4111-8111-111111111111", { timeout: 1 }, { timeout: 20 });
    expect(r2.error?.code).toBe("timeout");
  });
});
