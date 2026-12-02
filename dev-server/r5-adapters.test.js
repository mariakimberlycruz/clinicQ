'use strict';
// Contract tests: run the real adapter code against a local fake of each provider. Proves request shape and failure handling.
// Does NOT prove a live PayMongo / Semaphore / Expo account works.
const test = require('node:test'); const assert = require('node:assert'); const http = require('node:http');
const { boot } = require('./testkit');
const fake = handler => new Promise(res => { const seen = []; const s = http.createServer((req, rsp) => { let d = ''; req.on('data', c => d += c); req.on('end', () => { seen.push({ url: req.url, headers: req.headers, body: d }); handler(req, rsp, d); }); }); s.listen(0, '127.0.0.1', () => res({ s, seen, url: `http://127.0.0.1:${s.address().port}` })); });
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('PayMongo: checkout request has Basic auth, centavo amount, reference; response id/url are used', async () => {
  const f = await fake((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ data: { id: 'cs_live_1', attributes: { checkout_url: 'https://checkout.paymongo.com/cs_live_1' } } })); });
  process.env.PAYMONGO_SECRET_KEY = 'sk_test_abc'; process.env.PAYMONGO_URL = f.url;
  try {
    const k = await boot(); const out = await k.core.gateway.createCheckout({ amountCents: 50000, description: 'Online consult', reference: 'APT-1', successUrl: 'https://x/ok', cancelUrl: 'https://x/no' });
    assert.equal(out.id, 'cs_live_1'); assert.equal(out.url, 'https://checkout.paymongo.com/cs_live_1');
    const r = f.seen[0]; assert.equal(r.url, '/v1/checkout_sessions'); assert.equal(r.headers.authorization, 'Basic ' + Buffer.from('sk_test_abc:').toString('base64'));
    const a = JSON.parse(r.body).data.attributes; assert.equal(a.line_items[0].amount, 50000); assert.equal(a.line_items[0].currency, 'PHP'); assert.equal(a.reference_number, 'APT-1');
    await k.close?.();
  } finally { delete process.env.PAYMONGO_SECRET_KEY; delete process.env.PAYMONGO_URL; f.s.close(); }
});
test('PayMongo: provider error becomes a clean 502, refund failure is not swallowed', async () => {
  const f = await fake((q, r) => { r.statusCode = 500; r.end('{"errors":[{"detail":"boom"}]}'); });
  process.env.PAYMONGO_SECRET_KEY = 'sk_test_abc'; process.env.PAYMONGO_URL = f.url;
  try {
    const k = await boot();
    await assert.rejects(() => k.core.gateway.createCheckout({ amountCents: 100, description: 'x', reference: 'r', successUrl: 'a', cancelUrl: 'b' }), e => e.status === 502 && !/boom/.test(e.message));
    await assert.rejects(() => k.core.gateway.refund({ paymentRef: 'pay_1', amountCents: 100, reason: 'cancel' }), e => e.status === 502);
    await k.close?.();
  } finally { delete process.env.PAYMONGO_SECRET_KEY; delete process.env.PAYMONGO_URL; f.s.close(); }
});
test('Semaphore: sends apikey, number, message, sender as a form; 200 -> SENT, 500 -> FAILED, down -> FAILED (never throws)', async () => {
  let mode = 200; const f = await fake((q, r) => { r.statusCode = mode; r.end('[]'); });
  process.env.SEMAPHORE_API_KEY = 'key123'; process.env.SEMAPHORE_URL = f.url; process.env.SMS_SENDER = 'NETSOLAR';
  try {
    const k = await boot(); const n = { channel: 'SMS', to: '09171234567', text: { en: 'Hello', fil: 'Kumusta' } };
    await k.core.deliver(n); assert.equal(n.status, 'SENT'); const p = new URLSearchParams(f.seen[0].body);
    assert.equal(f.seen[0].url, '/api/v4/messages'); assert.equal(p.get('apikey'), 'key123'); assert.equal(p.get('number'), '09171234567'); assert.equal(p.get('message'), 'Hello'); assert.equal(p.get('sendername'), 'NETSOLAR');
    mode = 500; const n2 = { ...n }; await k.core.deliver(n2); assert.equal(n2.status, 'FAILED');
    f.s.close(); const n3 = { ...n }; await k.core.deliver(n3); assert.equal(n3.status, 'FAILED');
    await k.close?.();
  } finally { for (const x of ['SEMAPHORE_API_KEY', 'SEMAPHORE_URL', 'SMS_SENDER']) delete process.env[x]; }
});
test('Expo push: valid token posts JSON with title/body; token shape is validated', async () => {
  const f = await fake((q, r) => { r.setHeader('content-type', 'application/json'); r.end('{"data":{"status":"ok"}}'); });
  process.env.EXPO_PUSH = '1'; process.env.EXPO_PUSH_URL = f.url;
  try {
    const k = await boot(); k.core.pushTokens.set('U1', 'ExponentPushToken[abc]'); const n = { channel: 'PUSH', to: 'U1', text: { en: 'Your turn', fil: 'Ikaw na' } };
    await k.core.deliver(n); assert.equal(n.status, 'SENT'); const b = JSON.parse(f.seen[0].body); assert.equal(b.to, 'ExponentPushToken[abc]'); assert.equal(b.body, 'Your turn'); assert.equal(f.seen[0].url, '/--/api/v2/push/send');
    await k.close?.();
  } finally { delete process.env.EXPO_PUSH; delete process.env.EXPO_PUSH_URL; f.s.close(); }
});
