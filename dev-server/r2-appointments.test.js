const test = require('node:test'); const assert = require('node:assert'); const { boot } = require('./testkit');
// Clock: Mon 2026-11-30 12:00 PH (04:00Z). Tuesday 2026-12-01 is weekday 2.
async function world(over = {}) {
  const k = await boot({ start: '2026-11-30T04:00:00Z', tokenTtl: 90 * 86400 }); const a = k.api;
  const br = (await a.post('/api/org/branches', { name: 'M' }, 'dev')).b; const c = (await a.post('/api/org/clinics', { name: 'C', branchId: br.id }, 'dev')).b;
  const du = await k.mkUser('DOCTOR', 'Dr R', 'r@x.ph');
  const d = (await a.post('/api/providers', { name: 'Dr R', prcNo: '111111', userId: du.id, clinicIds: [c.id], queuePrefix: 'RYS', onlineFee: 500, inPersonFee: 300 }, 'dev')).b;
  const room = (await a.post('/api/org/rooms', { name: 'Room A', serves: [1], clinicId: c.id }, 'dev')).b;
  await a.post(`/api/providers/${d.id}/schedules`, { clinicId: c.id, weekday: 2, start: '09:00', end: '10:00', slotMinutes: 15, capacity: 1, mode: 'BOTH', roomId: room.id, ...over }, 'dev');
  const sec = await k.mkUser('SECRETARY', 'Sec', 'sec@x.ph'); await a.post('/api/assignments', { secretaryUserId: sec.id, providerId: d.id }, 'dev');
  return { k, a, c, d, du, room, sec };
}
const book = (a, tk, w, time = '09:00', extra = {}) => a.post('/api/appointments', { providerId: w.d.id, clinicId: w.c.id, date: '2026-12-01', time, ...extra }, tk);

test('slots come from the schedule and shrink as they fill', async () => {
  const w = await world(); const s = (await w.a.get(`/api/providers/${w.d.id}/slots?clinicId=${w.c.id}&date=2026-12-01`, 'dev')).b.slots; assert.deepEqual(s.map(x => x.time), ['09:00', '09:15', '09:30', '09:45']);
  assert.equal((await w.a.get(`/api/providers/${w.d.id}/slots?clinicId=${w.c.id}&date=2026-12-02`, 'dev')).b.slots.length, 0);           // Wednesday: no schedule
  const p = await w.k.patient('09171110000', { name: 'Ana' }); assert.equal((await book(w.a, p.token, w)).s, 201);
  const q = await w.k.patient('09172220000', { name: 'Ben' }); assert.equal((await book(w.a, q.token, w)).s, 409);                          // full
  assert.equal((await book(w.a, q.token, w, '09:07')).s, 400);                                                                            // not a real slot
  assert.equal((await w.a.get(`/api/providers/${w.d.id}/slots?clinicId=${w.c.id}&date=2026-12-01`, 'dev')).b.slots[0].available, false);
  w.k.close();
});

test('booking rules: lead time, max days, same patient twice, in-person vs online', async () => {
  const w = await world(); const p = await w.k.patient('09171110000', { name: 'Ana' });
  w.k.set('2026-12-01T00:50:00Z'); assert.equal((await book(w.a, p.token, w)).s, 400);                                                    // 08:50 PH: less than 30 min before 09:00
  w.k.set('2026-11-30T04:00:00Z'); assert.equal((await book(w.a, p.token, w, '09:15', { mode: 'ONLINE' })).b.status, 'PENDING_PAYMENT');
  assert.equal((await book(w.a, p.token, w, '09:15')).s, 409);                                                                            // same patient, same time
  assert.equal((await w.a.post('/api/appointments', { providerId: w.d.id, clinicId: w.c.id, date: '2027-03-01', time: '09:00' }, p.token)).s, 400);
  w.k.close();
});

test('cancel, late cancel flag, reschedule, waitlist offer to the next person', async () => {
  const w = await world(); const p = await w.k.patient('09171110000', { name: 'Ana' }); const q = await w.k.patient('09172220000', { name: 'Ben' });
  const ap = (await book(w.a, p.token, w, '09:00')).b; for (const t of ['09:15', '09:30', '09:45']) await book(w.a, 'dev', w, t, { patientName: 'F' + t });
  assert.equal((await w.a.post('/api/waitlist', { providerId: w.d.id, clinicId: w.c.id, date: '2026-12-01' }, q.token)).s, 201);
  assert.equal((await w.a.post('/api/waitlist', { providerId: w.d.id, clinicId: w.c.id, date: '2026-12-01' }, q.token)).s, 409);
  const c = await w.a.post(`/api/appointments/${ap.id}/cancel`, {}, p.token); assert.equal(c.b.status, 'CANCELLED'); assert.equal(c.b.lateCancel, false);
  assert.ok(w.k.core.db.outbox.some(n => n.template === 'waitlist.offer'));
  const acc = await w.a.post(`/api/waitlist/${(w.k.core.db.waitlist[0]).id}/accept`, {}, q.token); assert.equal(acc.s, 201); assert.equal(acc.b.time, '09:00');
  assert.equal((await w.a.post(`/api/appointments/${ap.id}/cancel`, {}, q.token)).s, 404);                                                // not yours / already cancelled
  const mv = await w.a.post(`/api/appointments/${acc.b.id}/reschedule`, { date: '2026-12-01', time: '09:15' }, q.token); assert.equal(mv.s, 409);   // taken
  w.k.close();
});

test('check-in window, ticket carries the appointment slot, late arrival becomes walk-in', async () => {
  const w = await world(); const p = await w.k.patient('09171110000', { name: 'Ana' }); const ap = (await book(w.a, p.token, w, '09:00')).b;
  assert.equal((await w.a.post(`/api/appointments/${ap.id}/checkin`, {}, p.token)).s, 409);                                               // 12:00 the day before: too early
  w.k.set('2026-12-01T00:30:00Z');                                                                                                        // 08:30 PH
  assert.equal((await w.a.post(`/api/appointments/${ap.id}/checkin`, {}, p.token)).s, 409);                                               // doctor not open yet
  const s = (await w.a.post('/api/sessions', { providerId: w.d.id, clinicId: w.c.id, date: '2026-12-01', roomId: w.room.id }, 'dev')).b; await w.a.post(`/api/sessions/${s.id}/open`, {}, 'dev');
  assert.equal((await w.a.post(`/api/appointments/${ap.id}/checkin`, { geofenceOk: false }, p.token)).s, 403);
  const ci = await w.a.post(`/api/appointments/${ap.id}/checkin`, {}, p.token); assert.equal(ci.s, 200); assert.equal(ci.b.ticket.ticketNo, 'RYS-001');
  assert.equal((await w.a.post(`/api/appointments/${ap.id}/checkin`, {}, p.token)).b.ticket.ticketNo, 'RYS-001');                         // idempotent
  // walk-in ahead, then appointment due: appointment is called first (BR-06) even though the walk-in came earlier
  const q = await w.k.patient('09172220000', { name: 'Ben' }); w.k.set('2026-11-30T04:00:00Z'); const ap2 = (await book(w.a, q.token, w, '09:30')).b;
  w.k.set('2026-12-01T01:00:00Z'); await w.a.post(`/api/sessions/${s.id}/tickets`, { patientName: 'Walk' }, 'dev'); assert.equal(w.k.engine.callNext(w.room.id).ticketNo, 'RYS-001'); w.k.engine.complete(w.room.id);
  w.k.set('2026-12-01T01:50:00Z'); assert.equal((await w.a.post(`/api/appointments/${ap2.id}/checkin`, {}, q.token)).s, 409);             // 09:50: after +15 min
  assert.equal((await w.a.post(`/api/appointments/${ap2.id}/checkin`, {}, w.sec.token)).s, 409);                                          // staff must choose
  const wi = await w.a.post(`/api/appointments/${ap2.id}/checkin`, { asWalkIn: true }, w.sec.token); assert.equal(wi.b.walkInConversion, true);
  assert.equal(w.k.engine.tickets.get(wi.b.ticket.id).appointmentSlot, null);
  w.k.close();
});

test('no-show job, strikes block self-booking, reminders sent once, paid hold expires', async () => {
  const w = await world({ capacity: 4 }); const p = await w.k.patient('09171110000', { name: 'Ana' });
  const ap = (await book(w.a, p.token, w, '09:00', { patientName: 'x' })).b; w.k.set('2026-11-30T20:00:00Z');                               // 04:00 PH Dec 1 (5h before): inside 24h window
  let r = (await w.a.post('/api/jobs/run', {}, 'dev')).b; assert.equal(r.reminders, 1); r = (await w.a.post('/api/jobs/run', {}, 'dev')).b; assert.equal(r.reminders, 0);   // not twice
  w.k.set('2026-12-01T00:30:00Z'); r = (await w.a.post('/api/jobs/run', {}, 'dev')).b; assert.equal(r.reminders, 1);                         // 1h reminder at 08:30
  w.k.set('2026-12-01T02:00:00Z'); assert.equal((await w.a.post('/api/jobs/run', {}, 'dev')).b.noShows, 1);
  assert.equal(w.k.core.db.appointments.find(x => x.id === ap.id).status, 'NO_SHOW');
  // three strikes -> DESK_ONLY
  for (const [i, t] of ['09:15', '09:30'].entries()) { w.k.set('2026-11-30T04:00:00Z'); await book(w.a, p.token, w, t); w.k.set('2026-12-01T03:00:00Z'); await w.a.post('/api/jobs/run', {}, 'dev'); }
  w.k.set('2026-11-30T05:00:00Z'); const blocked = await book(w.a, p.token, w, '09:45'); assert.equal(blocked.s, 403); assert.match(blocked.b.error, /clinic desk/);
  assert.equal((await book(w.a, w.sec.token, w, '09:45', { patientName: 'Ana (desk)' })).s, 201);                                           // desk can still book
  const q = await w.k.patient('09172220000', { name: 'Ben' }); const on = (await w.a.post('/api/appointments', { providerId: w.d.id, clinicId: w.c.id, date: '2026-12-01', time: '09:30', mode: 'ONLINE' }, q.token)).b;
  assert.equal(on.status, 'PENDING_PAYMENT'); w.k.tick(16); assert.equal((await w.a.post('/api/jobs/run', {}, 'dev')).b.expiredHolds, 1);
  w.k.close();
});

test('booking settings validate', async () => {
  const w = await world(); assert.equal((await w.a.put('/api/settings/booking', { cancelHoursFree: 6, noShowAction: 'NONE' }, 'dev')).b.cancelHoursFree, 6);
  assert.equal((await w.a.put('/api/settings/booking', { minLeadMinutes: -5 }, 'dev')).s, 400); assert.equal((await w.a.put('/api/settings/booking', { noShowAction: 'X' }, 'dev')).s, 400); assert.equal((await w.a.put('/api/settings/booking', {}, w.sec.token)).s, 403);
  w.k.close();
});
