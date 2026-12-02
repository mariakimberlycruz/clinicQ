// Simultaneous requests: slot capacity, one person one time, waitlist offers, reschedule, cancel, check-in, and the background jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, ok, admin, makeUser } from './lib.mjs';
import { sql, clinicWorld, patient, shift, apptStatus, apptRow, count, audit, notes, withSettings } from './appointments-kit.mjs';

const par = (n, f) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));
const tally = rs => rs.reduce((o, r) => ((o[r.status] = (o[r.status] || 0) + 1), o), {});

test('capacity: 10 simultaneous bookings of a slot with capacity 3 give exactly 3 successes', async () => {
  const w = await clinicWorld({ capacity: 3 }); const ps = []; for (let i = 0; i < 10; i++) ps.push(await patient('P' + i));
  const rs = await par(10, i => w.book(ps[i].token, '09:00'));
  assert.deepEqual(tally(rs), { 201: 3, 409: 7 });
  assert.equal(count(`appt.Appointment WHERE DoctorId = ${w.p.id} AND Status = 'BOOKED'`), 3);
  const s = (await w.slots(ps[0].token))[0]; assert.equal(s.taken, 3); assert.equal(s.available, false);
  assert.equal(rs.filter(r => r.status === 409)[0].body.error, 'This slot was just taken. Pick another or join the waitlist.');
  // capacity 1, 8 at once: exactly one
  const w1 = await clinicWorld({ capacity: 1 }); const r1 = await par(8, i => w1.book(ps[i].token, '09:15')); assert.deepEqual(tally(r1), { 201: 1, 409: 7 });
});

test('one person cannot hold two appointments at the same time, even when asking at the same moment', async () => {
  const w = await clinicWorld({ capacity: 5 }); const p = await patient('Ana');
  assert.deepEqual(tally(await par(6, () => w.book(p.token, '09:00'))), { 201: 1, 409: 5 });
  assert.equal(count(`appt.Appointment WHERE UserId = ${p.id} AND Status = 'BOOKED'`), 1);
  // two doctors with the same hour: still one
  const w1 = await clinicWorld({ capacity: 5, day: 7 }), w2 = await clinicWorld({ capacity: 5, day: 7 }); const q = await patient('Ben');
  const rs = await par(6, i => (i % 2 ? w1 : w2).book(q.token, '09:30'));
  assert.deepEqual(tally(rs), { 201: 1, 409: 5 }); assert.equal(count(`appt.Appointment WHERE UserId = ${q.id} AND Status = 'BOOKED'`), 1);
  // a desk booking for the same patient record at the same moment as the patient's own: the record is unique per time too
  const w3 = await clinicWorld({ capacity: 5 }); const rec = Number(sql(`INSERT pat.Patient (TenantId, FirstName, LastName) OUTPUT INSERTED.PatientId VALUES (1, N'Rita', N'Reyes')`));
  assert.deepEqual(tally(await par(5, () => w3.book(w3.a, '09:00', { patientId: rec }))), { 201: 1, 409: 4 });
});

async function fullWorld(n = 4) {   // capacity 1, every slot taken by the desk
  const w = await clinicWorld(); const taken = [];
  for (const t of ['09:00', '09:15', '09:30', '09:45'].slice(0, n)) taken.push(ok(await w.book(w.a, t, { patientName: 'F' + t }), 201));
  return { w, taken };
}

test('waitlist: one freed slot goes to exactly one person, two freed slots to two different people, nobody twice', async () => {
  const { w, taken } = await fullWorld(); const ws = []; for (let i = 0; i < 5; i++) { const p = await patient('W' + i); ok(await post('/api/waitlist', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date }, p.token), 201); ws.push(p); }
  // the same appointment cancelled by 5 requests at once: one wins, one offer
  assert.deepEqual(tally(await par(5, () => post(`/api/appointments/${taken[0].id}/cancel`, {}, w.a))), { 200: 1, 409: 4 });
  assert.equal(count(`appt.Waitlist WHERE DoctorId = ${w.p.id} AND Status = 'OFFERED'`), 1);
  assert.equal(sql(`SELECT UserId FROM appt.Waitlist WHERE DoctorId = ${w.p.id} AND Status = 'OFFERED'`), String(ws[0].id), 'first come first served');
  assert.equal(count(`sys2.Notification WHERE Template = 'waitlist.offer' AND ToAddress IN (${ws.map(x => `'${x.id}'`).join(',')})`), 1);
  // two more slots freed at the same time: two different people get them
  await par(2, i => post(`/api/appointments/${taken[i + 1].id}/cancel`, {}, w.a));
  assert.equal(count(`appt.Waitlist WHERE DoctorId = ${w.p.id} AND Status = 'OFFERED'`), 3);
  const offered = sql(`SELECT UserId FROM appt.Waitlist WHERE DoctorId = ${w.p.id} AND Status = 'OFFERED' ORDER BY CreatedAt`).split(/\s+/); assert.deepEqual(offered, ws.slice(0, 3).map(x => String(x.id)));
  assert.equal(count(`sys2.Notification WHERE Template = 'waitlist.offer' AND ToAddress IN (${ws.map(x => `'${x.id}'`).join(',')})`), 3);
  // one waiting person, two slots freed at once: the person is offered one slot only
  const { w: w2, taken: t2 } = await fullWorld(); const only = await patient('Only'); ok(await post('/api/waitlist', { providerId: w2.p.id, clinicId: w2.clinic.id, date: w2.date }, only.token), 201);
  await par(2, i => post(`/api/appointments/${t2[i].id}/cancel`, {}, w2.a));
  assert.equal(count(`appt.Waitlist WHERE DoctorId = ${w2.p.id} AND Status = 'OFFERED'`), 1); assert.equal(notes('waitlist.offer', only.id), 1);
});

test('waitlist accept: tapping twice books once; an offer racing a direct booking never overbooks', async () => {
  const { w, taken } = await fullWorld(); const p = await patient('Ana'); ok(await post('/api/waitlist', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date }, p.token), 201);
  ok(await post(`/api/appointments/${taken[0].id}/cancel`, {}, w.a)); const wid = sql(`SELECT WaitId FROM appt.Waitlist WHERE UserId = ${p.id}`);
  const rs = await par(5, () => post(`/api/waitlist/${wid}/accept`, {}, p.token)); assert.deepEqual(tally(rs), { 201: 1, 404: 4 });
  assert.equal(count(`appt.Appointment WHERE DoctorId = ${w.p.id} AND SlotTime = '09:00' AND Status = 'BOOKED'`), 1);
  // slot freed, offered to p2; at the same moment p3 books it directly and p2 accepts: only one of them gets it
  const p2 = await patient('Bea'), p3 = await patient('Cy'); ok(await post('/api/waitlist', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date }, p2.token), 201);
  ok(await post(`/api/appointments/${taken[1].id}/cancel`, {}, w.a)); const wid2 = sql(`SELECT WaitId FROM appt.Waitlist WHERE UserId = ${p2.id}`);
  const race = await Promise.all([post(`/api/waitlist/${wid2}/accept`, {}, p2.token), w.book(p3.token, '09:15'), w.book(w.a, '09:15', { patientName: 'Desk' })]);
  assert.equal(race.filter(r => r.status === 201).length, 1, JSON.stringify(race.map(r => r.status)));
  assert.equal(count(`appt.Appointment WHERE DoctorId = ${w.p.id} AND SlotTime = '09:15' AND Status = 'BOOKED'`), 1);
});

test('reschedule: five appointments moving onto one free slot of capacity 1 give exactly one success; capacity is never exceeded', async () => {
  const w = await clinicWorld({ capacity: 1 }); const ps = []; const as = [];
  for (let i = 0; i < 3; i++) { const p = await patient('R' + i); ps.push(p); as.push(ok(await w.book(p.token, ['09:00', '09:15', '09:30'][i]), 201)); }
  const rs = await par(3, i => post(`/api/appointments/${as[i].id}/reschedule`, { date: w.date, time: '09:45' }, ps[i].token)); assert.deepEqual(tally(rs), { 200: 1, 409: 2 });
  assert.equal(count(`appt.Appointment WHERE DoctorId = ${w.p.id} AND SlotTime = '09:45' AND Status = 'BOOKED'`), 1);
  // booking and rescheduling onto the same slot at once
  const w2 = await clinicWorld({ capacity: 1 }); const a = await patient('A'), b = await patient('B'); const ap = ok(await w2.book(a.token, '09:00'), 201);
  const mix = await Promise.all([post(`/api/appointments/${ap.id}/reschedule`, { date: w2.date, time: '09:15' }, a.token), w2.book(b.token, '09:15')]);
  assert.equal(mix.filter(r => r.status === 200 || r.status === 201).length, 1); assert.equal(count(`appt.Appointment WHERE DoctorId = ${w2.p.id} AND SlotTime = '09:15' AND Status = 'BOOKED'`), 1);
});

test('check-in: simultaneous check-ins of one appointment issue one ticket', async () => {
  const w = await clinicWorld({ capacity: 2 }); const p = await patient('Ana'); const a = ok(await w.book(p.token, '09:00'), 201); shift(a.id, 10); await w.sessionFor(a.id);
  const rs = await par(6, () => post(`/api/appointments/${a.id}/checkin`, {}, p.token)); assert.ok(rs.every(r => r.status === 200), JSON.stringify(rs.map(r => r.status)));
  assert.equal(new Set(rs.map(r => r.body.ticket.ticketNo)).size, 1); assert.equal(count(`q.Ticket WHERE AppointmentId = ${a.id}`), 1);
  // the status change and the ticket are one transaction: when issuing the ticket fails nothing changes
  const b = ok(await w.book(w.a, '09:15', { patientName: 'Desk' }), 201); shift(b.id, 10);
  sql(`UPDATE cfg.Service SET IsActive = 0 WHERE ServiceId = ${w.svc.id}`);
  const bad = await post(`/api/appointments/${b.id}/checkin`, {}, w.a); assert.notEqual(bad.status, 200); sql(`UPDATE cfg.Service SET IsActive = 1 WHERE ServiceId = ${w.svc.id}`);
  assert.equal(apptStatus(b.id), 'BOOKED', 'no ticket, so still booked'); assert.equal(count(`q.Ticket WHERE AppointmentId = ${b.id}`), 0);
  assert.equal(ok(await post(`/api/appointments/${b.id}/checkin`, {}, w.a)).status, 'CHECKED_IN', 'and it works afterwards');
});

test('jobs: reminders at 24h and 1h (never twice, never the 24h one inside 2 hours), no-shows, strikes, expiring holds and offers', async () => {
  const a = await admin(); const w = await clinicWorld({ capacity: 4 }); const p = await patient('Ana');
  const run = async () => ok(await post('/api/jobs/run', {}, a));
  const book = async (t, extra = {}) => ok(await w.book(extra.token ?? p.token, t, extra.body ?? {}), 201);
  const r24 = await book('09:00'), r90 = await book('09:15', { token: w.a, body: { patientName: 'Ninety', mobile: '09175550190' } }), rFar = await book('09:30', { token: w.a, body: { patientName: 'Far', mobile: '09175550191' } });
  shift(r24.id, 300); shift(r90.id, 90); shift(rFar.id, 1500);
  let r = await run(); for (const k of ['reminders', 'noShows', 'expiredHolds', 'expiredOffers']) assert.equal(typeof r[k], 'number', k);
  await Promise.all([run(), run()]);
  assert.equal(notes('appointment.reminder', p.mobile), 1, '24h reminder once'); assert.equal(apptRow(r24.id, 'Reminders'), '24h');
  assert.equal(notes('appointment.reminder', '09175550190'), 0, 'inside 2 hours but not yet 1 hour: nothing'); assert.equal(notes('appointment.reminder', '09175550191'), 0, 'more than 24 hours away: nothing');
  shift(r24.id, 30); shift(r90.id, 55); await Promise.all([run(), run(), run()]);
  assert.equal(notes('appointment.reminder', p.mobile), 2, 'plus the 1h one'); assert.equal(apptRow(r24.id, 'Reminders'), '24h,1h'); assert.equal(notes('appointment.reminder', '09175550190'), 1, 'only the 1h reminder (not the 24h one) when it was inside 2 hours');
  assert.match(sql(`SELECT TextEn FROM sys2.Notification WHERE Template = 'appointment.reminder' AND ToAddress = '${p.mobile}' ORDER BY NotificationId DESC`).split('\n')[0], /in 1 hour/);
  await run(); assert.equal(notes('appointment.reminder', p.mobile), 2, 'never twice');
  // no-shows: in person after the late check-in window (15) + 30 minutes; online 75 minutes after the start
  const ns = await book('09:45'); const keep = ok(await w.book(w.a, '09:30', { patientName: 'Keep' }), 201); shift(ns.id, -46); shift(keep.id, -40); shift(rFar.id, -44);
  await Promise.all([run(), run(), run()]);
  assert.equal(apptStatus(ns.id), 'NO_SHOW'); assert.equal(audit('appointment.noshow', ns.id), 1, 'marked once'); assert.equal(apptStatus(keep.id), 'BOOKED'); assert.equal(apptStatus(rFar.id), 'BOOKED');
  const w2 = await clinicWorld({ capacity: 2 }); const on = ok(await w2.book(p.token, '09:30', { mode: 'ONLINE' }), 201), on2 = ok(await w2.book(w2.a, '09:45', { mode: 'ONLINE', patientName: 'On2' }), 201);
  sql(`UPDATE appt.Appointment SET Status = 'BOOKED', HoldUntil = NULL WHERE AppointmentId IN (${on.id}, ${on2.id})`); shift(on.id, -80); shift(on2.id, -60); await run();
  assert.equal(apptStatus(on.id), 'NO_SHOW', 'online no-show after 75 minutes'); assert.equal(apptStatus(on2.id), 'BOOKED');
  // custom late-check-in limit is respected (5 + 30 = 35 minutes)
  await withSettings({ checkInAfterMin: 5 }, async () => { shift(keep.id, -36); await run(); assert.equal(apptStatus(keep.id), 'NO_SHOW'); });
});

test('strikes: three missed appointments block self-booking (desk can still book), window and setting respected', async () => {
  const a = await admin(); const w = await clinicWorld({ capacity: 4 }); const p = await patient('Ana'); const as = [];
  for (const t of ['09:00', '09:15', '09:30']) as.push(ok(await w.book(p.token, t), 201));
  for (const x of as) shift(x.id, -50); ok(await post('/api/jobs/run', {}, a)); for (const x of as) assert.equal(apptStatus(x.id), 'NO_SHOW');
  const blocked = await w.book(p.token, '09:45'); assert.equal(blocked.status, 403); assert.match(blocked.body.error, /clinic desk/);
  ok(await w.book(w.sec.token, '09:45', { patientName: 'Ana (desk)' }), 201);
  await withSettings({ noShowAction: 'NONE' }, async () => { ok(await w.book(p.token, '09:30'), 201); });
  await withSettings({ noShowStrikes: 4 }, async () => { assert.equal((await w.book(p.token, '09:15')).status, 201); });
  await withSettings({ noShowWindowDays: 1 }, async () => { for (const x of as) shift(x.id, -60 * 24 * 3); assert.equal((await w.book(p.token, '09:00')).status, 201, 'old strikes do not count'); });
});

test('jobs: a payment hold that ran out is released and offered to the waitlist; an unanswered offer expires; nothing happens twice', async () => {
  const a = await admin(); const w = await clinicWorld({ capacity: 1 }); const p = await patient('Ana'); const q = await patient('Ben');
  const on = ok(await w.book(p.token, '09:00', { mode: 'ONLINE' }), 201); for (const t of ['09:15', '09:30', '09:45']) ok(await w.book(w.a, t, { patientName: 'F' + t }), 201);
  ok(await post('/api/waitlist', { providerId: w.p.id, clinicId: w.clinic.id, date: w.date }, q.token), 201);
  sql(`UPDATE appt.Appointment SET HoldUntil = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE AppointmentId = ${on.id}`);
  assert.equal((await post('/api/online/checkout', { appointmentId: on.id }, p.token)).status, 410, 'hold already over');
  await par(6, () => post('/api/jobs/run', {}, a));
  assert.equal(apptStatus(on.id), 'EXPIRED'); assert.equal(audit('appointment.expire', on.id), 1); assert.equal(notes('waitlist.offer', q.id), 1, 'exactly one offer');
  assert.equal(count(`appt.Waitlist WHERE UserId = ${q.id} AND Status = 'OFFERED'`), 1);
  sql(`UPDATE appt.Waitlist SET OfferExpiresAt = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE UserId = ${q.id}`); await par(3, () => post('/api/jobs/run', {}, a));
  assert.equal(sql(`SELECT Status FROM appt.Waitlist WHERE UserId = ${q.id}`), 'EXPIRED'); assert.equal(audit('waitlist.expire'), count(`sec.AuditLog WHERE Action = 'waitlist.expire'`));
  assert.equal((await w.slots(p.token))[0].available, true, 'the slot is free again');
});
