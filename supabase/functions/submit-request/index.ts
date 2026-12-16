// MegaMed: receives equipment and recycling requests from the website,
// saves them with the service role (tables have no public policies),
// and emails the team plus a confirmation to the customer via Resend.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const str = (v: unknown, max: number) =>
  typeof v === "string" ? v.trim().slice(0, max) : "";
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );

async function sendEmail(to: string, subject: string, html: string, replyTo?: string) {
  const key = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("FROM_EMAIL");
  if (!key || !from || !to) {
    const missing = [!key && "RESEND_API_KEY", !from && "FROM_EMAIL", !to && "NOTIFY_EMAIL/recipient"].filter(Boolean);
    console.warn("email skipped, missing:", missing.join(", "));
    return false;
  }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from, to: [to], subject, html,
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
  });
  if (!r.ok) console.error("resend", r.status, await r.text());
  return r.ok;
}

const table = (rows: [string, string][]) =>
  `<table cellpadding="6" style="border-collapse:collapse;font:14px sans-serif">${
    rows.filter(([, v]) => v).map(([k, v]) =>
      `<tr><td style="color:#666">${esc(k)}</td><td><b>${esc(v)}</b></td></tr>`
    ).join("")
  }</table>`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ error: "Invalid request." }, 400);
  }

  // Honeypot: real visitors never fill this hidden field.
  if (str(b.website, 200)) return json({ ok: true });

  const name = str(b.name, 120);
  const email = str(b.email, 254).toLowerCase();
  const phone = str(b.phone, 40);
  if (name.length < 2) return json({ error: "Please enter your name." }, 400);
  if (!EMAIL_RE.test(email)) return json({ error: "Please enter a valid email address." }, 400);
  if (b.consent !== true) return json({ error: "Please agree to be contacted about your request." }, 400);

  const notify = Deno.env.get("NOTIFY_EMAIL") ?? "";
  const brand = Deno.env.get("BRAND_NAME") ?? "MegaMed";

  if (b.type === "request") {
    const item = str(b.item, 120);
    const mode = str(b.mode, 10);
    const location = str(b.location, 200);
    const needed = str(b.needed_by, 10);
    if (!item) return json({ error: "Please choose the equipment." }, 400);
    if (mode !== "Rent" && mode !== "Buy") return json({ error: "Choose rent or buy." }, 400);
    if (location.length < 2) return json({ error: "Add a delivery location." }, 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(needed)) return json({ error: "Add the date you need it by." }, 400);

    const row = {
      item, mode, location, needed_by: needed, name, email,
      phone: phone || null,
      physician_name: str(b.physician_name, 120) || null,
      physician_phone: str(b.physician_phone, 40) || null,
      notes: str(b.notes, 2000) || null,
      consent_at: new Date().toISOString(),
      sms_consent: b.sms_consent === true,
    };
    const { data, error } = await db.from("requests").insert(row).select("id").single();
    if (error) {
      console.error("insert requests", error);
      return json({ error: "We couldn't save your request. Please try again or call us." }, 500);
    }
    const ref = data.id.slice(0, 8).toUpperCase();
    const details = table([
      ["Reference", ref], ["Equipment", item], ["Rent or buy", mode],
      ["Delivery location", location], ["Needed by", needed], ["Name", name],
      ["Email", email], ["Phone", phone], ["Physician", row.physician_name ?? ""],
      ["Physician phone", row.physician_phone ?? ""], ["Notes", row.notes ?? ""],
      ["Text updates OK", row.sms_consent ? "Yes" : "No"],
    ]);
    await Promise.all([
      sendEmail(notify, `New request ${ref}: ${mode} ${item} – ${location}`,
        `<h2>New equipment request</h2>${details}`, email),
      sendEmail(email, `We received your request (${ref})`,
        `<p>Hi ${esc(name)},</p><p>Thanks for your request. Our team will contact you shortly to confirm availability, price and delivery.</p>${details}<p>– ${esc(brand)}</p>`,
        notify || undefined),
    ]);
    return json({ ok: true, ref });
  }

  if (b.type === "recycle") {
    const equipment = str(b.equipment, 120);
    const quantity = Number(b.quantity);
    const zip = str(b.zip, 5);
    if (!equipment) return json({ error: "Please choose the equipment." }, 400);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 500)
      return json({ error: "Enter a quantity between 1 and 500." }, 400);
    if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit ZIP code." }, 400);

    const row = {
      equipment, quantity, zip, name, email,
      phone: phone || null,
      brand: str(b.brand, 120) || null,
      condition: str(b.condition, 40) || null,
    };
    const { data, error } = await db.from("recycle_requests").insert(row).select("id").single();
    if (error) {
      console.error("insert recycle", error);
      return json({ error: "We couldn't save your request. Please try again or call us." }, 500);
    }
    const ref = data.id.slice(0, 8).toUpperCase();
    const details = table([
      ["Reference", ref], ["Equipment", equipment], ["Brand and model", row.brand ?? ""],
      ["Quantity", String(quantity)], ["Condition", row.condition ?? ""],
      ["Pickup ZIP", zip], ["Name", name], ["Email", email], ["Phone", phone],
    ]);
    await Promise.all([
      sendEmail(notify, `New recycling request ${ref}: ${quantity} x ${equipment} – ${zip}`,
        `<h2>New recycling request</h2>${details}`, email),
      sendEmail(email, `We received your recycling request (${ref})`,
        `<p>Hi ${esc(name)},</p><p>Thanks for recycling with us. We'll email you a shipping label or pickup details shortly.</p>${details}<p>– ${esc(brand)}</p>`,
        notify || undefined),
    ]);
    return json({ ok: true, ref });
  }

  return json({ error: "Unknown request type." }, 400);
});
