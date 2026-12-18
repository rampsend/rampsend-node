# Rampsend for Node.js

The official Node.js and TypeScript SDK for the [Rampsend](https://www.rampsend.com) email API:
transactional and marketing email, events, profiles, lists, automations, inboxes and webhooks.

- Fully typed, generated from Rampsend's public API description, with a small hand-written core.
- Zero runtime dependencies. Runs on Node 18+, Bun, Deno and edge runtimes (anything with `fetch` and Web Crypto).
- Safe by default: HTTPS only, automatic idempotency keys, narrow retries that never work around a limit.

## Install

```bash
npm install rampsend
```

## Quick start

```ts
import { Rampsend } from "rampsend";

const rampsend = new Rampsend(process.env.RAMPSEND_API_KEY);

const { data, error } = await rampsend.emails.send({
  from: "Acme <hello@acme.com>",
  to: "ada@example.com",
  subject: "Welcome to Acme",
  html: "<p>Thanks for signing up, Ada.</p>",
});

if (error) console.error(error.code, error.message);
else console.log("queued", data.id);
```

The sender's domain must be verified in your workspace (`rampsend.domains.create(...)`, then add the records it lists).

## Authentication

Create an API key in the app under Developers → API keys. Pass it to the constructor, or set
`RAMPSEND_API_KEY` and call `new Rampsend()`. Keys carry scopes (`send`, `read`, `contacts`, …);
a call outside them answers `missing_scope`.

Keep keys on your server. The SDK refuses to start in a browser, because anyone who can read a
page can read the key in it.

## Sending

```ts
// Several emails in one request (up to 100)
await rampsend.emails.batch.send([
  { from: "Acme <hello@acme.com>", to: "ada@example.com", subject: "Your receipt", html: receiptHtml },
  { from: "Acme <hello@acme.com>", to: "alan@example.com", subject: "Your receipt", html: receiptHtml },
], { batchValidation: "permissive" });

// Later, at a set time
await rampsend.emails.send({ ...email, scheduled_at: "2027-01-05T09:00:00+01:00" });
await rampsend.emails.cancel(emailId);

// Attachments: small files inline as base64, big ones through an upload
await rampsend.emails.send({ ...email, attachments: [{ filename: "invoice.pdf", content: pdfBase64 }] });

// React email components (npm i @react-email/render)
await rampsend.emails.send({ from, to, subject, react: <WelcomeEmail name="Ada" /> });
```

Field names are exactly the API's (`reply_to`, `scheduled_at`, `template_id`), so the
[API reference](https://www.rampsend.com/developers) applies word for word.

### Idempotency

Every call that can create something sends an `Idempotency-Key`. The SDK makes a random one per
call and reuses it on retries, so a retry never sends twice. Pass your own to make retries across
processes safe too:

```ts
await rampsend.emails.send(email, { idempotencyKey: `order-confirmation/${order.id}` });
```

## Errors

Methods don't throw for API or network failures. They return `{ data, error, headers }`, with
exactly one of `data` and `error` set:

```ts
const { data, error } = await rampsend.domains.get(id);
if (error) {
  error.status;    // 404
  error.code;      // "not_found" (stable: branch on this)
  error.message;   // readable text
  error.requestId; // quote it to support
  error.errors;    // field problems: [{ pointer: "#/to/1", detail: "..." }]
}
```

`error` is a `RampsendError`, or one of its subclasses: `AuthenticationError`, `PermissionError`,
`NotFoundError`, `ConflictError`, `ValidationError`, `RateLimitError`, `ServerError`,
`ConnectionError`, `TimeoutError`. Client-side codes: `network_error`, `timeout`, `aborted`,
`invalid_response`, `unexpected_redirect`. Programmer mistakes (a missing key, an empty id) do throw.

## Retries

The SDK retries on its own only when waiting is the right answer: `rate_limited` and
`recipient_rate_limited` (after `Retry-After`), `service_unavailable`, and `idempotency_conflict`;
plus server errors, timeouts and dropped connections when the call is safe to repeat (reads,
replacements, deletes, and anything carrying an idempotency key). It never retries a plan, daily
or trial limit, and never waits more than 60 seconds. Default 2 retries with jittered backoff;
`maxRetries` (up to 5) on the client or per call; `0` turns them off.

```ts
const rampsend = new Rampsend(key, { maxRetries: 3, timeout: 10_000 });
await rampsend.emails.list({}, { maxRetries: 0, signal: AbortSignal.timeout(5_000) });
```

## Pagination

List methods return one page. Paginated lists also have an `…All()` version that walks every page:

```ts
for await (const email of rampsend.emails.listAll({ status: "bounced" })) {
  console.log(email.id, email.to);
}
```

`…All()` throws the `RampsendError` of a failed page, since an iterator can't return one.

## Webhooks

Rampsend signs webhooks with the Standard Webhooks scheme. Verify with the **raw** body:

```ts
// Next.js route handler
export async function POST(req: Request) {
  const raw = await req.text();
  try {
    const event = await rampsend.webhooks.verify(raw, req.headers, process.env.RAMPSEND_WEBHOOK_SECRET!);
    if (event.type === "email.bounced") { /* … */ }
    return new Response(null, { status: 204 });
  } catch {
    return new Response("invalid signature", { status: 400 });
  }
}
```

Use `webhook-id` to drop duplicates: retries carry the same id. `verifyWebhook` is also exported
on its own and needs no API key.

## Two-step changes

Some changes (publishing an automation, erasing a person's data, removing a suppression, …) can
answer with a summary and a `confirm_token` instead of acting. Show the summary to a person; to
apply, repeat the call with `confirm_token` in the params. The SDK never confirms for you.

## Every resource

`account`, `analytics`, `automations`, `csat`, `domains`, `draftFeedback`, `draftRequests`,
`drafts`, `emails`, `events`, `goodwillCoupons`, `inboxes`, `inboxLabels`, `inboxMessages`,
`inboxSenders`, `lists`, `metrics`, `privacy`, `profiles`, `savedReplies`, `scheduledReplies`,
`segments`, `settings`, `slack`, `storeActions`, `suppressions`, `threads`, `webhooks`.
Every method is listed in [REFERENCE.md](./REFERENCE.md).

## Security

- HTTPS only (`http://localhost` allowed for tests), redirects are refused, so your key is never
  sent anywhere but the API.
- The key is never in errors, logs, `console.log(client)` or `JSON.stringify(client)`.
- Ids are percent-encoded into paths, so untrusted input can't reach another endpoint.
- No telemetry: the only thing the SDK says about itself is `User-Agent: rampsend-node/<version>`.
- No runtime dependencies. `@react-email/render` is optional and loaded only when you pass `react`.

Found a security issue? Email security@email.rampsend.com rather than opening an issue.

## Differences from the conventions

None: this SDK is the reference for [the shared SDK conventions](../CONVENTIONS.md).

## License

MIT

## About this repository

This repository is a read-only mirror. The Rampsend Node.js SDK is developed in Rampsend's main
repository and copied here automatically on every change, so the code you see is exactly what
we ship. Generated folders are written from the Rampsend API description (`spec/` when present);
please don't edit them by hand.

- **Bugs and ideas:** open an issue here. We read every one.
- **Pull requests:** welcome as a way to show a fix. We port it into the main repository and
  credit you; the pull request itself is then closed, because the next sync would overwrite it.
- **Security issues:** never open a public issue. See [SECURITY.md](SECURITY.md).
