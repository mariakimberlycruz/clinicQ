// A payment that arrives after the booking is gone is refunded automatically (Online:AutoRefundLate, on by default).
// Run against a SECOND API process whose PayMongo is a local FAKE; the shared test API keeps the setting off so the older "late payment" tests see the flagged state.
// This proves the request shape and the retry/idempotency logic. It does NOT prove that a live PayMongo account works.
import test from 'node:test';
import assert from 'node:assert/strict';
import { admin } from './lib.mjs';
import { sql, clinicWorld, patient, apptStatus, apptRow, count, audit, onlineAppt, fakeServer, startApi, signWith, webhook, paidEvent } from './appointments-kit.mjs';

const PORT2 = Number(process.env.CQ_PORT || 5099) + 20;
const payState = id => sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${id}`);

async function lateWorld(api2, w, name, time) {
  const p = await patient(name); const a = await onlineAppt(w, p, time);
  const cs = await api2.call('POST', '/api/online/checkout', { appointmentId: a.id }, p.token); assert.equal(cs.status, 200, cs.text);
  sql(`UPDATE appt.Appointment SET HoldUntil = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE AppointmentId = ${a.id}`);
  assert.equal((await api2.call('POST', '/api/jobs/run', {}, await admin())).status, 200); assert.equal(apptStatus(a.id), 'EXPIRED');
  const raw = paidEvent(a.id, 50000, 'evt_late_' + a.id + Date.now(), 'pay_late_' + a.id);
  const r = await webhook(api2.base, raw, signWith('whsec_real', raw)); assert.equal(r.status, 200); assert.equal(r.body.late, true);
  assert.equal(payState(a.id), 'LATE'); assert.equal(apptRow(a.id, 'NeedsRefund'), '1');
  return { a, p };
}

test('late payment: refunded by the job with the payment id and amount; done once; a provider failure is retried; parallel jobs refund once', async () => {
  let mode = { refund: 200 };
  const f = await fakeServer((req, rsp) => {
    rsp.setHeader('content-type', 'application/json');
    if (req.url === '/v1/checkout_sessions') { rsp.end(JSON.stringify({ data: { id: 'cs_live_' + Date.now().toString(36), attributes: { checkout_url: 'https://checkout.paymongo.com/x' } } })); }
    else if (req.url === '/v1/refunds') { rsp.statusCode = mode.refund; rsp.end(mode.refund === 200 ? '{"data":{"id":"ref_1"}}' : '{"errors":[{"detail":"boom"}]}'); }
    else { rsp.statusCode = 404; rsp.end('{}'); }
  });
  const api2 = await startApi(PORT2, { Paymongo__SecretKey: 'sk_test_abc', Paymongo__Url: f.url, Paymongo__WebhookSecret: 'whsec_real', Dev__ShowOtp: 'false', Jobs__Enabled: 'false', Online__AutoRefundLate: 'true' });
  try {
    const w = await clinicWorld({ capacity: 6 }); const refunds = () => f.seen.filter(x => x.url === '/v1/refunds');
    // 1. the happy path
    const one = await lateWorld(api2, w, 'Ana', '09:00'); const before = refunds().length;
    const j = await api2.call('POST', '/api/jobs/run', {}, await admin()); assert.equal(j.status, 200, j.text); assert.ok(j.body.lateRefunded >= 1);
    assert.equal(payState(one.a.id), 'REFUNDED'); assert.equal(apptRow(one.a.id, 'NeedsRefund'), '0'); assert.equal(apptStatus(one.a.id), 'EXPIRED', 'the booking itself stays released');
    const sent = refunds().slice(before).map(x => JSON.parse(x.body).data.attributes); assert.equal(sent.length, 1); assert.equal(sent[0].payment_id, 'pay_late_' + one.a.id); assert.equal(sent[0].amount, 50000);
    assert.equal(audit('payment.refund.late', one.a.id), 1);
    // 2. nothing happens twice
    const n = refunds().length; const again = await api2.call('POST', '/api/jobs/run', {}, await admin()); assert.equal(again.body.lateRefunded, 0); assert.equal(refunds().length, n);
    // 3. the provider fails: the payment stays flagged (LATE), the failure is audited, the next job run succeeds
    mode.refund = 500; const two = await lateWorld(api2, w, 'Ben', '09:15');
    const fail = await api2.call('POST', '/api/jobs/run', {}, await admin()); assert.equal(fail.body.lateRefunded, 0); assert.equal(payState(two.a.id), 'LATE'); assert.equal(apptRow(two.a.id, 'NeedsRefund'), '1'); assert.ok(audit('payment.refund.failed', two.a.id) >= 1);
    mode.refund = 200; const ok2 = await api2.call('POST', '/api/jobs/run', {}, await admin()); assert.equal(ok2.body.lateRefunded, 1); assert.equal(payState(two.a.id), 'REFUNDED'); assert.equal(apptRow(two.a.id, 'NeedsRefund'), '0');
    // 4. four jobs at the same moment send ONE refund for one late payment
    const three = await lateWorld(api2, w, 'Cy', '09:30'); const m = refunds().length; const admTok = await admin();
    const rs = await Promise.all(Array.from({ length: 4 }, () => api2.call('POST', '/api/jobs/run', {}, admTok))); assert.ok(rs.every(r => r.status === 200), JSON.stringify(rs.map(r => r.status)));
    assert.equal(refunds().length - m, 1, 'one refund request, not four'); assert.equal(payState(three.a.id), 'REFUNDED'); assert.equal(rs.reduce((s, r) => s + r.body.lateRefunded, 0), 1);
  } finally { api2.stop(); f.s.close(); }
});

test('Online:AutoRefundLate=false leaves late payments flagged for a person to refund', async () => {
  const f = await fakeServer((req, rsp) => { rsp.setHeader('content-type', 'application/json'); if (req.url === '/v1/checkout_sessions') rsp.end(JSON.stringify({ data: { id: 'cs_live_x' + Date.now().toString(36), attributes: { checkout_url: 'https://c/x' } } })); else rsp.end('{"data":{"id":"ref"}}'); });
  const api2 = await startApi(PORT2 + 1, { Paymongo__SecretKey: 'sk_test_abc', Paymongo__Url: f.url, Paymongo__WebhookSecret: 'whsec_real', Dev__ShowOtp: 'false', Jobs__Enabled: 'false', Online__AutoRefundLate: 'false' });
  try {
    const w = await clinicWorld({ capacity: 2 }); const l = await lateWorld(api2, w, 'Dee', '09:00');
    const j = await api2.call('POST', '/api/jobs/run', {}, await admin()); assert.equal(j.body.lateRefunded, 0); assert.equal(payState(l.a.id), 'LATE'); assert.equal(f.seen.filter(x => x.url === '/v1/refunds').length, 0);
  } finally { api2.stop(); f.s.close(); }
});
