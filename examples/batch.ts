import { Rampsend } from "rampsend";

const rampsend = new Rampsend();
const people = [{ email: "ada@example.com", name: "Ada" }, { email: "alan@example.com", name: "Alan" }];

const { data, error } = await rampsend.emails.batch.send(
  people.map((p) => ({ from: "Acme <hello@acme.com>", to: p.email, subject: `Hi ${p.name}`, text: `Hello ${p.name}!` })),
  { batchValidation: "permissive", idempotencyKey: "digest/2027-01-05" },
);
if (error) throw error;
console.log(data);
