// The PayMongo adapter, run against a local FAKE server (a second API process is started with Paymongo:SecretKey / Paymongo:Url pointing at it).
// This proves the request shape and the failure handling. It does NOT prove that a live PayMongo account works.
import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, ok, admin } from './lib.mjs';
import { sql, clinicWorld, patient, shift, apptStatus, count, audit, notes, signWith, webhook, paidEvent, onlineAppt, fakeServer, startApi } from './appointments-kit.mjs';

const PORT2 = Number(process.env.CQ_PORT || 5099) + 10;

test('PayMongo adapter: checkout request (Basic auth, centavos, reference), signed webhook with the configured secret, refunds, provider errors, retry of a failed refund', async () => {
  let mode = { checkout: 200, refund: 200 };
  const f = await fakeServer((req, rsp) => {
    rsp.setHeader('content-type', 'application/json');
    if (req.url === '/v1/checkout_sessions') { rsp.statusCode = mode.checkout; rsp.end(mode.checkout === 200 ? JSON.stringify({ data: { id: 'cs_live_' + Date.now().toString(36), attributes: { checkout_url: 'https://checkout.paymongo.com/cs_live_x' } } }) : '{"errors":[{"detail":"boom secret detail"}]}'); }
    else if (req.url === '/v1/refunds') { rsp.statusCode = mode.refund; rsp.end(mode.refund === 200 ? '{"data":{"id":"ref_1"}}' : '{"errors":[{"detail":"boom"}]}'); }
    else { rsp.statusCode = 404; rsp.end('{}'); }
  });
  const api2 = await startApi(PORT2, { Paymongo__SecretKey: 'sk_test_abc', Paymongo__Url: f.url, Paymongo__WebhookSecret: 'whsec_real', Dev__ShowOtp: 'false', Jobs__Enabled: 'false' });
  try {
    const a2 = await admin(); const w = await clinicWorld({ capacity: 4 }); const p = await patient('Ana'); const a = await onlineAppt(w, p);
    // --- checkout: the real adapter is used (no mock url) ---
    const cs = await api2.call('POST', '/api/online/checkout', { appointmentId: a.id, successUrl: 'https://clinic.example/ok', cancelUrl: 'https://clinic.example/no' }, p.token); assert.equal(cs.status, 200, cs.text);
    assert.match(cs.body.checkoutId, /^cs_live_/); assert.equal(cs.body.url, 'https://checkout.paymongo.com/cs_live_x'); assert.equal(cs.body.amount, 500);
    const req = f.seen.find(x => x.url === '/v1/checkout_sessions'); assert.equal(req.method, 'POST'); assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('sk_test_abc:').toString('base64'));
    const at = JSON.parse(req.body).data.attributes; assert.equal(at.line_items[0].amount, 50000); assert.equal(at.line_items[0].currency, 'PHP'); assert.equal(at.line_items[0].quantity, 1); assert.equal(at.reference_number, a.id);
    assert.equal(at.success_url, 'https://clinic.example/ok'); assert.equal(at.cancel_url, 'https://clinic.example/no'); assert.deepEqual(at.payment_method_types, ['gcash', 'card', 'paymaya', 'grab_pay']); assert.match(at.description, /Online consultation with Dr/);
    assert.equal(sql(`SELECT CheckoutId FROM appt.Appointment WHERE AppointmentId = ${a.id}`), cs.body.checkoutId);
    assert.equal((await api2.call('POST', `/api/online/mock-pay/${cs.body.checkoutId}`)).status, 404, 'the mock pay route exists only in Development with Dev:ShowOtp');
    // --- webhook: the secret comes from Paymongo:WebhookSecret ---
    const raw = paidEvent(a.id, 50000, 'evt_live_' + Date.now(), 'pay_live_1');
    assert.equal((await webhook(api2.base, raw, signWith('whsec_dev', raw))).status, 401, 'the development default is not accepted when a secret is configured');
    assert.equal((await webhook(api2.base, raw, signWith('whsec_real', raw, Math.floor(Date.now() / 1000) - 301))).status, 401, '5 minute tolerance');
    assert.equal((await webhook(api2.base, raw, signWith('whsec_real', raw))).status, 200); assert.equal(apptStatus(a.id), 'BOOKED'); assert.equal(sql(`SELECT ProviderRef FROM tele.OnlinePayment WHERE AppointmentId = ${a.id}`), 'pay_live_1');
    // the live ("li") signature slot works too
    const raw2 = paidEvent(99999999, 100); const t = Math.floor(Date.now() / 1000); const mac = (await import('node:crypto')).createHmac('sha256', 'whsec_real').update(`${t}.${raw2}`).digest('hex');
    assert.equal((await webhook(api2.base, raw2, `t=${t},te=,li=${mac}`)).body.unknown, true);
    // --- refund on cancel goes to the provider with the payment id and the amount ---
    const c = await api2.call('POST', `/api/appointments/${a.id}/cancel`, {}, p.token); assert.equal(c.status, 200); assert.equal(c.body.refund, 'FULL');
    const rf = f.seen.filter(x => x.url === '/v1/refunds'); assert.equal(rf.length, 1); const ra = JSON.parse(rf[0].body).data.attributes; assert.equal(ra.payment_id, 'pay_live_1'); assert.equal(ra.amount, 50000); assert.equal(rf[0].headers.authorization, 'Basic ' + Buffer.from('sk_test_abc:').toString('base64'));
    assert.equal(sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${a.id}`), 'REFUNDED');
    // --- provider error at checkout: a clean 502 that does not pass the provider's text on; the booking is untouched ---
    mode.checkout = 500; const b = await onlineAppt(w, p, '09:15'); const bad = await api2.call('POST', '/api/online/checkout', { appointmentId: b.id }, p.token);
    assert.equal(bad.status, 502); assert.ok(!/boom|secret/.test(bad.text)); assert.equal(apptStatus(b.id), 'PENDING_PAYMENT'); assert.equal(count(`tele.OnlinePayment WHERE AppointmentId = ${b.id}`), 0); mode.checkout = 200;
    // --- the provider is down at checkout ---
    // --- refund fails: the cancel still succeeds, the payment stays PAID, the failure is audited, and the job retries it ---
    const q = await patient('Ben'); const d = await onlineAppt(w, q, '09:30'); ok(await post('/api/online/checkout', { appointmentId: d.id }, q.token)); const rawD = paidEvent(d.id, 50000, 'evt_live_d' + Date.now(), 'pay_live_d');
    assert.equal((await webhook(api2.base, rawD, signWith('whsec_real', rawD))).status, 200);
    mode.refund = 500; const cd = await api2.call('POST', `/api/appointments/${d.id}/cancel`, {}, q.token); assert.equal(cd.status, 200); assert.equal(cd.body.refund, 'FULL');
    assert.equal(sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${d.id}`), 'PAID'); assert.equal(audit('payment.refund.failed', d.id), 1); assert.equal(f.seen.filter(x => x.url === '/v1/refunds').length, 2);
    mode.refund = 200; const j = await api2.call('POST', '/api/jobs/run', {}, a2); assert.equal(j.status, 200, j.text);
    const status = sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${d.id}`); assert.equal(status, 'REFUNDED');
    const calls = f.seen.filter(x => x.url === '/v1/refunds' && JSON.parse(x.body).data.attributes.payment_id === 'pay_live_d').length;
    // normally the retry above made the third call; if the other API process's own job got there first (it uses the local mock) only the failed call exists
    assert.ok(calls === 2 || (calls === 1 && j.body.refundsRetried === 0), `refund calls for the payment: ${calls}, retried by this job: ${j.body.refundsRetried}`);
    assert.equal(audit('payment.refund.retry', d.id) + audit('payment.refund.auto', d.id), 1, 'refunded exactly once');
  } finally { api2.stop(); f.s.close(); }
});

test('two API processes running the jobs at the same moment send each reminder, expire each hold and offer each slot once', async () => {
  const a = await admin(); const f = await fakeServer((q, r) => r.end('{}'));
  const api2 = await startApi(PORT2 + 1, { Paymongo__SecretKey: 'sk_test_abc', Paymongo__Url: f.url, Jobs__Enabled: 'false' });
  try {
    const w = await clinicWorld({ capacity: 1 }); const p = await patient('Ana'); const q = await patient('Ben'); const r = await patient('Cy');
    const rem = ok(await w.book(p.token, '09:00'), 201);
    const hold = await onlineAppt(w, q, '09:15'); sql(`UPDATE appt.Appointment SET HoldUntil = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE AppointmentId = ${hold.id}`);
    for (const t of ['09:30', '09:45']) ok(await w.book(w.a, t, { patientName: 'F' + t }), 201);
    // the day is full except what the expiring hold frees; r waits
    ok(await post('/api/waitlist', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date }, r.token), 201);
    shift(rem.id, 300);   // now the reminder is due (and its old slot is free again, which does not matter: the waitlist offer comes from the expiring hold)
    const runs = []; for (let i = 0; i < 4; i++) { runs.push(post('/api/jobs/run', {}, a)); runs.push(api2.call('POST', '/api/jobs/run', {}, a)); }
    const rs = await Promise.all(runs); assert.ok(rs.every(x => x.status === 200));
    assert.equal(notes('appointment.reminder', p.mobile), 1); assert.equal(apptStatus(hold.id), 'EXPIRED'); assert.equal(audit('appointment.expire', hold.id), 1);
    assert.equal(notes('waitlist.offer', r.id), 1); assert.equal(count(`appt.Waitlist WHERE UserId = ${r.id} AND Status = 'OFFERED'`), 1);
  } finally { api2.stop(); f.s.close(); }
});
