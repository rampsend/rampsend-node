// npx tsx examples/send-email.ts   (needs RAMPSEND_API_KEY and a verified sending domain)
import { Rampsend } from "rampsend";

const rampsend = new Rampsend();

const { data, error } = await rampsend.emails.send({
  from: "Acme <hello@acme.com>",
  to: "ada@example.com",
  subject: "Your order is on its way",
  html: "<p>Hi Ada, your order shipped today.</p>",
  tags: { type: "shipping" },
});
if (error) {
  console.error(`${error.code}: ${error.message} (request ${error.requestId})`);
  process.exit(1);
}
console.log("Accepted:", data.id, data.status);
