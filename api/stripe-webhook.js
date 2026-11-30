// Vercel serverless function — Stripe webhook. THIS is the authoritative
// source of truth for "paid". The browser never marks an order paid; only a
// verified Stripe event does, via the Supabase service-role key (server-side).
//
// Setup:
//   • Stripe → Developers → Webhooks → add endpoint
//     https://<your-domain>/api/stripe-webhook
//     Events: checkout.session.completed, checkout.session.async_payment_succeeded,
//     charge.refunded
//   • Env vars (Vercel, server-side, NOT VITE_):
//       STRIPE_SECRET_KEY         — sk_live_... (or sk_test_...)
//       STRIPE_WEBHOOK_SECRET     — whsec_... shown when you add the endpoint
//       SUPABASE_URL              — your project URL
//       SUPABASE_SERVICE_ROLE_KEY — the project's secret key, sb_secret_... (or, on
//                                   older projects, the legacy service_role key).
//                                   SECRET; bypasses RLS.
//
// We verify the Stripe signature, confirm the session is fully paid, and
// mark the matching order (by client_reference_id / metadata.orderId) paid.
// When a payment is refunded in full, we mark the order with that payment
// (orders.reference = the PaymentIntent id, written when it was paid) refunded.

import Stripe from 'stripe';

async function readRaw(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

// Stripe requires the raw request body to verify the signature; disable Vercel's
// default JSON body parser for this route.
export const config = { api: { bodyParser: false } };

// Supabase's new secret keys (sb_secret_...) go in the apikey header only; Supabase
// asks that they are not sent as "Authorization: Bearer". The legacy service_role
// key is a JWT (it starts with "eyJ") and is sent in both headers, as before.
export function supabaseHeaders(serviceKey) {
  const headers = {
    apikey: serviceKey,
    'content-type': 'application/json',
    prefer: 'return=minimal',
  };
  if (serviceKey.startsWith('eyJ')) headers.authorization = `Bearer ${serviceKey}`;
  return headers;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const supaUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!secret || !stripeKey || !supaUrl || !serviceKey) {
    console.error('stripe-webhook: missing env configuration');
    return res.status(500).json({ error: 'Webhook not configured.' });
  }

  const stripe = new Stripe(stripeKey);
  const raw = await readRaw(req);
  const signature = req.headers['stripe-signature'];

  let event;
  try {
    event = stripe.webhooks.constructEvent(raw, signature, secret);
  } catch (err) {
    console.warn('stripe-webhook signature verification failed', err?.message);
    return res.status(400).json({ error: 'Invalid signature' });
  }

  // Handle payment success events. Async payment methods (bank debit, etc.)
  // may fire checkout.session.async_payment_succeeded instead of completed.
  const paidEvents = new Set([
    'checkout.session.completed',
    'checkout.session.async_payment_succeeded',
  ]);

  if (event.type === 'charge.refunded') {
    return markRefunded(event.data.object || {}, res, supaUrl, serviceKey);
  }

  if (!paidEvents.has(event.type)) {
    return res.status(200).json({ ok: true, note: `ignored event ${event.type}` });
  }

  const session = event.data.object || {};
  const orderId = session.client_reference_id
    || session.metadata?.orderId
    || null;

  if (session.payment_status !== 'paid') {
    return res.status(200).json({ ok: true, note: `payment_status=${session.payment_status}` });
  }

  if (!orderId) {
    // Nothing to update — Stripe collected payment but we have no order row to mark.
    // This is not fatal; log for auditing.
    console.warn('stripe-webhook: paid session without orderId', session.id);
    return res.status(200).json({ ok: true, note: 'no orderId on session' });
  }

  try {
    // Only a new or already-paid order becomes paid: Stripe may resend this event
    // late, and it must not undo a refund or a later status.
    const patchRes = await fetch(
      `${supaUrl}/rest/v1/orders?id=eq.${encodeURIComponent(orderId)}&status=in.(submitted,paid)`,
      {
        method: 'PATCH',
        headers: supabaseHeaders(serviceKey),
        body: JSON.stringify({
          status: 'paid',
          reference: String(session.payment_intent || session.id),
        }),
      }
    );
    if (!patchRes.ok) {
      const detail = await patchRes.text();
      console.error('order patch failed', patchRes.status, detail);
      return res.status(500).json({ error: 'Could not update order.' });
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('stripe-webhook error', err);
    return res.status(500).json({ error: 'Webhook processing error.' });
  }
}

// A refund in Stripe (Payments → the payment → Refund) sends charge.refunded.
// Only a full refund changes the order; after a partial refund the order keeps
// its status and Stripe shows the refunded amount.
async function markRefunded(charge, res, supaUrl, serviceKey) {
  if (!charge.refunded) {
    return res.status(200).json({ ok: true, note: 'partial refund; order unchanged' });
  }
  const paymentIntent = typeof charge.payment_intent === 'string'
    ? charge.payment_intent
    : charge.payment_intent?.id;
  if (!paymentIntent) {
    console.warn('stripe-webhook: refunded charge without a payment_intent', charge.id);
    return res.status(200).json({ ok: true, note: 'no payment_intent on charge' });
  }

  try {
    const patchRes = await fetch(
      `${supaUrl}/rest/v1/orders?reference=eq.${encodeURIComponent(paymentIntent)}&select=id`,
      {
        method: 'PATCH',
        headers: { ...supabaseHeaders(serviceKey), prefer: 'return=representation' },
        body: JSON.stringify({ status: 'refunded' }),
      }
    );
    if (!patchRes.ok) {
      const detail = await patchRes.text();
      console.error('order refund patch failed', patchRes.status, detail);
      return res.status(500).json({ error: 'Could not update order.' });
    }
    const rows = await patchRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      // Not every payment is a shop order (an invoice, a payment made by hand in
      // Stripe). Answer 200 so Stripe does not keep resending it.
      console.warn('stripe-webhook: refund with no matching order', paymentIntent);
      return res.status(200).json({ ok: true, note: 'no order for this payment' });
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('stripe-webhook refund error', err);
    return res.status(500).json({ error: 'Webhook processing error.' });
  }
}
