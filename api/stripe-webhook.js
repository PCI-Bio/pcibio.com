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
//       STRIPE_SECRET_KEY         — sk_live_/rk_live_... (or test). A restricted key needs
//                                   Checkout Sessions: Write (read is included; refunds
//                                   use it to find an order that has no payment id yet).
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

// Orders are created by Supabase with uuid ids; anything else cannot be an order,
// and Supabase would refuse the update (Stripe would then resend it for days).
const ORDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Builds the Stripe client; tests replace it so they need no network.
export const deps = { stripe: (key) => new Stripe(key) };

// PATCH the orders that match `filter`. Returns the ids it changed, or null when
// Supabase refused the update.
async function patchOrders(supaUrl, serviceKey, filter, body) {
  const patchRes = await fetch(`${supaUrl}/rest/v1/orders?${filter}&select=id`, {
    method: 'PATCH',
    headers: { ...supabaseHeaders(serviceKey), prefer: 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!patchRes.ok) {
    const detail = await patchRes.text();
    console.error('order patch failed', patchRes.status, detail);
    return null;
  }
  const rows = await patchRes.json().catch(() => []);
  return Array.isArray(rows) ? rows : [];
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

  const stripe = deps.stripe(stripeKey);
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
    return markRefunded(event.data.object || {}, res, supaUrl, serviceKey, stripe);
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

  if (!orderId || !ORDER_ID.test(orderId)) {
    // Nothing to update — Stripe collected payment but we have no order row to mark.
    // This is not fatal; log for auditing.
    console.warn('stripe-webhook: paid session without orderId', session.id);
    return res.status(200).json({ ok: true, note: 'no orderId on session' });
  }

  try {
    // Only a new or already-paid order becomes paid: Stripe may resend this event
    // late, and it must not undo a refund or a later status.
    const rows = await patchOrders(
      supaUrl,
      serviceKey,
      `id=eq.${encodeURIComponent(orderId)}&status=in.(submitted,paid)`,
      { status: 'paid', reference: String(session.payment_intent || session.id) }
    );
    if (rows === null) return res.status(500).json({ error: 'Could not update order.' });
    if (rows.length === 0) {
      // The order is missing, or already shipped, completed, cancelled or refunded.
      console.warn('stripe-webhook: paid event changed no order', orderId);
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
async function markRefunded(charge, res, supaUrl, serviceKey, stripe) {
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
    // Usually the order already carries this payment's id, written when it was paid.
    let rows = await patchOrders(
      supaUrl,
      serviceKey,
      `reference=eq.${encodeURIComponent(paymentIntent)}`,
      { status: 'refunded' }
    );
    if (rows === null) return res.status(500).json({ error: 'Could not update order.' });
    if (rows.length > 0) return res.status(200).json({ ok: true });

    // If the paid event has not landed yet (Stripe is still retrying it), the order
    // has no payment id. Find it through the checkout that took this payment, and
    // write the id as well, so the late paid event cannot turn it back to paid.
    let orderId = null;
    try {
      const found = await stripe.checkout.sessions.list({ payment_intent: paymentIntent, limit: 1 });
      const session = found?.data?.[0];
      const id = session?.client_reference_id || session?.metadata?.orderId;
      orderId = typeof id === 'string' && ORDER_ID.test(id) ? id : null;
    } catch (err) {
      if (err?.type !== 'StripePermissionError') throw err;
      console.warn('stripe-webhook: the Stripe key cannot read checkouts', err.code);
    }
    if (orderId) {
      rows = await patchOrders(
        supaUrl,
        serviceKey,
        `id=eq.${encodeURIComponent(orderId)}&status=in.(submitted,paid)`,
        { status: 'refunded', reference: paymentIntent }
      );
      if (rows === null) return res.status(500).json({ error: 'Could not update order.' });
      if (rows.length > 0) return res.status(200).json({ ok: true });
    }

    // Not every payment is a shop order (an invoice, a payment made by hand in
    // Stripe). Answer 200 so Stripe does not keep resending it.
    console.warn('stripe-webhook: refund with no matching order', paymentIntent);
    return res.status(200).json({ ok: true, note: 'no order for this payment' });
  } catch (err) {
    console.error('stripe-webhook refund error', err?.type || err?.name, err?.code, err?.requestId, err?.type ? '' : err?.message);
    return res.status(500).json({ error: 'Webhook processing error.' });
  }
}
