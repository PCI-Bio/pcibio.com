// Run with: npm test (node's built-in test runner; no keys or network needed).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';

const SECRET = 'whsec_test_only';
process.env.STRIPE_WEBHOOK_SECRET = SECRET;
process.env.STRIPE_SECRET_KEY = 'sk_test_not_used';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test_only';

const webhook = await import('../api/stripe-webhook.js');
const { buyerEmail, sessionParams, createSession } = await import('../api/stripe-checkout.js');
const signer = new Stripe('sk_test_not_used');
const OID = '3f2b8c1e-6a4d-4c2b-9e7f-0a1b2c3d4e5f'; // order ids are uuids

let calls; // every request to Supabase
let orders; // the fake orders table
let checkouts; // what Stripe's checkout list returns
let listError; // thrown by Stripe's checkout list, when set
let failSupabase;

// A small stand-in for Supabase's REST API: applies a PATCH to the rows its filters match.
function matches(row, params) {
  return [...params].every(([key, value]) => {
    if (key === 'select') return true;
    if (value.startsWith('eq.')) return String(row[key]) === value.slice(3);
    if (value.startsWith('in.(')) return value.slice(4, -1).split(',').includes(row[key]);
    throw new Error(`unexpected filter ${key}=${value}`);
  });
}

beforeEach(() => {
  calls = [];
  orders = [];
  checkouts = [];
  listError = null;
  failSupabase = false;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (failSupabase) {
      return { ok: false, status: 503, json: async () => ({}), text: async () => 'down' };
    }
    const hit = orders.filter((row) => matches(row, new URL(url).searchParams));
    hit.forEach((row) => Object.assign(row, JSON.parse(init.body)));
    const body = hit.map((row) => ({ id: row.id }));
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  webhook.deps.stripe = (key) => {
    const stripe = new Stripe(key);
    stripe.checkout.sessions.list = async (params) => {
      if (listError) throw listError;
      return { data: checkouts.filter((c) => c.payment_intent === params.payment_intent) };
    };
    return stripe;
  };
});

async function deliver(type, object) {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
  const signature = signer.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const req = {
    method: 'POST',
    headers: { 'stripe-signature': signature },
    async *[Symbol.asyncIterator]() { yield Buffer.from(payload); },
  };
  const res = {
    code: 0, body: null,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
    setHeader() {},
  };
  await webhook.default(req, res);
  return res;
}

const paid = (orderId = OID, pi = 'pi_1') => deliver('checkout.session.completed', {
  id: 'cs_1', payment_status: 'paid', payment_intent: pi, client_reference_id: orderId,
});
const refund = (pi = 'pi_1', refunded = true) =>
  deliver('charge.refunded', { id: 'ch_1', refunded, amount_refunded: 1500, payment_intent: pi });

test('a paid checkout marks the order paid and records the payment id', async () => {
  orders = [{ id: OID, status: 'submitted', reference: null }];
  const res = await paid();
  assert.equal(res.code, 200);
  assert.deepEqual(orders[0], { id: OID, status: 'paid', reference: 'pi_1' });
  assert.equal(calls[0].init.headers.apikey, 'sb_secret_test_only');
  assert.equal(calls[0].init.headers.authorization, undefined);
  // Without it Supabase answers 204 with no rows, and every update would look like a miss.
  assert.equal(calls[0].init.headers.prefer, 'return=representation');
  assert.match(calls[0].url, /&select=id$/);
});

test('a full refund marks the paid order refunded', async () => {
  orders = [{ id: OID, status: 'submitted', reference: null }];
  await paid();
  const res = await refund();
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(orders[0].status, 'refunded');
  assert.equal(calls[1].init.headers.prefer, 'return=representation');
});

test('a refund that arrives before the paid event still wins', async () => {
  orders = [{ id: OID, status: 'submitted', reference: null }];
  checkouts = [{ payment_intent: 'pi_1', client_reference_id: OID }];
  assert.equal((await refund()).code, 200);
  assert.deepEqual(orders[0], { id: OID, status: 'refunded', reference: 'pi_1' });
  assert.equal((await paid()).code, 200); // Stripe's late retry of the paid event
  assert.equal(orders[0].status, 'refunded');
});

test('a repeated paid event cannot undo a refund or a later status', async () => {
  orders = [{ id: OID, status: 'shipped', reference: 'pi_1' }];
  await paid();
  assert.equal(orders[0].status, 'shipped');
});

test('a partial refund leaves the order alone', async () => {
  orders = [{ id: OID, status: 'paid', reference: 'pi_1' }];
  const res = await refund('pi_1', false);
  assert.equal(res.code, 200);
  assert.equal(calls.length, 0);
  assert.equal(orders[0].status, 'paid');
});

test('a refund of a payment that is not a shop order answers 200', async () => {
  const res = await refund('pi_other');
  assert.equal(res.code, 200);
  assert.equal(res.body.note, 'no order for this payment');
});

test('a Stripe key that cannot read checkouts does not make Stripe resend for days', async () => {
  listError = Object.assign(new Error('no access'), { type: 'StripePermissionError' });
  const res = await refund('pi_other');
  assert.equal(res.code, 200);
});

test('any other Stripe error answers 500 so Stripe tries again', async () => {
  listError = Object.assign(new Error('timeout'), { type: 'StripeConnectionError' });
  const res = await refund('pi_other');
  assert.equal(res.code, 500);
});

test('a database error answers 500 so Stripe tries again', async () => {
  failSupabase = true;
  assert.equal((await refund()).code, 500);
  assert.equal((await paid()).code, 500);
});

test('a refund with the payment as an expanded object works too', async () => {
  orders = [{ id: OID, status: 'paid', reference: 'pi_1' }];
  await deliver('charge.refunded', { id: 'ch_1', refunded: true, payment_intent: { id: 'pi_1' } });
  assert.equal(orders[0].status, 'refunded');
});

test('a refunded charge without a payment id answers 200 and changes nothing', async () => {
  const res = await deliver('charge.refunded', { id: 'ch_1', refunded: true, payment_intent: null });
  assert.equal(res.code, 200);
  assert.equal(calls.length, 0);
});

test('a paid checkout with an id that cannot be an order changes nothing', async () => {
  const res = await paid('not-a-uuid');
  assert.equal(res.code, 200);
  assert.equal(calls.length, 0);
});

test('other events are ignored', async () => {
  const res = await deliver('charge.succeeded', { id: 'ch_1' });
  assert.equal(res.code, 200);
  assert.equal(calls.length, 0);
});

test('a bad signature is refused', async () => {
  const req = {
    method: 'POST',
    headers: { 'stripe-signature': 't=1,v1=bad' },
    async *[Symbol.asyncIterator]() { yield Buffer.from('{}'); },
  };
  const res = { code: 0, status(c) { this.code = c; return this; }, json() { return this; }, setHeader() {} };
  await webhook.default(req, res);
  assert.equal(res.code, 400);
});

test('checkout passes on a real email only', () => {
  assert.equal(buyerEmail(' buyer@example.com '), 'buyer@example.com');
  assert.equal(buyerEmail('not an email'), undefined);
  assert.equal(buyerEmail(''), undefined);
  assert.equal(buyerEmail(42), undefined);
  assert.equal(buyerEmail(`${'a'.repeat(250)}@x.com`), undefined);
});

test('checkout sends the email to Stripe and links the order', async () => {
  const sent = [];
  const stripe = { checkout: { sessions: { create: async (p) => { sent.push(p); return { url: 'u' }; } } } };
  const params = sessionParams({ line_items: [], origin: 'https://pcibio.com', orderId: OID });
  await createSession(stripe, params, 'buyer@example.com');
  assert.equal(sent[0].customer_email, 'buyer@example.com');
  assert.equal(sent[0].client_reference_id, OID);
  assert.equal(sent[0].metadata.orderId, OID);
});

test('checkout goes ahead without the email when Stripe refuses it', async () => {
  const sent = [];
  const stripe = { checkout: { sessions: { create: async (p) => {
    sent.push(p);
    if (p.customer_email) throw Object.assign(new Error('Invalid email'), { type: 'StripeInvalidRequestError', param: 'customer_email' });
    return { url: 'u' };
  } } } };
  const session = await createSession(stripe, sessionParams({ line_items: [], origin: 'https://pcibio.com' }), 'odd@example.com');
  assert.equal(session.url, 'u');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].customer_email, undefined);
});

test('checkout does not hide other Stripe errors', async () => {
  const stripe = { checkout: { sessions: { create: async () => {
    throw Object.assign(new Error('rate limit'), { type: 'StripeRateLimitError' });
  } } } };
  await assert.rejects(createSession(stripe, sessionParams({ line_items: [], origin: 'x' }), 'b@example.com'));
});
