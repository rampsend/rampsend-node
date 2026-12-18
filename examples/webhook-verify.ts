// A plain Node server that verifies Rampsend webhooks. Set RAMPSEND_WEBHOOK_SECRET (whsec_…).
import { createServer } from "node:http";
import { verifyWebhook } from "rampsend";

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    const event = await verifyWebhook(Buffer.concat(chunks), req.headers, process.env.RAMPSEND_WEBHOOK_SECRET!);
    console.log(event.type, event.data);
    res.writeHead(204).end();
  } catch {
    res.writeHead(400).end("invalid signature");
  }
}).listen(3000);
