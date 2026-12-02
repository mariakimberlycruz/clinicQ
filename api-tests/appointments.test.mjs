import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, ok, admin, makeUser, makeTenant, makeUserIn, uniq } from './lib.mjs';
import { sql, clinicWorld, patient, shift, apptStatus, apptRow, count, audit, notes, linkedRecord, record, withSettings, DEFAULTS, futureDay, mainTenant } from './appointments-kit.mjs';

test('slots come from the schedule (branch-local time to UTC) and shrink as they fill', async () => {
  const w = await clinicWorld(); const s = await w.slots();
  assert.deepEqual(s.map(x => x.time), ['09:00', '09:15', '09:30', '09:45']);
  assert.equal(s[0].start, `${w.date}T01:00:00.000Z`, '09:00 in Singapore (UTC+8) is 01:00 UTC');
  assert.ok(s.every(x => x.capacity === 1 && x.taken === 0 && x.available === true && x.mode === 'BOTH' && x.scheduleId && 'fee' in x));
  assert.equal((await w.slots(w.a, futureDay(6).date)).length, 0, 'next day has another weekday: no schedule');
  const p = await patient('Ana Cruz'); const q = await patient('Ben Lim');
  ok(await w.book(p.token), 201);
  assert.equal((await w.book(q.token)).status, 409, 'full'); assert.equal((await w.book(q.token, '09:07')).status, 400, 'not a real slot');
  const after = await w.slots(p.token); assert.equal(after[0].available, false); assert.equal(after[0].taken, 1); assert.equal(after[1].available, true);
});

test('slots: validation, roles, unknown doctor, tenant isolation', async () => {
  const w = await clinicWorld(); const q = `clinicId=${w.clinic.id}&date=${w.date}`;
  assert.equal((await get(`/api/providers/${w.p.id}/slots?${q}`)).status, 401);
  assert.equal((await get(`/api/providers/${w.p.id}/slots?date=${w.date}`, w.a)).status, 400);
  assert.equal((await get(`/api/providers/${w.p.id}/slots?clinicId=${w.clinic.id}`, w.a)).status, 400);
  assert.equal((await get(`/api/providers/${w.p.id}/slots?clinicId=${w.clinic.id}&date=01-12-2026`, w.a)).status, 400);
  assert.equal((await get(`/api/providers/99999999/slots?${q}`, w.a)).status, 404);
  assert.equal((await get(`/api/providers/${w.p.id}/slots?clinicId=99999999&date=${w.date}`, w.a)).body.slots.length, 0);
  const other = await makeUserIn(makeTenant(), 'CLINIC_ADMIN'); assert.equal((await get(`/api/providers/${w.p.id}/slots?${q}`, other.token)).status, 404, 'another organisation cannot see this doctor');
  assert.equal((await get(`/api/providers/${w.p.id}/slots?${q}`, (await patient()).token)).status, 200, 'patients read slots');
});

test('a cancelled session blocks the day (not available, cannot be booked)', async () => {
  const w = await clinicWorld(); const p = await patient();
  const s = ok(await post('/api/sessions', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date, roomId: w.room.id, serviceId: w.svc.id }, w.doc.token), 201);
  sql(`UPDATE clinic.ProviderSession SET Status = 'CANCELLED' WHERE SessionId = ${s.id}`);
  assert.ok((await w.slots()).every(x => x.available === false)); assert.equal((await w.book(p.token)).status, 409);
});

test('booking: validation, modes, lead time, days ahead, same patient twice, staff and patient rules', async () => {
  const w = await clinicWorld({ mode: 'IN_PERSON' }); const p = await patient('Ana Cruz');
  assert.equal((await post('/api/appointments', { providerId: w.p.id }, p.token)).body.error, 'clinicId is required');
  assert.equal((await post('/api/appointments', {}, p.token)).status, 400); assert.equal((await post('/api/appointments', { providerId: 99999999, clinicId: w.clinic.id, date: w.date, time: '09:00' }, p.token)).status, 404);
  assert.equal((await w.book(p.token, '09:00', {}, '2026-13-45')).status, 400); assert.equal((await w.book(p.token, '9:00')).status, 400);
  assert.equal((await w.book(p.token, '09:00', { mode: 'TELEPATHY' })).status, 400);
  const on = await w.book(p.token, '09:00', { mode: 'ONLINE' }); assert.equal(on.status, 400); assert.match(on.body.error, /in person only/);
  assert.equal((await w.book(p.token, '09:00', { patientName: 'x'.repeat(200) })).status, 400); assert.equal((await w.book(p.token, '09:00', { note: 'x'.repeat(600) })).status, 400);
  const a = ok(await w.book(p.token, '09:00', { note: 'first visit' }), 201);
  assert.equal(a.status, 'BOOKED'); assert.equal(a.mode, 'IN_PERSON'); assert.equal(a.date, w.date); assert.equal(a.time, '09:00'); assert.equal(a.patientName, 'Ana Cruz'); assert.equal(a.note, 'first visit'); assert.equal(a.fee, 300); assert.equal(a.holdUntil, null); assert.deepEqual(a.reminders, []);
  assert.equal(a.userId, String(p.id)); assert.equal(a.providerId, String(w.p.id));
  assert.equal(count(`sys2.Notification WHERE Template = 'appointment.confirmed' AND ToAddress = '${p.mobile}'`), 1, 'confirmation SMS queued');
  // the same patient cannot hold two appointments at the same time (a second doctor with the same hour)
  const w2 = await clinicWorld({ day: 5 }); const dup = await w2.book(p.token, '09:00', {}, w.date);
  if (w2.weekday === w.weekday) { assert.equal(dup.status, 409); assert.match(dup.body.error, /already has an appointment at that time/); }
  assert.equal((await w.book(p.token, '09:00')).status, 409);
  await withSettings({ minLeadMinutes: 100000 }, async () => { const r = await w.book((await patient()).token, '09:15'); assert.equal(r.status, 400); assert.match(r.body.error, /Book at least 100000 minutes ahead/); });
  await withSettings({ maxDaysAhead: 1 }, async () => { const r = await w.book((await patient()).token, '09:15'); assert.equal(r.status, 400); assert.match(r.body.error, /up to 1 days ahead/); });
  // staff
  const other = await makeUser('SECRETARY'); const r403 = await w.book(other.token, '09:15', { patientName: 'Desk' }); assert.equal(r403.status, 403); assert.match(r403.body.error, /not assigned/);
  assert.equal((await w.book(w.sec.token, '09:15', {})).body.error, 'Patient name is required');
  const desk = ok(await w.book(w.sec.token, '09:15', { patientName: 'Desk Person', mobile: '+63 917 555 0101' }), 201); assert.equal(desk.mobile, '09175550101'); assert.equal(desk.userId, null); assert.equal(desk.patientId, null);
  assert.equal((await w.book(w.sec.token, '09:30', { patientName: 'x', mobile: '123' })).status, 400);
  const rec = record('Rita', 'Reyes'); const fromRecord = ok(await w.book(w.a, '09:30', { patientId: rec }), 201); assert.equal(fromRecord.patientName, 'Rita Reyes'); assert.equal(fromRecord.patientId, String(rec));
  assert.equal((await w.book(w.a, '09:45', { patientId: 99999999 })).status, 404);
  assert.equal((await w.book(w.a, '09:30', { patientId: rec })).status, 409);
  // roles
  assert.equal((await w.book(undefined, '09:45', { patientName: 'x' })).status, 401); assert.equal((await w.book(w.doc.token, '09:45', { patientName: 'x' })).status, 403); assert.equal((await w.book((await makeUser('NURSE')).token, '09:45', { patientName: 'x' })).status, 403);
});

test('a patient can attach only their own patient record when booking (IDOR)', async () => {
  const w = await clinicWorld({ capacity: 3 }); const a = await patient('Ana'), b = await patient('Bea');
  const ra = linkedRecord(a.id, 'Ana', 'Cruz'); const rb = linkedRecord(b.id, 'Bea', 'Lim');
  const r = await w.book(a.token, '09:00', { patientId: rb }); assert.equal(r.status, 403); assert.match(r.body.error, /not yours/);
  assert.equal((await w.book(a.token, '09:00', { patientId: 99999999 })).status, 403, 'same answer for a record that does not exist');
  const mine = ok(await w.book(a.token, '09:00', { patientId: ra }), 201); assert.equal(mine.patientId, String(ra));
  assert.equal(ok(await get('/api/me/appointments', b.token)).appointments.length, 0, 'b sees none of a');
  assert.equal(ok(await get('/api/me/appointments', a.token)).appointments.length, 1);
});

test('online booking: pending payment with a hold; no fee means booked at once', async () => {
  const w = await clinicWorld(); const p = await patient('Ana'); const a = ok(await w.book(p.token, '09:00', { mode: 'ONLINE' }), 201);
  assert.equal(a.status, 'PENDING_PAYMENT'); assert.equal(a.fee, 500); const hold = Date.parse(a.holdUntil) - Date.now(); assert.ok(hold > 13 * 60e3 && hold < 16 * 60e3, 'hold is 15 minutes');
  const w0 = await clinicWorld({ onlineFee: 0 }); const free = ok(await w0.book(p.token, '09:30', { mode: 'ONLINE' }), 201); assert.equal(free.status, 'BOOKED'); assert.equal(free.holdUntil, null);
  assert.equal((await post('/api/appointments', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date, time: '09:45' }, p.token)).body.mode, 'IN_PERSON', 'BOTH slots default to in person');
});

test('listing: patients see their own, staff by date and doctor, a doctor only their own patients, a secretary only assigned doctors', async () => {
  const w = await clinicWorld({ capacity: 2 }); const w2 = await clinicWorld({ capacity: 2 });
  const p = await patient('Ana'); const q = await patient('Ben'); ok(await w.book(p.token), 201); ok(await w.book(q.token, '09:15'), 201); ok(await w2.book(p.token, '09:15', {}, w2.date), 201);
  const mine = ok(await get('/api/me/appointments', p.token)).appointments; assert.equal(mine.length, 2); assert.ok(mine[0].start <= mine[1].start);
  const day = ok(await get(`/api/appointments?date=${w.date}&providerId=${w.p.id}`, w.a)).appointments; assert.equal(day.length, 2);
  assert.equal(ok(await get(`/api/appointments?providerId=${w.p.id}`, w.doc.token)).appointments.length, 2);
  assert.equal(ok(await get(`/api/appointments?date=${w.date}&providerId=${w2.p.id}`, w.doc.token)).appointments.length, 0, 'a doctor does not see another doctor\'s patients');
  const noProfile = await makeUser('DOCTOR'); assert.equal(ok(await get('/api/appointments', noProfile.token)).appointments.length, 0, 'a doctor login without a doctor profile sees nothing');
  assert.equal(ok(await get(`/api/appointments?providerId=${w.p.id}`, w.sec.token)).appointments.length, 2);
  assert.equal(ok(await get(`/api/appointments?providerId=${w2.p.id}`, w.sec.token)).appointments.length, 0, 'not assigned to w2');
  assert.equal((await get('/api/appointments', p.token)).status, 403); assert.equal((await get('/api/appointments')).status, 401); assert.equal((await get('/api/me/appointments', w.a)).status, 403); assert.equal((await get('/api/appointments?date=bad', w.a)).status, 400);
  const other = await makeUserIn(makeTenant(), 'CLINIC_ADMIN'); assert.equal(ok(await get(`/api/appointments?providerId=${w.p.id}`, other.token)).appointments.length, 0, 'another organisation sees nothing');
});

test('cancel: late flag, double cancel, owner and secretary rules; the waitlist gets the slot; reschedule rules', async () => {
  const w = await clinicWorld(); const p = await patient('Ana'); const q = await patient('Ben');
  const ap = ok(await w.book(p.token, '09:00'), 201); for (const t of ['09:15', '09:30', '09:45']) ok(await w.book(w.a, t, { patientName: 'F' + t }), 201);
  assert.equal((await post('/api/waitlist', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date }, q.token)).status, 201);
  assert.equal((await post('/api/waitlist', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date }, q.token)).status, 409);
  assert.equal((await post(`/api/appointments/${ap.id}/cancel`, {}, q.token)).status, 404, 'not yours');
  const c = ok(await post(`/api/appointments/${ap.id}/cancel`, {}, p.token)); assert.equal(c.status, 'CANCELLED'); assert.equal(c.lateCancel, false); assert.ok(c.cancelledAt);
  assert.equal(notes('waitlist.offer', q.id), 1, 'the waiting person was told');
  assert.equal((await post(`/api/appointments/${ap.id}/cancel`, {}, p.token)).status, 409);
  const wid = sql(`SELECT TOP 1 WaitId FROM appt.Waitlist WHERE UserId = ${q.id} AND DoctorId = ${w.p.id}`); assert.equal(sql(`SELECT Status FROM appt.Waitlist WHERE WaitId = ${wid}`), 'OFFERED');
  const acc = ok(await post(`/api/waitlist/${wid}/accept`, {}, q.token), 201); assert.equal(acc.time, '09:00'); assert.equal(acc.status, 'BOOKED'); assert.equal(sql(`SELECT Status FROM appt.Waitlist WHERE WaitId = ${wid}`), 'BOOKED');
  assert.equal((await post(`/api/appointments/${acc.id}/reschedule`, { date: w.date, time: '09:15' }, q.token)).status, 409, 'taken');
  assert.equal((await post(`/api/waitlist/${wid}/accept`, {}, q.token)).status, 404, 'cannot accept twice');
  // late cancel (inside the free-cancel window) is flagged
  const w2 = await clinicWorld(); const x = ok(await w2.book(p.token, '09:00'), 201); shift(x.id, 60);
  const lc = ok(await post(`/api/appointments/${x.id}/cancel`, {}, p.token)); assert.equal(lc.lateCancel, true); assert.equal(lc.refund, null);
  // a secretary needs the reschedule permission
  const y = ok(await w2.book(w2.sec.token, '09:15', { patientName: 'Desk' }), 201); sql(`UPDATE clinic.SecretaryAssignment SET CanReschedule = 0 WHERE UserId = ${w2.sec.id} AND DoctorId = ${w2.p.id}`);
  assert.equal((await post(`/api/appointments/${y.id}/cancel`, {}, w2.sec.token)).status, 403); sql(`UPDATE clinic.SecretaryAssignment SET CanReschedule = 1 WHERE UserId = ${w2.sec.id} AND DoctorId = ${w2.p.id}`);
  assert.equal(ok(await post(`/api/appointments/${y.id}/cancel`, {}, w2.sec.token)).status, 'CANCELLED');
  assert.equal((await post('/api/appointments/abc/cancel', {}, p.token)).status, 404); assert.equal((await post(`/api/appointments/${y.id}/cancel`)).status, 401); assert.equal((await post(`/api/appointments/${y.id}/cancel`, {}, w2.doc.token)).status, 403);
});

test('waitlist: validation, roles, only when full, offer expires, an expired offer cannot be accepted', async () => {
  const w = await clinicWorld({ start: '09:00', end: '09:15' }); const p = await patient('Ana'); const q = await patient('Ben');
  const body = { providerId: w.p.id, clinicId: w.clinic.id, date: w.date };
  assert.equal((await post('/api/waitlist', body)).status, 401); assert.equal((await post('/api/waitlist', body, w.doc.token)).status, 403); assert.equal((await post('/api/waitlist', { providerId: w.p.id }, q.token)).status, 400);
  assert.equal((await post('/api/waitlist', { ...body, date: 'x' }, q.token)).status, 400); assert.equal((await post('/api/waitlist', { ...body, providerId: 99999999 }, q.token)).status, 404);
  const free = await post('/api/waitlist', body, q.token); assert.equal(free.status, 409); assert.match(free.body.error, /free slots/);
  const ap = ok(await w.book(p.token), 201);
  const j = ok(await post('/api/waitlist', body, q.token), 201); assert.equal(j.status, 'WAITING'); assert.equal(j.userId, String(q.id)); assert.equal(j.date, w.date);
  const other = await makeUser('SECRETARY'); assert.equal((await post('/api/waitlist', { ...body, patientName: 'Desk' }, other.token)).status, 403, 'an unassigned secretary cannot add to this doctor\'s waitlist');
  ok(await post('/api/waitlist', { ...body, patientName: 'Desk Walkin', mobile: '09175550123' }, w.sec.token), 201);
  ok(await post(`/api/appointments/${ap.id}/cancel`, {}, p.token));
  assert.equal(sql(`SELECT Status FROM appt.Waitlist WHERE WaitId = ${j.id}`), 'OFFERED', 'first come first served: the patient who joined first got it');
  assert.equal((await post(`/api/waitlist/${j.id}/accept`, {}, p.token)).status, 404, 'someone else cannot take the offer');
  sql(`UPDATE appt.Waitlist SET OfferExpiresAt = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE WaitId = ${j.id}`);
  assert.equal((await post(`/api/waitlist/${j.id}/accept`, {}, q.token)).status, 410); assert.equal(sql(`SELECT Status FROM appt.Waitlist WHERE WaitId = ${j.id}`), 'EXPIRED');
  assert.equal((await post(`/api/waitlist/${j.id}/accept`, {}, q.token)).status, 404);
});

test('reschedule: only confirmed, only free slots, reminders reset, owner rules', async () => {
  const w = await clinicWorld(); const p = await patient('Ana'); const q = await patient('Ben');
  const a = ok(await w.book(p.token, '09:00'), 201); ok(await w.book(q.token, '09:15'), 201);
  const mv = (id, b, t) => post(`/api/appointments/${id}/reschedule`, b, t);
  assert.equal((await mv(a.id, { date: w.date, time: '09:15' }, p.token)).status, 409, 'taken'); assert.equal((await mv(a.id, { date: w.date, time: '09:07' }, p.token)).status, 409, 'not a slot'); assert.equal((await mv(a.id, { date: w.date }, p.token)).body.error, 'time is required');
  assert.equal((await mv(a.id, { date: w.date, time: '09:30' }, q.token)).status, 404, 'not yours');
  sql(`UPDATE appt.Appointment SET Reminders = '24h' WHERE AppointmentId = ${a.id}`);
  const m = ok(await mv(a.id, { date: w.date, time: '09:30' }, p.token)); assert.equal(m.time, '09:30'); assert.equal(m.start, `${w.date}T01:30:00.000Z`); assert.deepEqual(m.reminders, []);
  assert.equal(notes('appointment.moved', p.mobile), 1);
  assert.equal((await w.slots(p.token))[0].available, true, 'the old slot is free again');
  ok(await post(`/api/appointments/${a.id}/cancel`, {}, p.token)); assert.equal((await mv(a.id, { date: w.date, time: '09:45' }, p.token)).status, 409, 'cancelled appointments cannot be moved');
  // a patient cannot move onto their own other appointment at the same time (unique per person and time)
  const b1 = ok(await w.book(p.token, '09:00'), 201); const b2 = ok(await w.book(p.token, '09:45', {}), 201); void b2;
  assert.equal((await mv(b1.id, { date: w.date, time: '09:45' }, p.token)).status, 409);
});

test('check-in window, ticket carries the appointment slot, late arrival rules, walk-in conversion', async () => {
  const w = await clinicWorld({ capacity: 3 }); const p = await patient('Ana'); const ap = ok(await w.book(p.token, '09:00'), 201);
  const ci = (id, body, tk) => post(`/api/appointments/${id}/checkin`, body, tk);
  assert.equal((await ci(ap.id, {}, p.token)).status, 409, 'days before: too early'); assert.match((await ci(ap.id, {}, p.token)).body.error, /opens 60 minutes before/);
  shift(ap.id, 30); assert.equal((await ci(ap.id, {}, p.token)).status, 409, 'doctor not open yet'); assert.match((await ci(ap.id, {}, p.token)).body.error, /not opened the clinic/);
  await w.sessionFor(ap.id);
  assert.equal((await ci(ap.id, { geofenceOk: false }, p.token)).status, 403);
  const other = await patient('Eve'); assert.equal((await ci(ap.id, {}, other.token)).status, 404, 'not yours');
  assert.equal((await ci(ap.id, {}, (await makeUser('SECRETARY')).token)).status, 403, 'unassigned secretary');
  const r = ok(await ci(ap.id, {}, p.token)); assert.equal(r.status, 'CHECKED_IN'); assert.equal(r.ticket.ticketNo, `${w.prefix}-001`); assert.equal(r.ticket.channel, 'APP'); assert.ok(r.checkedInAt);
  const t = sql(`SELECT AppointmentId, PatientName, CASE WHEN AppointmentSlot IS NULL THEN 'null' ELSE 'set' END, ProviderSessionId FROM q.Ticket WHERE TicketId = ${r.ticket.id}`); assert.match(t, new RegExp(`^${ap.id}\\s+${p.user.name}\\s+set\\s+\\d+`));
  assert.equal(ok(await ci(ap.id, {}, p.token)).ticket.ticketNo, `${w.prefix}-001`, 'idempotent');
  assert.equal(count(`q.Ticket WHERE AppointmentId = ${ap.id}`), 1);
  assert.equal(ok(await get('/api/me/appointments', p.token)).appointments[0].ticketId, r.ticket.id);
  // online visits do not check in
  const w2 = await clinicWorld(); const on = ok(await w2.book(p.token, '09:00', { mode: 'ONLINE', patientName: 'Ana' }), 201); sql(`UPDATE appt.Appointment SET Status = 'BOOKED' WHERE AppointmentId = ${on.id}`);
  assert.equal((await ci(on.id, {}, p.token)).status, 400); assert.equal((await ci(ap.id + 99999, {}, p.token)).status, 404);
  // late arrival (20 minutes after the slot): a patient is refused, staff must choose
  const late = ok(await w.book(w.sec.token, '09:15', { patientName: 'Late Lola' }), 201); shift(late.id, -20); await w.sessionFor(late.id);
  const lp = await patient('Pat Late'); const late2 = ok(await w.book(lp.token, '09:30'), 201); shift(late2.id, -20); await w.sessionFor(late2.id);
  assert.equal((await ci(late2.id, {}, lp.token)).status, 409); assert.match((await ci(late2.id, {}, lp.token)).body.error, /slot has passed/);
  assert.equal((await ci(late.id, {}, w.sec.token)).status, 409);
  const wi = ok(await ci(late.id, { asWalkIn: true }, w.sec.token)); assert.equal(wi.walkInConversion, true); assert.equal(wi.ticket.channel, 'DESK');
  assert.equal(sql(`SELECT CASE WHEN AppointmentSlot IS NULL THEN 'null' ELSE 'set' END FROM q.Ticket WHERE TicketId = ${wi.ticket.id}`), 'null', 'a walk-in conversion drops the appointment slot');
  const ov = ok(await ci(late2.id, { override: true }, w.sec.token)); assert.equal(ov.walkInConversion, false); assert.equal(sql(`SELECT CASE WHEN AppointmentSlot IS NULL THEN 'null' ELSE 'set' END FROM q.Ticket WHERE TicketId = ${ov.ticket.id}`), 'set');
  assert.equal((await ci(ap.id, {})).status, 401); assert.equal((await ci(ap.id, {}, w.doc.token)).status, 403);
  // a secretary needs the check-in permission
  const nb = ok(await w.book(w.a, '09:45', { patientName: 'Nope' }), 201); shift(nb.id, 5); await w.sessionFor(nb.id); sql(`UPDATE clinic.SecretaryAssignment SET CanCheckIn = 0 WHERE UserId = ${w.sec.id}`);
  assert.equal((await ci(nb.id, {}, w.sec.token)).status, 403); sql(`UPDATE clinic.SecretaryAssignment SET CanCheckIn = 1 WHERE UserId = ${w.sec.id}`);
  assert.equal(ok(await ci(nb.id, {}, (await makeUser('NURSE')).token)).status, 'CHECKED_IN', 'a nurse may check patients in');
  assert.equal((await post(`/api/appointments/${nb.id}/cancel`, {}, w.a)).status, 409, 'checked-in appointments cannot be cancelled');
});

test('settings: defaults, round trip with Node field names, validation, roles, per tenant, audited', async () => {
  const a = await admin(); const before = ok(await get('/api/settings/booking', a));
  const fresh = await makeUserIn(makeTenant(), 'CLINIC_ADMIN'); assert.deepEqual(ok(await get('/api/settings/booking', fresh.token)), DEFAULTS, 'a tenant without a row gets the defaults');
  try {
    const n = ok(await put('/api/settings/booking', { cancelHoursFree: 6, noShowAction: 'NONE' }, a)); assert.equal(n.cancelHoursFree, 6); assert.equal(n.noShowAction, 'NONE'); assert.equal(n.minLeadMinutes, before.minLeadMinutes);
    assert.deepEqual(Object.keys(n), Object.keys(DEFAULTS)); assert.deepEqual(ok(await get('/api/settings/booking', a)), n);
    assert.deepEqual(ok(await get('/api/settings/booking', fresh.token)), DEFAULTS, 'another organisation is not affected');
    for (const bad of [{ minLeadMinutes: -5 }, { holdMinutes: 1.5 }, { maxDaysAhead: '60' }, { offerMinutes: 100001 }, { noShowStrikes: null }, { noShowAction: 'X' }, { noShowAction: 5 }]) assert.equal((await put('/api/settings/booking', bad, a)).status, 400, JSON.stringify(bad));
    assert.equal(ok(await get('/api/settings/booking', a)).cancelHoursFree, 6, 'a rejected change changes nothing');
    assert.equal((await put('/api/settings/booking', {}, (await makeUser('SECRETARY')).token)).status, 403); assert.equal((await put('/api/settings/booking', {})).status, 401);
    assert.equal(ok(await get('/api/settings/booking', (await makeUser('NURSE')).token)).cancelHoursFree, 6, 'staff read');
    assert.equal((await get('/api/settings/booking', (await patient()).token)).status, 403); assert.equal((await get('/api/settings/booking')).status, 401);
    ok(await put('/api/settings/booking', { holdMinutes: 20 }, fresh.token)); assert.equal(ok(await get('/api/settings/booking', fresh.token)).holdMinutes, 20); assert.equal(ok(await get('/api/settings/booking', a)).holdMinutes, before.holdMinutes);
    assert.ok(audit('settings.booking') >= 3);
    assert.equal(count(`appt.BookingSetting WHERE TenantId = ${mainTenant()}`), 1, 'one row per tenant');
  } finally { ok(await put('/api/settings/booking', before, a)); }
});

test('the audit log records book, cancel, reschedule and check-in with the acting user', async () => {
  const w = await clinicWorld(); const p = await patient('Ana'); const a = ok(await w.book(p.token), 201);
  assert.equal(audit('appointment.book', a.id), 1); assert.equal(sql(`SELECT UserId FROM sec.AuditLog WHERE Action = 'appointment.book' AND EntityId = '${a.id}'`), String(p.id));
  ok(await post(`/api/appointments/${a.id}/reschedule`, { date: w.date, time: '09:15' }, p.token)); assert.equal(audit('appointment.reschedule', a.id), 1);
  shift(a.id, 10); await w.sessionFor(a.id); ok(await post(`/api/appointments/${a.id}/checkin`, {}, p.token)); assert.equal(audit('appointment.checkin', a.id), 1);
  const b = ok(await w.book(p.token, '09:30', {}, w.date), 201); ok(await post(`/api/appointments/${b.id}/cancel`, {}, p.token)); assert.equal(audit('appointment.cancel', b.id), 1);
  assert.equal(sql(`SELECT TenantId FROM sec.AuditLog WHERE Action = 'appointment.cancel' AND EntityId = '${b.id}'`), String(mainTenant()));
});

test('another organisation cannot see, cancel, move or check in these appointments (tenant isolation)', async () => {
  const w = await clinicWorld(); const p = await patient('Ana'); const a = ok(await w.book(p.token), 201);
  const t2 = makeTenant(); const adm2 = await makeUserIn(t2, 'CLINIC_ADMIN'); const sec2 = await makeUserIn(t2, 'SECRETARY');
  for (const [path, tk] of [[`/api/appointments/${a.id}/cancel`, adm2.token], [`/api/appointments/${a.id}/reschedule`, adm2.token], [`/api/appointments/${a.id}/checkin`, adm2.token], [`/api/appointments/${a.id}/cancel`, sec2.token]])
    assert.equal((await post(path, { date: w.date, time: '09:15' }, tk)).status, 404, path);
  assert.equal(apptStatus(a.id), 'BOOKED');
  assert.equal((await w.book(adm2.token, '09:15', { patientName: 'Spy' })).status, 404, 'cannot book another organisation\'s doctor');
});

test('role gating on every route: anonymous 401, wrong role 403', async () => {
  const w = await clinicWorld(); const p = await patient('Ana'); const a = ok(await w.book(p.token), 201); const doc = w.doc.token; const nurse = (await makeUser('NURSE')).token; const cashier = (await makeUser('CASHIER')).token;
  const rows = [['POST', '/api/appointments', undefined, doc], ['GET', '/api/me/appointments', undefined, w.a], ['GET', '/api/appointments', p.token, undefined], [`POST`, `/api/appointments/${a.id}/cancel`, undefined, doc], ['POST', `/api/appointments/${a.id}/reschedule`, undefined, nurse], ['POST', `/api/appointments/${a.id}/checkin`, undefined, doc],
    ['POST', '/api/waitlist', undefined, cashier], ['POST', '/api/waitlist/1/accept', undefined, w.a], ['POST', '/api/jobs/run', undefined, p.token], ['GET', '/api/settings/booking', undefined, p.token], ['PUT', '/api/settings/booking', undefined, nurse]];
  for (const [m, path, , wrong] of rows) {
    const anon = await (m === 'GET' ? get(path) : m === 'PUT' ? put(path, {}) : post(path, {})); assert.equal(anon.status, 401, `${m} ${path} anonymous`);
    const bad = m === 'GET' ? await get(path, wrong ?? p.token) : m === 'PUT' ? await put(path, {}, wrong) : await post(path, {}, wrong); assert.equal(bad.status, 403, `${m} ${path} wrong role`);
  }
});
