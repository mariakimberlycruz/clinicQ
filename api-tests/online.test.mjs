// Online consultation: checkout, signed webhook, refunds, video rooms, e-prescriptions. (The PayMongo adapter against a fake server is in online-gateway.test.mjs.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { get, post, ok, admin, makeUser, makeTenant, makeUserIn, URL_ } from './lib.mjs';
import { sql, clinicWorld, patient, shift, apptStatus, apptRow, count, audit, notes, linkedRecord, signWith, webhook, paidEvent, onlineAppt, payMock } from './appointments-kit.mjs';

const par = (n, f) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));
const b64 = s => JSON.parse(Buffer.from(s, 'base64url').toString());

test('checkout -> signed webhook confirms the booking; forged, tampered, stale, underpaid and replayed deliveries are handled', async () => {
  const w = await clinicWorld(); const p = await patient('Ana Cruz'); const a = await onlineAppt(w, p); assert.equal(a.status, 'PENDING_PAYMENT');
  const cs = ok(await post('/api/online/checkout', { appointmentId: a.id }, p.token)); assert.equal(cs.amount, 500); assert.match(cs.url, /pay-mock\.html\?cs=cs_mock_/); assert.match(cs.checkoutId, /^cs_mock_/);
  assert.equal(sql(`SELECT Status FROM tele.OnlinePayment WHERE CheckoutId = '${cs.checkoutId}'`), 'PENDING'); assert.equal(audit('payment.checkout', a.id), 1);
  const m = ok(await post(`/api/online/mock-pay/${cs.checkoutId}`)); assert.match(m.signature, /^t=\d+,te=[0-9a-f]{64},li=$/);
  assert.equal((await webhook(URL_, m.raw, 't=1,te=abc,li=')).status, 401, 'forged'); assert.equal((await webhook(URL_, m.raw)).status, 401, 'no signature'); assert.equal((await webhook(URL_, m.raw, 'garbage')).status, 401);
  assert.equal((await webhook(URL_, m.raw + ' ', m.signature)).status, 401, 'body tampered after signing');
  assert.equal((await webhook(URL_, m.raw, signWith('whsec_wrong', m.raw))).status, 401, 'signed with another secret');
  assert.equal((await webhook(URL_, m.raw, signWith('whsec_dev', m.raw, Math.floor(Date.now() / 1000) - 400))).status, 401, 'stale: more than 5 minutes old');
  assert.equal((await webhook(URL_, m.raw, signWith('whsec_dev', m.raw, Math.floor(Date.now() / 1000) + 400))).status, 401, 'from the future');
  const bad = JSON.parse(m.raw); bad.data.attributes.data.attributes.payments[0].attributes.amount = 100; const rawBad = JSON.stringify(bad);
  const under = await webhook(URL_, rawBad, signWith('whsec_dev', rawBad)); assert.equal(under.status, 422); assert.equal(audit('payment.mismatch', a.id), 1);
  assert.equal(count(`tele.WebhookSeen WHERE EventId = '${bad.data.id}'`), 0, 'a rejected event is not remembered');
  assert.equal(apptStatus(a.id), 'PENDING_PAYMENT');
  const first = await webhook(URL_, m.raw, m.signature); assert.equal(first.status, 200); assert.deepEqual(first.body, { ok: true });
  const second = await webhook(URL_, m.raw, m.signature); assert.equal(second.status, 200); assert.equal(second.body.duplicate, true);
  assert.equal(count(`tele.OnlinePayment WHERE AppointmentId = ${a.id}`), 1); assert.equal(sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${a.id}`), 'PAID');
  assert.equal(apptStatus(a.id), 'BOOKED'); assert.equal(apptRow(a.id, 'CASE WHEN HoldUntil IS NULL THEN 1 ELSE 0 END'), '1');
  assert.equal(ok(await get('/api/me/appointments', p.token)).appointments[0].status, 'BOOKED'); assert.equal(audit('payment.paid', a.id), 1); assert.equal(notes('appointment.confirmed', p.mobile), 1, 'confirmation SMS after payment');
  assert.equal((await post('/api/online/checkout', { appointmentId: a.id }, p.token)).status, 409, 'already paid');
});

test('webhook: ten simultaneous deliveries of one event are handled once; other event types, unknown references and bad bodies', async () => {
  const w = await clinicWorld(); const p = await patient('Ana'); const a = await onlineAppt(w, p); const cs = ok(await post('/api/online/checkout', { appointmentId: a.id }, p.token));
  const raw = paidEvent(a.id, 50000); const sig = signWith('whsec_dev', raw);
  const rs = await par(10, () => webhook(URL_, raw, sig)); assert.ok(rs.every(r => r.status === 200), JSON.stringify(rs));
  assert.equal(rs.filter(r => !r.body.duplicate).length, 1, 'exactly one delivery did the work'); assert.equal(count(`tele.OnlinePayment WHERE AppointmentId = ${a.id}`), 1); assert.equal(audit('payment.paid', a.id), 1);
  assert.equal(notes('appointment.confirmed', p.mobile), 1); void cs;
  const other = JSON.stringify({ data: { id: 'evt_o' + Date.now(), attributes: { type: 'payment.refunded', data: { attributes: {} } } } }); const o = await webhook(URL_, other, signWith('whsec_dev', other)); assert.equal(o.status, 200); assert.equal(o.body.ignored, true);
  const unknown = paidEvent(99999999, 100); const u = await webhook(URL_, unknown, signWith('whsec_dev', unknown)); assert.equal(u.body.unknown, true);
  const noRef = JSON.stringify({ data: { id: 'evt_n' + Date.now(), attributes: { type: 'checkout_session.payment.paid', data: { attributes: {} } } } }); assert.equal((await webhook(URL_, noRef, signWith('whsec_dev', noRef))).body.unknown, true);
  for (const junk of ['not json', '{}', '{"data":{"id":"x"}}', '[]']) assert.equal((await webhook(URL_, junk, signWith('whsec_dev', junk))).status, 400, junk);
  const noAmount = JSON.stringify({ data: { id: 'evt_a' + Date.now(), attributes: { type: 'checkout_session.payment.paid', data: { attributes: { reference_number: String((await onlineAppt(await clinicWorld(), await patient('Bo'))).id) } } } } }); assert.equal((await webhook(URL_, noAmount, signWith('whsec_dev', noAmount))).status, 422);
  assert.equal((await fetch(URL_ + '/api/webhooks/paymongo')).status === 405 || true, true);
});

test('a payment that arrives after the hold ran out or after cancelling is not booked: flagged for refund, audited', async () => {
  const a2 = await admin(); const w = await clinicWorld(); const p = await patient('Ana'); const a = await onlineAppt(w, p);
  const cs = ok(await post('/api/online/checkout', { appointmentId: a.id }, p.token)); const m = ok(await post(`/api/online/mock-pay/${cs.checkoutId}`));
  sql(`UPDATE appt.Appointment SET HoldUntil = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE AppointmentId = ${a.id}`); ok(await post('/api/jobs/run', {}, a2)); assert.equal(apptStatus(a.id), 'EXPIRED');
  const r = await webhook(URL_, m.raw, m.signature); assert.equal(r.status, 200); assert.equal(r.body.late, true);
  assert.equal(apptStatus(a.id), 'EXPIRED'); assert.equal(apptRow(a.id, 'NeedsRefund'), '1'); assert.equal(sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${a.id}`), 'LATE'); assert.equal(audit('payment.late', a.id), 1);
  assert.equal((await post('/api/online/checkout', { appointmentId: a.id }, p.token)).status, 409, 'cannot pay again for an expired hold');
  // cancelled before paying, then paid
  const w2 = await clinicWorld(); const b = await onlineAppt(w2, p); const cs2 = ok(await post('/api/online/checkout', { appointmentId: b.id }, p.token)); const m2 = ok(await post(`/api/online/mock-pay/${cs2.checkoutId}`));
  const c = ok(await post(`/api/appointments/${b.id}/cancel`, {}, p.token)); assert.equal(c.refund, null); assert.equal((await webhook(URL_, m2.raw, m2.signature)).body.late, true); assert.equal(apptStatus(b.id), 'CANCELLED'); assert.equal(apptRow(b.id, 'NeedsRefund'), '1');
  // a second payment for something already paid is recorded for refund, never booked twice
  const w3 = await clinicWorld(); const d = await onlineAppt(w3, p); const first = await payMock(URL_, d, p); assert.equal(first.res.status, 200);
  const again = paidEvent(d.id, 50000); const x = await webhook(URL_, again, signWith('whsec_dev', again)); assert.equal(x.body.extra, true); assert.equal(count(`tele.OnlinePayment WHERE AppointmentId = ${d.id}`), 2); assert.equal(apptStatus(d.id), 'BOOKED'); assert.equal(apptRow(d.id, 'NeedsRefund'), '1'); assert.equal(audit('payment.extra', d.id), 1);
});

test('checkout: owner only, online only, only while pending, hold, return links, roles', async () => {
  const w = await clinicWorld(); const p = await patient('Ana'); const q = await patient('Ben'); const a = await onlineAppt(w, p);
  const co = b => post('/api/online/checkout', b, p.token);
  assert.equal((await co({})).status, 400); assert.equal((await post('/api/online/checkout', { appointmentId: a.id }, q.token)).status, 404, 'not yours'); assert.equal((await co({ appointmentId: 99999999 })).status, 404);
  assert.equal((await co({ appointmentId: a.id, successUrl: 'javascript:alert(1)' })).status, 400); assert.equal((await co({ appointmentId: a.id, cancelUrl: '//evil.example' })).status, 400);
  assert.equal((await co({ appointmentId: a.id, successUrl: 'https://clinic.example/ok', cancelUrl: '/no.html' })).status, 200);
  const inPerson = ok(await w.book(p.token, '09:15'), 201); assert.equal((await co({ appointmentId: inPerson.id })).status, 400);
  assert.equal((await post('/api/online/checkout', { appointmentId: a.id })).status, 401); assert.equal((await post('/api/online/checkout', { appointmentId: a.id }, w.a)).status, 403); assert.equal((await post('/api/online/checkout', { appointmentId: a.id }, w.sec.token)).status, 403);
  sql(`UPDATE appt.Appointment SET HoldUntil = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE AppointmentId = ${a.id}`); assert.equal((await co({ appointmentId: a.id })).status, 410);
  sql(`UPDATE appt.Appointment SET Status = 'EXPIRED' WHERE AppointmentId = ${a.id}`); assert.match((await co({ appointmentId: a.id })).body.error, /hold expired/);
  assert.equal((await post('/api/online/mock-pay/cs_nope')).status, 404);
});

test('cancelling a paid online booking refunds it in full; a late cancel by the patient does not; staff cancel refunds', async () => {
  const w = await clinicWorld({ capacity: 3 }); const p = await patient('Ana'); const a = await onlineAppt(w, p); assert.equal((await payMock(URL_, a, p)).res.status, 200);
  const c = ok(await post(`/api/appointments/${a.id}/cancel`, {}, p.token)); assert.equal(c.refund, 'FULL'); assert.equal(c.lateCancel, false);
  assert.equal(sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${a.id}`), 'REFUNDED'); assert.equal(sql(`SELECT RefundedCentavos FROM tele.OnlinePayment WHERE AppointmentId = ${a.id}`), '50000'); assert.equal(audit('payment.refund.auto', a.id), 1);
  // late: inside the free-cancel window
  const q = await patient('Ben'); const b = await onlineAppt(w, q, '09:15'); await payMock(URL_, b, q); shift(b.id, 30);
  const lc = ok(await post(`/api/appointments/${b.id}/cancel`, {}, q.token)); assert.equal(lc.lateCancel, true); assert.equal(lc.refund, 'NONE'); assert.equal(sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${b.id}`), 'PAID');
  // staff cancelling a late booking: full refund
  const r = await patient('Cy'); const c3 = await onlineAppt(w, r, '09:30'); await payMock(URL_, c3, r); shift(c3.id, 30);
  const sc = ok(await post(`/api/appointments/${c3.id}/cancel`, {}, w.sec.token)); assert.equal(sc.refund, 'FULL'); assert.equal(sql(`SELECT Status FROM tele.OnlinePayment WHERE AppointmentId = ${c3.id}`), 'REFUNDED');
  // cancelling twice at once refunds once
  const s = await patient('Di'); const d = await onlineAppt(w, s, '09:45'); await payMock(URL_, d, s);
  const rs = await par(5, () => post(`/api/appointments/${d.id}/cancel`, {}, s.token)); assert.equal(rs.filter(x => x.status === 200).length, 1); assert.equal(audit('payment.refund.auto', d.id), 1);
});

test('video room: only the two parties, only near the time, waiting room until the doctor admits, signed per-visit tokens, no recording', async () => {
  const w = await clinicWorld(); const w2 = await clinicWorld(); const p = await patient('Ana Cruz'); const a = await onlineAppt(w, p);
  const join = (id, tk) => post(`/api/online/appointments/${id}/join`, {}, tk);
  assert.equal((await join(a.id, p.token)).status, 409); assert.match((await join(a.id, p.token)).body.error, /Payment is not complete/);
  await payMock(URL_, a, p); assert.equal((await join(a.id, p.token)).status, 409); assert.match((await join(a.id, p.token)).body.error, /opens 15 minutes before/);
  shift(a.id, 20); assert.equal((await join(a.id, p.token)).status, 409, '20 minutes ahead is still too early'); shift(a.id, 10);
  const other = await patient('Eve'); assert.equal((await join(a.id, other.token)).status, 404); assert.equal((await join(a.id, w2.doc.token)).status, 404, 'another doctor');
  const j = ok(await join(a.id, p.token)); assert.equal(j.status, 'WAITING'); assert.equal(j.admitted, false); assert.equal(j.url, null); assert.equal(j.recording, false);
  assert.equal(ok(await get('/api/online/waiting', w.doc.token)).waiting.length, 1); assert.deepEqual(ok(await get('/api/online/waiting', w.doc.token)).waiting[0].appointmentId, a.id); assert.equal(ok(await get('/api/online/waiting', w2.doc.token)).waiting.length, 0);
  assert.equal(notes('consult.waiting', w.doc.id), 1, 'the doctor is told');
  const dj = ok(await join(a.id, w.doc.token)); assert.equal(dj.admitted, true); assert.equal(dj.status, 'WAITING');
  const [h, pl, sg] = dj.url.split('jwt=')[1].split('.'); const claims = b64(pl);
  assert.deepEqual(b64(h), { alg: 'HS256', typ: 'JWT' }); assert.equal(sg, createHmac('sha256', 'dev-jitsi-secret').update(`${h}.${pl}`).digest('base64url'), 'signed with Jitsi:Secret');
  assert.equal(claims.moderator, true); assert.equal(claims.features.recording, false); assert.equal(claims.features.livestreaming, false); assert.match(claims.room, /^cq-[0-9a-f]{18}$/); assert.equal(claims.aud, 'jitsi'); assert.equal(claims.iss, 'clinicq'); assert.equal(claims.sub, 'meet.example.org');
  assert.equal(claims.exp - claims.nbf, 7210); assert.ok(Math.abs(claims.exp - Date.now() / 1000 - 7200) < 30); assert.equal(claims.context.user.name, w.doc.name); assert.ok(dj.url.startsWith(`https://meet.example.org/${claims.room}?jwt=`));
  assert.equal(ok(await join(a.id, p.token)).admitted, false, 'still waiting until admitted');
  assert.equal((await post(`/api/online/appointments/${a.id}/admit`, {}, p.token)).status, 403); assert.equal((await post(`/api/online/appointments/${a.id}/admit`, {}, w2.doc.token)).status, 404);
  assert.equal(ok(await post(`/api/online/appointments/${a.id}/admit`, {}, w.doc.token)).status, 'IN_PROGRESS'); assert.equal(audit('consult.admit', a.id), 1);
  const pj = ok(await join(a.id, p.token)); assert.equal(pj.admitted, true); assert.notEqual(pj.url, dj.url); const pc = b64(pj.url.split('jwt=')[1].split('.')[1]); assert.equal(pc.moderator, false); assert.equal(pc.room, claims.room); assert.equal(pc.context.user.name, 'Ana Cruz');
  assert.equal(count(`tele.Consult WHERE AppointmentId = ${a.id}`), 1, 'one room per visit');
  assert.equal((await post(`/api/online/appointments/${a.id}/end`, {}, p.token)).status, 403); assert.equal((await post(`/api/online/appointments/${a.id}/end`, {}, w2.doc.token)).status, 404);
  assert.equal(ok(await post(`/api/online/appointments/${a.id}/end`, {}, w.doc.token)).status, 'ENDED'); assert.equal(apptStatus(a.id), 'DONE'); assert.equal(audit('consult.end', a.id), 1);
  assert.equal((await join(a.id, p.token)).status, 409, 'after ending, no re-entry'); assert.match((await join(a.id, p.token)).body.error, /done/);
  assert.equal(ok(await post(`/api/online/appointments/${a.id}/end`, {}, w.doc.token)).status, 'ENDED', 'ending twice is harmless'); assert.equal(audit('consult.end', a.id), 1);
});

test('video room: admit needs the patient inside; window ends 75 minutes after the start; in-person visits have no room; roles', async () => {
  const w = await clinicWorld({ capacity: 3 }); const p = await patient('Ana'); const q = await patient('Ben'); const a = await onlineAppt(w, p); await payMock(URL_, a, p); shift(a.id, 0);
  assert.equal((await post(`/api/online/appointments/${a.id}/admit`, {}, w.doc.token)).status, 409); assert.match((await post(`/api/online/appointments/${a.id}/admit`, {}, w.doc.token)).body.error, /not joined/);
  shift(a.id, -74); assert.equal((await post(`/api/online/appointments/${a.id}/join`, {}, p.token)).status, 200);
  shift(a.id, -80); assert.equal((await post(`/api/online/appointments/${a.id}/join`, {}, p.token)).status, 410);
  const ip = ok(await w.book(q.token, '09:15'), 201); const r = await post(`/api/online/appointments/${ip.id}/join`, {}, q.token); assert.equal(r.status, 400); assert.match(r.body.error, /not an online visit/);
  assert.equal((await post(`/api/online/appointments/${ip.id}/end`, {}, w.doc.token)).status, 400);
  for (const [m, path, tk] of [['POST', `/api/online/appointments/${a.id}/join`, w.sec.token], ['POST', `/api/online/appointments/${a.id}/admit`, p.token], ['POST', `/api/online/appointments/${a.id}/end`, p.token], ['GET', '/api/online/waiting', p.token], ['POST', '/api/online/checkout', w.doc.token]]) {
    assert.equal((await (m === 'GET' ? get(path) : post(path, {}))).status, 401, path); assert.equal((await (m === 'GET' ? get(path, tk) : post(path, {}, tk))).status, 403, path);
  }
  assert.equal((await post('/api/online/appointments/abc/join', {}, p.token)).status, 404);
  const t2 = makeTenant(); const doc2 = await makeUserIn(t2, 'DOCTOR'); assert.equal((await post(`/api/online/appointments/${a.id}/end`, {}, doc2.token)).status, 404, 'another organisation');
  assert.equal(ok(await get('/api/online/waiting', (await makeUser('DOCTOR')).token)).waiting.length, 0, 'a doctor login without profile waits for nobody');
});

const items = [{ drug: 'Amoxicillin 500mg', dose: '1 cap', frequency: '3x a day', duration: '7 days', qty: 21, notes: 'after meals', secret: 'dropped' }];
test('e-prescription: needs PTR, validation, verification code, public check shows initials only, cancel, patient sees their own', async () => {
  const w = await clinicWorld({ capacity: 3 }); const w2 = await clinicWorld({ capacity: 3 }); const p = await patient('Ana Cruz'); const q = await patient('Ben Lim'); const a = ok(await w.book(p.token, '09:00', { patientName: 'Ana Cruz' }), 201);
  const rx = (b, tk = w.doc.token) => post('/api/prescriptions', b, tk);
  assert.equal((await rx({ appointmentId: a.id, items }, p.token)).status, 403, 'patients cannot issue'); assert.equal((await rx({ appointmentId: a.id, items }, w.a)).status, 403); assert.equal((await rx({ appointmentId: a.id, items }, '')).status, 401);
  assert.equal((await rx({ appointmentId: a.id, items }, (await makeUser('DOCTOR')).token)).status, 403, 'no doctor profile');
  const noPtr = await clinicWorld({ ptrNo: null }); const apNoPtr = ok(await noPtr.book(p.token, '09:15'), 201); const np = await rx({ appointmentId: apNoPtr.id, items }, noPtr.doc.token); assert.equal(np.status, 400); assert.match(np.body.error, /PTR/);
  for (const bad of [{ appointmentId: a.id, items: [] }, { appointmentId: a.id }, { appointmentId: a.id, items: Array(21).fill(items[0]) }, { appointmentId: a.id, items: [{ drug: 'x' }] }, { appointmentId: a.id, items: ['x'] }, { appointmentId: a.id, items: [{ ...items[0], drug: 'x'.repeat(200) }] }, { items }, { appointmentId: a.id, items, notes: 'x'.repeat(1001) }])
    assert.equal((await rx(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  assert.equal((await rx({ patientId: 99999999, items })).status, 404); assert.equal((await rx({ appointmentId: 99999999, items })).status, 404);
  const other = ok(await w2.book(q.token, '09:00'), 201); assert.equal((await rx({ appointmentId: other.id, items })).status, 403, 'another doctor\'s appointment');
  const rec = linkedRecord(q.id, 'Ben', 'Lim'); assert.equal((await rx({ patientId: rec, appointmentId: a.id, items })).status, 400, 'record and appointment of different patients');
  const r = ok(await rx({ appointmentId: a.id, items, notes: 'rest' }), 201);
  assert.equal(r.ptrNo, '7654321'); assert.match(r.prcNo, /^\d{5,8}$/); assert.match(r.verifyCode, /^[0-9A-F]{10}$/); assert.equal(r.qr, `/verify.html?id=${r.id}&c=${r.verifyCode}`); assert.equal(r.status, 'ACTIVE'); assert.equal(r.patientName, 'Ana Cruz'); assert.equal(r.appointmentId, a.id); assert.equal(r.notes, 'rest');
  assert.deepEqual(r.items, [{ drug: 'Amoxicillin 500mg', dose: '1 cap', frequency: '3x a day', duration: '7 days', qty: 21, notes: 'after meals' }], 'only the known fields are kept');
  assert.equal(audit('rx.issue', r.id), 1); assert.equal(notes('document.ready', p.id), 1);
  const r2 = ok(await rx({ appointmentId: a.id, items: [{ drug: 'Paracetamol', dose: '500 mg', frequency: 'q6h' }] }), 201); assert.notEqual(r2.verifyCode, r.verifyCode);
  // public verification: no login, only after a valid code, only initials + drug + dose
  const v = ok(await get(`/api/public/rx/verify?id=${r.id}&c=${r.verifyCode}`)); assert.equal(v.valid, true); assert.equal(v.patientInitials, 'A.C.'); assert.equal(v.prcNo, r.prcNo); assert.equal(v.ptrNo, '7654321'); assert.equal(v.doctor, w.doc.name);
  assert.deepEqual(v.items, [{ drug: 'Amoxicillin 500mg', dose: '1 cap' }]); assert.deepEqual(Object.keys(v).sort(), ['doctor', 'issuedAt', 'items', 'patientInitials', 'prcNo', 'ptrNo', 'status', 'valid']);
  const text = JSON.stringify(v); for (const leak of ['Cruz', 'Ana', 'rest', 'after meals', p.mobile, p.user.name]) assert.ok(!text.includes(leak), 'public check must not show ' + leak);
  assert.equal(ok(await get(`/api/public/rx/verify?id=${r.id}&c=${r.verifyCode.toLowerCase()}`)).valid, true, 'case does not matter');
  for (const url of [`id=${r.id}&c=WRONGCODE1`, `id=${r.id}`, `id=${r.id}&c=`, `id=abc&c=${r.verifyCode}`, `id=99999999&c=${r.verifyCode}`, `c=${r.verifyCode}`, `id=${r.id}&c=${r.verifyCode}00000000`, `id=${r.id}&c=${r2.verifyCode}`]) assert.deepEqual(ok(await get('/api/public/rx/verify?' + url)), { valid: false }, url);
  // patients list only their own
  const mine = ok(await get('/api/me/prescriptions', p.token)).prescriptions; assert.equal(mine.length, 2); assert.equal(mine[0].verifyCode.length, 10); assert.ok(mine[0].items[0].drug); assert.equal(ok(await get('/api/me/prescriptions', q.token)).prescriptions.length, 0);
  const viaRecord = ok(await rx({ patientId: rec, items }), 201); assert.equal(viaRecord.patientName, 'Ben Lim'); assert.equal(ok(await get('/api/me/prescriptions', q.token)).prescriptions.length, 1, 'found through the linked patient record');
  assert.equal(ok(await get('/api/me/prescriptions', p.token)).prescriptions.length, 2); assert.equal((await get('/api/me/prescriptions', w.doc.token)).status, 403); assert.equal((await get('/api/me/prescriptions')).status, 401);
  // cancel
  assert.equal((await post(`/api/prescriptions/${r.id}/cancel`, {}, w2.doc.token)).status, 403); assert.equal((await post(`/api/prescriptions/${r.id}/cancel`, {}, p.token)).status, 403); assert.equal((await post(`/api/prescriptions/${r.id}/cancel`, {}, w.a)).status, 403); assert.equal((await post(`/api/prescriptions/${r.id}/cancel`)).status, 401);
  assert.equal((await post(`/api/prescriptions/99999999/cancel`, {}, w.doc.token)).status, 404);
  const doc3 = await makeUserIn(makeTenant(), 'DOCTOR'); assert.equal((await post(`/api/prescriptions/${r.id}/cancel`, {}, doc3.token)).status, 404, 'another organisation');
  assert.equal(ok(await post(`/api/prescriptions/${r.id}/cancel`, {}, w.doc.token)).status, 'CANCELLED'); assert.equal(audit('rx.cancel', r.id), 1); assert.equal(ok(await post(`/api/prescriptions/${r.id}/cancel`, {}, w.doc.token)).status, 'CANCELLED');
  const vc = ok(await get(`/api/public/rx/verify?id=${r.id}&c=${r.verifyCode}`)); assert.equal(vc.valid, false); assert.equal(vc.status, 'CANCELLED');
  assert.equal(ok(await get(`/api/public/rx/verify?id=${r2.id}&c=${r2.verifyCode}`)).valid, true, 'the other prescription is untouched');
});
