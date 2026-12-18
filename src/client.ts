import { type ClientOptions, DEFAULT_BASE_URL, HttpTransport, checkBaseUrl } from "./core.js";
import { Resources, WebhooksResource } from "./generated/resources.js";
import { verifyWebhook, signWebhook, type VerifyOptions, type WebhookEvent, type WebhookHeaders } from "./webhooks.js";

function env(name: string): string | undefined {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return p?.env?.[name];
}

function inBrowser(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown };
  return typeof g.window !== "undefined" && typeof g.document !== "undefined";
}

declare module "./generated/resources.js" {
  interface WebhooksResource {
    /**
     * Verifies a webhook request's signature locally (Standard Webhooks) and returns the event.
     * Pass the RAW body. Throws WebhookVerificationError when it doesn't verify.
     */
    verify<T = Record<string, unknown>>(payload: string | Uint8Array | ArrayBuffer, headers: WebhookHeaders | Headers | Record<string, unknown>, secret: string, options?: VerifyOptions): Promise<WebhookEvent<T>>;
    /** Signs a payload like Rampsend does (for your tests). */
    sign(payload: string, id: string, timestamp: number, secret: string): Promise<string>;
  }
}
WebhooksResource.prototype.verify = verifyWebhook;
WebhooksResource.prototype.sign = signWebhook;

/**
 * The Rampsend API client. Server-side only: never ship an API key to a browser or app.
 *
 * ```ts
 * const rampsend = new Rampsend(process.env.RAMPSEND_API_KEY);
 * const { data, error } = await rampsend.emails.send({ from: "Acme <hello@acme.com>", to: "ada@example.com", subject: "Hi", html: "<p>Hi</p>" });
 * ```
 */
export class Rampsend extends Resources {
  readonly #transport: HttpTransport;
  readonly baseUrl: string;

  constructor(apiKey?: string, options?: Omit<ClientOptions, "apiKey">);
  constructor(options?: ClientOptions);
  constructor(a?: string | ClientOptions, b: Omit<ClientOptions, "apiKey"> = {}) {
    super();
    if (inBrowser()) {
      throw new Error("Rampsend: this SDK runs on servers only. Never put an API key in browser code.");
    }
    const opts: ClientOptions = typeof a === "string" ? { ...b, apiKey: a } : { ...(a ?? {}) };
    const apiKey = opts.apiKey ?? env("RAMPSEND_API_KEY");
    if (!apiKey || typeof apiKey !== "string") {
      throw new Error("Rampsend: missing API key. Pass it to new Rampsend(key) or set RAMPSEND_API_KEY.");
    }
    if (/\s/.test(apiKey)) throw new Error("Rampsend: the API key contains whitespace");
    this.baseUrl = checkBaseUrl(opts.baseUrl ?? env("RAMPSEND_BASE_URL") ?? DEFAULT_BASE_URL);
    this.#transport = new HttpTransport(apiKey, opts, this.baseUrl);
    this._mount(this.#transport);
  }

  toJSON() { return { baseUrl: this.baseUrl }; }
  [Symbol.for("nodejs.util.inspect.custom")]() { return `Rampsend { baseUrl: '${this.baseUrl}' }`; }
}
