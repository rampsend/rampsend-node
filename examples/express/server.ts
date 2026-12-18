// Express: send email and receive webhooks. npm i express rampsend
import express from "express";
import { Rampsend } from "rampsend";

const app = express();
const rampsend = new Rampsend();

app.post("/signup", express.json(), async (req, res) => {
  const { data, error } = await rampsend.emails.send({
    from: "Acme <hello@acme.com>",
    to: req.body.email,
    subject: "Welcome to Acme",
    html: "<p>Thanks for joining.</p>",
  }, { idempotencyKey: `welcome/${req.body.email}` });
  if (error) return res.status(502).json({ error: error.code });
  res.json({ id: data.id });
});

// express.raw keeps the exact bytes the signature covers
app.post("/webhooks/rampsend", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = await rampsend.webhooks.verify(req.body, req.headers, process.env.RAMPSEND_WEBHOOK_SECRET!);
    console.log(event.type);
    res.sendStatus(204);
  } catch {
    res.status(400).send("invalid signature");
  }
});

app.listen(3000);
