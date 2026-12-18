import { verifyWebhook } from "rampsend";

export async function POST(req: Request) {
  const raw = await req.text(); // the raw body: don't parse before verifying
  try {
    const event = await verifyWebhook(raw, req.headers, process.env.RAMPSEND_WEBHOOK_SECRET!);
    switch (event.type) {
      case "email.bounced":
      case "email.complained":
        // stop emailing this address in your own records
        break;
    }
    return new Response(null, { status: 204 });
  } catch {
    return new Response("invalid signature", { status: 400 });
  }
}
