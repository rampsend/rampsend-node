// Next.js App Router: send from a route handler (runs on the server, so the key stays secret).
import { Rampsend } from "rampsend";

const rampsend = new Rampsend(process.env.RAMPSEND_API_KEY);

export async function POST(req: Request) {
  const { email } = (await req.json()) as { email: string };
  const { data, error } = await rampsend.emails.send({
    from: "Acme <hello@acme.com>",
    to: email,
    subject: "Your sign-in link",
    html: "<p>Click to sign in.</p>",
  });
  if (error) return Response.json({ error: error.message }, { status: error.status || 500 });
  return Response.json({ id: data.id });
}
