// Run with: npm test (node's built-in test runner; no keys or network needed).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';

const SECRET = 'whsec_test_only';
process.env.STRIPE_WEBHOOK_SECRET = SECRET;
process.env.STRIPE_SECRET_KEY = 'sk_test_not_used';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test_only';

const { default: handler } = await import('../api/stripe-webhook.js');
const { buyerEmail } = await import('../api/stripe-checkout.js');
const stripe = new Stripe('sk_test_not_used');

let calls;
let reply;
beforeEach(() => {
  calls = [];
  reply = { ok: true, status: 200, body: [] };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: reply.ok,
      status: reply.status,
      json: async () => reply.body,
      text: async () => JSON.stringify(reply.body),
    };
  };
});

async function deliver(type, object) {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const req = {
    method: 'POST',
    headers: { 'stripe-signature': signature },
    async *[Symbol.asyncIterator]() { yield Buffer.from(payload); },
  };
  const res = {
    code: 0, body: null, headers: {},
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; },
  };
  await handler(req, res);
  return res;
}

test('a paid session marks a new or paid order paid, never a refunded one', async () => {
  const res = await deliver('checkout.session.completed', {
    id: 'cs_1', payment_status: 'paid', payment_intent: 'pi_1', client_reference_id: 'order-1',
  });
  assert.equal(res.code, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/orders?id=eq.order-1&status=in.(submitted,paid)');
  assert.deepEqual(JSON.parse(calls[0].init.body), { status: 'paid', reference: 'pi_1' });
});

test('a full refund marks the order with that payment refunded', async () => {
  reply.body = [{ id: 'order-1' }];
  const res = await deliver('charge.refunded', { id: 'ch_1', refunded: true, payment_intent: 'pi_1' });
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'PATCH');
  assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/orders?reference=eq.pi_1&select=id');
  assert.deepEqual(JSON.parse(calls[0].init.body), { status: 'refunded' });
  assert.equal(calls[0].init.headers.prefer, 'return=representation');
  assert.equal(calls[0].init.headers.apikey, 'sb_secret_test_only');
  assert.equal(calls[0].init.headers.authorization, undefined);
});

test('a partial refund leaves the order alone', async () => {
  const res = await deliver('charge.refunded', { id: 'ch_1', refunded: false, amount_refunded: 500, payment_intent: 'pi_1' });
  assert.equal(res.code, 200);
  assert.equal(calls.length, 0);
});

test('a refund of a payment that is not a shop order answers 200', async () => {
  reply.body = [];
  const res = await deliver('charge.refunded', { id: 'ch_2', refunded: true, payment_intent: 'pi_other' });
  assert.equal(res.code, 200);
  assert.equal(res.body.note, 'no order for this payment');
});

test('a database error on a refund answers 500 so Stripe tries again', async () => {
  reply = { ok: false, status: 503, body: { message: 'down' } };
  const res = await deliver('charge.refunded', { id: 'ch_1', refunded: true, payment_intent: 'pi_1' });
  assert.equal(res.code, 500);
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
  await handler(req, res);
  assert.equal(res.code, 400);
});

test('checkout passes on a real email only', () => {
  assert.equal(buyerEmail(' buyer@example.com '), 'buyer@example.com');
  assert.equal(buyerEmail('not an email'), undefined);
  assert.equal(buyerEmail(''), undefined);
  assert.equal(buyerEmail(42), undefined);
  assert.equal(buyerEmail(`${'a'.repeat(250)}@x.com`), undefined);
});
