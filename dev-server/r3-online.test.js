const test = require('node:test'); const assert = require('node:assert'); const { boot } = require('./testkit');
async function world() {
  const k = await boot({ start: '2026-11-30T04:00:00Z', tokenTtl: 90 * 86400 }); const a = k.api;
  const br = (await a.post('/api/org/branches', { name: 'M' }, 'dev')).b; const c = (await a.post('/api/org/clinics', { name: 'C', branchId: br.id }, 'dev')).b; const du = await k.mkUser('DOCTOR', 'Dr R', 'r@x.ph');
  const d = (await a.post('/api/providers', { name: 'Dr Rey Reyes', prcNo: '111111', ptrNo: '7654321', userId: du.id, clinicIds: [c.id], onlineFee: 500, inPersonFee: 300 }, 'dev')).b;
  await a.post(`/api/providers/${d.id}/schedules`, { clinicId: c.id, weekday: 2, start: '09:00', end: '10:00', slotMinutes: 15, mode: 'BOTH' }, 'dev');
  const me = await k.patient('09171110000', { name: 'Ana Cruz' });
  const ap = (await a.post('/api/appointments', { providerId: d.id, clinicId: c.id, date: '2026-12-01', time: '09:00', mode: 'ONLINE' }, me.token)).b;
  return { k, a, c, d, du, me, ap };
}
const pay = async w => { const cs = (await w.a.post('/api/online/checkout', { appointmentId: w.ap.id }, w.me.token)).b; const m = (await w.a.post(`/api/online/mock-pay/${cs.checkoutId}`)).b;
  return fetch(w.k.base + '/api/webhooks/paymongo', { method: 'POST', headers: { 'content-type': 'application/json', 'paymongo-signature': m.signature }, body: m.raw }).then(async r => ({ s: r.status, b: await r.json(), m })); };

test('checkout -> signed webhook confirms the booking; bad signature, replay and wrong amount rejected', async () => {
  const w = await world(); assert.equal(w.ap.status, 'PENDING_PAYMENT'); const cs = (await w.a.post('/api/online/checkout', { appointmentId: w.ap.id }, w.me.token)); assert.equal(cs.s, 200); assert.equal(cs.b.amount, 500); assert.match(cs.b.url, /pay-mock/);
  const m = (await w.a.post(`/api/online/mock-pay/${cs.b.checkoutId}`)).b; const send = (sig, raw) => fetch(w.k.base + '/api/webhooks/paymongo', { method: 'POST', headers: { 'content-type': 'application/json', 'paymongo-signature': sig }, body: raw });
  assert.equal((await send('t=1,te=abc,li=', m.raw)).status, 401);                                                                         // forged
  assert.equal((await send(m.signature, m.raw + ' ')).status, 401);                                                                        // body tampered after signing
  const bad = JSON.parse(m.raw); bad.data.attributes.data.attributes.payments[0].attributes.amount = 100; const rawBad = JSON.stringify(bad); assert.equal((await send(w.k.core.signWebhook(rawBad), rawBad)).status, 422);   // underpaid
  assert.equal((await send(m.signature, m.raw)).status, 200); assert.equal((await send(m.signature, m.raw)).status, 200);                  // second delivery is a no-op
  assert.equal(w.k.core.db.onlinePayments.length, 1); assert.equal((await w.a.get('/api/me/appointments', w.me.token)).b.appointments[0].status, 'BOOKED');
  w.k.tick(10); assert.equal((await send(m.signature, m.raw)).status, 401);                                                                // stale signature (replay later)
  w.k.close();
});
test('payment after the hold expired is flagged for refund, not booked', async () => {
  const w = await world(); const cs = (await w.a.post('/api/online/checkout', { appointmentId: w.ap.id }, w.me.token)).b; const m = (await w.a.post(`/api/online/mock-pay/${cs.checkoutId}`)).b; w.k.tick(16); await w.a.post('/api/jobs/run', {}, 'dev');
  const r = await fetch(w.k.base + '/api/webhooks/paymongo', { method: 'POST', headers: { 'content-type': 'application/json', 'paymongo-signature': w.k.core.signWebhook(m.raw) }, body: m.raw }); assert.equal((await r.json()).late, true);
  assert.equal(w.k.core.db.appointments[0].needsRefund, true); assert.equal(w.k.core.db.appointments[0].status, 'EXPIRED'); assert.equal((await w.a.post('/api/online/checkout', { appointmentId: w.ap.id }, w.me.token)).s, 409); w.k.close();
});
test('cancel refunds a paid online booking in full; late cancel does not', async () => {
  const w = await world(); await pay(w); let refunds = []; w.k.core.gateway.refund = async x => { refunds.push(x); return { ok: true }; };
  const c = await w.a.post(`/api/appointments/${w.ap.id}/cancel`, {}, w.me.token); assert.equal(c.b.refund, 'FULL'); await new Promise(r => setTimeout(r, 20)); assert.equal(refunds.length, 1); assert.equal(refunds[0].amountCents, 50000); assert.equal(w.k.core.db.onlinePayments[0].status, 'REFUNDED');
  const w2 = await world(); await pay(w2); w2.k.set('2026-12-01T00:00:00Z'); const r2 = await w2.a.post(`/api/appointments/${w2.ap.id}/cancel`, {}, w2.me.token); assert.equal(r2.b.lateCancel, true); assert.equal(r2.b.refund, 'NONE'); w.k.close(); w2.k.close();
});
test('video room: only the two parties, only near the time, waiting room until the doctor admits, no recording', async () => {
  const w = await world(); assert.equal((await w.a.post(`/api/online/appointments/${w.ap.id}/join`, {}, w.me.token)).s, 409);                // unpaid
  await pay(w); assert.equal((await w.a.post(`/api/online/appointments/${w.ap.id}/join`, {}, w.me.token)).s, 409);                          // day before: too early
  w.k.set('2026-12-01T00:50:00Z'); const other = await w.k.patient('09173334444', { name: 'Eve' }); assert.equal((await w.a.post(`/api/online/appointments/${w.ap.id}/join`, {}, other.token)).s, 404);
  const j = (await w.a.post(`/api/online/appointments/${w.ap.id}/join`, {}, w.me.token)).b; assert.equal(j.admitted, false); assert.equal(j.url, null); assert.equal(j.recording, false);
  assert.equal((await w.a.get('/api/online/waiting', w.du.token)).b.waiting.length, 1); const dj = (await w.a.post(`/api/online/appointments/${w.ap.id}/join`, {}, w.du.token)).b; assert.equal(dj.admitted, true);
  const claims = JSON.parse(Buffer.from(dj.url.split('jwt=')[1].split('.')[1], 'base64url').toString()); assert.equal(claims.moderator, true); assert.equal(claims.features.recording, false); assert.match(claims.room, /^cq-/);
  await w.a.post(`/api/online/appointments/${w.ap.id}/admit`, {}, w.du.token); const pj = (await w.a.post(`/api/online/appointments/${w.ap.id}/join`, {}, w.me.token)).b; assert.equal(pj.admitted, true); assert.notEqual(pj.url, dj.url);
  assert.equal(JSON.parse(Buffer.from(pj.url.split('jwt=')[1].split('.')[1], 'base64url').toString()).moderator, false);
  assert.equal((await w.a.post(`/api/online/appointments/${w.ap.id}/end`, {}, w.me.token)).s, 403); assert.equal((await w.a.post(`/api/online/appointments/${w.ap.id}/end`, {}, w.du.token)).b.status, 'ENDED');
  w.k.set('2026-12-01T03:00:00Z'); assert.equal((await w.a.post(`/api/online/appointments/${w.ap.id}/join`, {}, w.me.token)).s, 409); w.k.close();   // after ending, no re-entry
});
test('e-prescription: needs PTR, verifies publicly, shows initials only, can be cancelled', async () => {
  const w = await world(); const items = [{ drug: 'Amoxicillin 500mg', dose: '1 cap', frequency: '3x a day', duration: '7 days', qty: 21 }];
  assert.equal((await w.a.post('/api/prescriptions', { appointmentId: w.ap.id, items }, w.me.token)).s, 403);                              // patients cannot issue
  assert.equal((await w.a.post('/api/prescriptions', { appointmentId: w.ap.id, items: [] }, w.du.token)).s, 400); assert.equal((await w.a.post('/api/prescriptions', { appointmentId: w.ap.id, items: [{ drug: 'x' }] }, w.du.token)).s, 400);
  const rx = (await w.a.post('/api/prescriptions', { appointmentId: w.ap.id, items }, w.du.token)); assert.equal(rx.s, 201); assert.equal(rx.b.ptrNo, '7654321');
  const v = (await w.a.get(`/api/public/rx/verify?id=${rx.b.id}&c=${rx.b.verifyCode}`)).b; assert.equal(v.valid, true); assert.equal(v.patientInitials, 'A.C.'); assert.equal(v.prcNo, '111111'); assert.ok(!JSON.stringify(v).includes('Cruz'));
  assert.equal((await w.a.get(`/api/public/rx/verify?id=${rx.b.id}&c=WRONGCODE1`)).b.valid, false);
  assert.equal((await w.a.get('/api/me/prescriptions', w.me.token)).b.prescriptions.length, 1);
  await w.a.post(`/api/prescriptions/${rx.b.id}/cancel`, {}, w.du.token); assert.equal((await w.a.get(`/api/public/rx/verify?id=${rx.b.id}&c=${rx.b.verifyCode}`)).b.valid, false); w.k.close();
});
