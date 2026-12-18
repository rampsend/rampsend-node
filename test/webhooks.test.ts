import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { Rampsend, WebhookVerificationError, verifyWebhook } from "../src/index.js";

// Standard Webhooks reference vector.
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const TS = 1614265330;
const BODY = '{"test": 2432232314}';
const SIG = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";
const headers = (sig = SIG, ts = String(TS)) => ({ "webhook-id": ID, "webhook-timestamp": ts, "webhook-signature": sig });

describe("webhooks.verify", () => {
  it("accepts the reference vector", async () => {
    const ev = await verifyWebhook(BODY, headers(), SECRET, { now: TS });
    expect(ev).toEqual({ test: 2432232314 });
  });

  it("matches an independent HMAC", async () => {
    const mac = createHmac("sha256", Buffer.from(SECRET.slice(6), "base64")).update(`${ID}.${TS}.${BODY}`).digest("base64");
    expect(`v1,${mac}`).toBe(SIG);
  });

  it("is on the client too and takes Headers and bytes", async () => {
    const c = new Rampsend("rs_test_x", { fetch: (async () => new Response()) as never });
    const h = new Headers(headers());
    expect(await c.webhooks.verify(new TextEncoder().encode(BODY), h, SECRET, { now: TS + 10 })).toEqual({ test: 2432232314 });
  });

  it("accepts any of several signatures", async () => {
    await expect(verifyWebhook(BODY, headers(`v1,Zm9v v2,abc ${SIG}`), SECRET, { now: TS })).resolves.toBeTruthy();
  });

  it.each([
    ["a tampered body", () => verifyWebhook(BODY.replace("2", "3"), headers(), SECRET, { now: TS })],
    ["a wrong secret", () => verifyWebhook(BODY, headers(), "whsec_" + Buffer.alloc(24, 1).toString("base64"), { now: TS })],
    ["an old timestamp", () => verifyWebhook(BODY, headers(), SECRET, { now: TS + 301 })],
    ["a future timestamp", () => verifyWebhook(BODY, headers(), SECRET, { now: TS - 301 })],
    ["a missing header", () => verifyWebhook(BODY, { "webhook-id": ID }, SECRET, { now: TS })],
    ["only non-v1 signatures", () => verifyWebhook(BODY, headers(SIG.replace("v1", "v2")), SECRET, { now: TS })],
    ["a parsed object", () => verifyWebhook({ test: 1 } as never, headers(), SECRET, { now: TS })],
    ["a bad timestamp", () => verifyWebhook(BODY, headers(SIG, "12abc"), SECRET, { now: TS })],
  ])("rejects %s", async (_, fn) => {
    await expect(fn()).rejects.toBeInstanceOf(WebhookVerificationError);
  });

  it("never puts the secret in the error", async () => {
    try { await verifyWebhook(BODY, headers(), SECRET, { now: TS + 999 }); } catch (e) {
      expect(String((e as Error).message)).not.toContain(SECRET.slice(6));
    }
  });
});
