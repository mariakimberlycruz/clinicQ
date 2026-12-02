import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, del, ok, admin, makeUser, makePatient, world, uniq } from './lib.mjs';

const prc = () => String(Math.floor(10000000 + Math.random() * 89999999)).slice(0, 8);
const pfx = () => ('D' + Math.random().toString(36).slice(2, 5)).toUpperCase();
const today = () => new Date().toISOString().slice(0, 10);

/** A clinic with one doctor (with a login), one room and one service, all new, so tests never share state. */
async function clinicWorld({ rooms = 1 } = {}) {
  const a = await admin(); const w = await world({ rooms });
  const branch = ok(await get('/api/org/branches', a)).branches[0];
  const clinic = ok(await post('/api/org/clinics', { name: 'Clinic ' + uniq(), branchId: branch.id }, a), 201);
  const doc = await makeUser('DOCTOR', 'Dr Test ' + uniq()); const prefix = pfx();
  const p = ok(await post('/api/providers', { name: doc.name, prcNo: prc(), ptrNo: '1234567', userId: doc.id, clinicIds: [clinic.id], queuePrefix: prefix, inPersonFee: 300, onlineFee: 500.5 }, a), 201);
  return { a, w, branch, clinic, doc, p, prefix, session: async (extra = {}) => ok(await post('/api/sessions', { providerId: p.id, clinicId: clinic.id, date: today(), roomId: w.room.id, serviceId: w.svc.id, ...extra }, doc.token), 201) };
}

test('branches and clinics: admin creates, staff reads, validation and duplicates', async () => {
  const a = await admin(); const nurse = await makeUser('NURSE'); const code = ('B' + uniq()).toUpperCase().slice(0, 8);
  assert.equal((await post('/api/org/branches', { name: 'x' }, nurse.token)).status, 403); assert.equal((await post('/api/org/branches', {}, a)).status, 400);
  const b = ok(await post('/api/org/branches', { name: 'North Branch', code, address: '1 Main St' }, a), 201); assert.equal(b.code, code);
  assert.equal((await post('/api/org/branches', { name: 'Dup', code }, a)).status, 409);
  assert.ok(ok(await get('/api/org/branches', nurse.token)).branches.some(x => x.id === b.id)); assert.equal((await get('/api/org/branches')).status, 401);
  const c = ok(await post('/api/org/clinics', { name: 'Heart Clinic', branchId: b.id, type: 'SHARED' }, a), 201); assert.equal(c.type, 'SHARED'); assert.equal(c.branchId, b.id);
  assert.equal((await post('/api/org/clinics', { name: 'x', branchId: b.id, type: 'MAGIC' }, a)).status, 400); assert.equal((await post('/api/org/clinics', { name: 'x', branchId: 999999 }, a)).status, 404);
  assert.equal((await post('/api/org/clinics', { name: 'x', branchId: b.id, code: c.code }, a)).status, 409);
  assert.ok(ok(await get(`/api/org/clinics?branchId=${b.id}`, nurse.token)).clinics.some(x => x.id === c.id)); assert.equal(ok(await get('/api/org/clinics?branchId=999999', a)).clinics.length, 0);
});

test('services and rooms: create, duplicate code, prefix limits, rooms serve services', async () => {
  const a = await admin(); const w = await world();
  assert.equal((await post('/api/org/services', { code: w.code, name: 'dup' }, a)).status, 409); assert.equal((await post('/api/org/services', { code: 'bad code!', name: 'x' }, a)).status, 400);
  assert.equal((await post('/api/org/services', { code: 'ABC', name: 'x', prefix: 'TOOLONGPFX' }, a)).status, 400); assert.equal((await post('/api/org/services', { code: 'X1', name: 'x', numbering: { format: 'no number here' } }, a)).status, 400);
  assert.equal((await post('/api/org/rooms', { name: 'r', serves: [999999] }, a)).status, 404); assert.equal((await post('/api/org/rooms', {}, a)).status, 400);
  const rooms = ok(await get('/api/org/rooms', a)).rooms; const mine = rooms.find(r => r.id === w.room.id); assert.deepEqual(mine.serves, [w.svc.id]); assert.equal(mine.status, 'OPEN');
  assert.equal((await post('/api/org/rooms', { name: 'x', serves: [w.svc.id] }, (await makeUser('CASHIER')).token)).status, 403);
  assert.ok(ok(await get('/api/config')).services.some(s => s.code === w.code), 'new service shows on the kiosk');
});

test('doctors: PRC rule, duplicate, fees, clinic link; a patient can list doctors but does not see user ids', async () => {
  const a = await admin(); const c = ok(await post('/api/org/clinics', { name: 'C ' + uniq(), branchId: ok(await get('/api/org/branches', a)).branches[0].id }, a), 201);
  const c2 = ok(await post('/api/org/clinics', { name: 'C2 ' + uniq(), branchId: c.branchId }, a), 201); const n = prc();
  const bad = async (b, st = 400) => assert.equal((await post('/api/providers', { name: 'Dr X', prcNo: prc(), ...b }, a)).status, st, JSON.stringify(b));
  await bad({ prcNo: '123' }); await bad({ prcNo: 'abcdefg' }); await bad({ name: undefined }); await bad({ clinicIds: [999999] }, 404); await bad({ inPersonFee: 300.555 }); await bad({ onlineFee: -5 }); await bad({ queuePrefix: 'TOOLONG' }); await bad({ userId: 999999 }, 404);
  const d = ok(await post('/api/providers', { name: 'Dr Santos', prcNo: n, ptrNo: '7654321', specialty: 'Pediatrics', clinicIds: [c.id], inPersonFee: 300.5, onlineFee: 450 }, a), 201);
  assert.equal(d.queuePrefix, 'DRS'); assert.equal(d.inPersonFee, 300.5); assert.equal(d.onlineFee, 450); assert.deepEqual(d.clinicIds, [c.id]);
  const dup = await post('/api/providers', { name: 'Dr Other', prcNo: n }, a); assert.equal(dup.status, 409); assert.match(dup.body.error, /already exists; link them to another clinic/);
  const linked = ok(await post(`/api/providers/${d.id}/clinics`, { clinicId: c2.id }, a)); assert.deepEqual(linked.clinicIds.sort(), [c.id, c2.id].sort());
  ok(await post(`/api/providers/${d.id}/clinics`, { clinicId: c2.id }, a)); assert.equal(ok(await get(`/api/providers?clinicId=${c2.id}`, a)).providers.length, 1, 'linking twice does not duplicate');
  assert.equal((await post(`/api/providers/${d.id}/clinics`, { clinicId: 999999 }, a)).status, 404); assert.equal((await post('/api/providers/999999/clinics', { clinicId: c.id }, a)).status, 404);
  const p = await makePatient(); const list = ok(await get('/api/providers', p.token)).providers; const mine = list.find(x => x.id === d.id); assert.ok(mine, 'a patient needs this list to pick a doctor'); assert.equal(mine.userId, null);
  assert.equal((await get('/api/providers')).status, 401);
});

test('secretary assignments: defaults, update, only own list for a secretary, remove', async () => {
  const w = await clinicWorld(); const sec = await makeUser('SECRETARY'); const nurse = await makeUser('NURSE');
  assert.equal((await post('/api/assignments', { secretaryUserId: nurse.id, providerId: w.p.id }, w.a)).status, 400, 'not a secretary'); assert.equal((await post('/api/assignments', { secretaryUserId: sec.id, providerId: 999999 }, w.a)).status, 404);
  assert.equal((await post('/api/assignments', { secretaryUserId: sec.id, providerId: w.p.id }, sec.token)).status, 403);
  const x = ok(await post('/api/assignments', { secretaryUserId: sec.id, providerId: w.p.id }, w.a), 201);
  assert.deepEqual(x.permissions, { book: true, checkIn: true, callNext: true, reschedule: true, uploads: true, billing: false }, 'everything but billing is on by default');
  const y = ok(await post('/api/assignments', { secretaryUserId: sec.id, providerId: w.p.id, permissions: { book: true, callNext: false } }, w.a), 201); assert.equal(y.id, x.id, 'same pair updates the same row'); assert.equal(y.permissions.callNext, false); assert.equal(y.permissions.checkIn, false);
  const other = await makeUser('SECRETARY'); ok(await post('/api/assignments', { secretaryUserId: other.id, providerId: w.p.id }, w.a), 201);
  assert.equal(ok(await get('/api/assignments', sec.token)).assignments.length, 1, 'a secretary sees only their own'); assert.ok(ok(await get('/api/assignments', w.a)).assignments.length >= 2);
  ok(await del(`/api/assignments/${x.id}`, w.a)); assert.equal((await del(`/api/assignments/${x.id}`, w.a)).status, 404);
});

test('schedules: validation, overlap is refused, other days and a second clinic are fine; patients can read', async () => {
  const w = await clinicWorld(); const base = { clinicId: w.clinic.id, weekday: 2, start: '09:00', end: '12:00', slotMinutes: 15, capacity: 2, mode: 'BOTH' }; const add = b => post(`/api/providers/${w.p.id}/schedules`, { ...base, ...b }, w.a);
  assert.equal((await add({ start: '12:00', end: '09:00' })).status, 400); assert.equal((await add({ start: '9am' })).status, 400); assert.equal((await add({ weekday: 7 })).status, 400); assert.equal((await add({ mode: 'FAX' })).status, 400); assert.equal((await add({ slotMinutes: 0 })).status, 400);
  assert.equal((await add({ clinicId: 999999 })).status, 400, 'doctor does not work at that clinic'); assert.equal((await post('/api/providers/999999/schedules', base, w.a)).status, 404);
  const s = ok(await add({}), 201); assert.equal(s.start, '09:00'); assert.equal(s.end, '12:00'); assert.equal(s.capacity, 2); assert.equal(s.mode, 'BOTH');
  const clash = await add({ start: '11:00', end: '13:00' }); assert.equal(clash.status, 409); assert.match(clash.body.error, /Overlaps another schedule \(09:00-12:00\)/);
  ok(await add({ start: '12:00', end: '13:00' }), 201); ok(await add({ weekday: 3 }), 201);
  const p = await makePatient(); assert.equal(ok(await get(`/api/providers/${w.p.id}/schedules`, p.token)).schedules.length, 3);
  assert.equal((await post(`/api/providers/${w.p.id}/schedules`, base, (await makeUser('SECRETARY')).token)).status, 403);
});

test('schedules added at the same moment cannot overlap (doctor row is locked while checking)', async () => {
  const w = await clinicWorld(); const rs = await Promise.all(Array.from({ length: 6 }, () => post(`/api/providers/${w.p.id}/schedules`, { clinicId: w.clinic.id, weekday: 4, start: '08:00', end: '10:00' }, w.a)));
  assert.equal(rs.filter(r => r.status === 201).length, 1, JSON.stringify(rs.map(r => r.status))); assert.equal(rs.filter(r => r.status === 409).length, 5);
});

test('sessions: who may create, open, and the one-doctor / one-room rules', async () => {
  const w = await clinicWorld({ rooms: 2 }); const other = await makeUser('DOCTOR'); const sec = await makeUser('SECRETARY');
  assert.equal((await post('/api/sessions', { providerId: w.p.id, clinicId: w.clinic.id, date: 'tomorrow' }, w.a)).status, 400); assert.equal((await post('/api/sessions', { providerId: w.p.id, clinicId: 999999, date: today() }, w.a)).status, 400);
  assert.equal((await post('/api/sessions', { providerId: 999999, clinicId: w.clinic.id, date: today() }, w.a)).status, 404);
  assert.equal((await post('/api/sessions', { providerId: w.p.id, clinicId: w.clinic.id, date: today() }, other.token)).status, 403, 'a doctor manages only their own sessions');
  assert.equal((await post('/api/sessions', { providerId: w.p.id, clinicId: w.clinic.id, date: today() }, sec.token)).status, 403, 'an unassigned secretary may not');
  assert.equal((await post('/api/sessions', { providerId: w.p.id, clinicId: w.clinic.id, date: today() })).status, 401);
  ok(await post('/api/assignments', { secretaryUserId: sec.id, providerId: w.p.id, permissions: { book: true, callNext: false } }, w.a), 201);
  ok(await post('/api/sessions', { providerId: w.p.id, clinicId: w.clinic.id, date: today() }, sec.token), 201);
  const s = await w.session(); assert.equal(s.status, 'PLANNED'); assert.equal(s.date, today()); assert.equal(s.roomId, w.w.room.id);
  assert.equal((await post(`/api/sessions/${s.id}/open`, {}, other.token)).status, 403, 'this is not their session'); assert.equal((await post(`/api/sessions/${s.id}/open`, {}, sec.token)).status, 403, 'needs callNext');
  const noRoom = ok(await post('/api/sessions', { providerId: w.p.id, clinicId: w.clinic.id, date: today(), serviceId: w.w.svc.id }, w.doc.token), 201); assert.equal((await post(`/api/sessions/${noRoom.id}/open`, {}, w.doc.token)).status, 400, 'choose a room');
  const o = ok(await post(`/api/sessions/${s.id}/open`, {}, w.doc.token)); assert.equal(o.status, 'OPEN'); assert.ok(o.openedAt);
  assert.equal((await post(`/api/sessions/${s.id}/open`, {}, w.doc.token)).status, 409, 'already open');
  const second = await w.session({ roomId: w.w.rooms[1].id }); const dup = await post(`/api/sessions/${second.id}/open`, {}, w.doc.token); assert.equal(dup.status, 409); assert.match(dup.body.error, /already has an open session/);
  const d2 = await makeUser('DOCTOR'); const p2 = ok(await post('/api/providers', { name: d2.name, prcNo: prc(), userId: d2.id, clinicIds: [w.clinic.id], queuePrefix: pfx() }, w.a), 201);
  const s3 = ok(await post('/api/sessions', { providerId: p2.id, clinicId: w.clinic.id, date: today(), roomId: w.w.room.id, serviceId: w.w.svc.id }, d2.token), 201); const busy = await post(`/api/sessions/${s3.id}/open`, {}, d2.token); assert.equal(busy.status, 409); assert.match(busy.body.error, /room already has an open session/);
  assert.ok(ok(await get(`/api/sessions?date=${today()}&providerId=${w.p.id}`, w.a)).sessions.length >= 3);
  assert.equal(ok(await get('/api/org/rooms', w.a)).rooms.find(r => r.id === w.w.room.id).sessionId, s.id);
});

test('a doctor session: tickets carry the doctor prefix, only that room calls them, and room rights follow the session', async () => {
  const w = await clinicWorld(); const sec = await makeUser('SECRETARY'); const s = await w.session();
  assert.equal((await post(`/api/sessions/${s.id}/tickets`, { patientName: 'Early' }, w.a)).status, 409, 'not open yet');
  ok(await post(`/api/sessions/${s.id}/open`, {}, w.doc.token));
  const walkin = ok(await w.w.issue({ patientName: 'Walk In' }), 201);                                            // kiosk ticket for the same service, NOT in the doctor's session
  const t1 = ok(await post(`/api/sessions/${s.id}/tickets`, { patientName: 'Maria', mobile: '09171112222' }, w.a), 201); assert.equal(t1.ticketNo, `${w.prefix}-002`, '001 went to the kiosk walk-in: the default counter is shared by the whole service'); assert.equal(t1.providerSessionId, s.id);
  const pt = await makePatient(); const t2 = ok(await post(`/api/sessions/${s.id}/tickets`, { priorityClass: 'SENIOR' }, pt.token), 201); assert.equal(t2.channel, 'APP'); assert.match(t2.ticketNo, new RegExp(`^P${w.prefix}-001$`));
  assert.equal((await post(`/api/sessions/${s.id}/tickets`, { patientId: 999999 }, pt.token)).status, 403, 'a patient cannot attach someone else\'s record'); assert.equal((await post(`/api/sessions/${s.id}/tickets`, { patientId: 999999 }, w.a)).status, 404);
  const room = w.w.room; const callAs = tok => post(`/api/servicepoints/${room.id}/call-next`, {}, tok);
  assert.equal((await callAs(sec.token)).status, 403, 'an unassigned secretary cannot operate this room'); assert.equal((await callAs((await makeUser('DOCTOR')).token)).status, 403, 'another doctor cannot');
  ok(await post('/api/assignments', { secretaryUserId: sec.id, providerId: w.p.id }, w.a), 201);
  const c1 = ok(await callAs(sec.token)); assert.equal(c1.ticketNo, t1.ticketNo, 'a regular patient first, then the senior (ratio rule)'); assert.notEqual(c1.ticketNo, walkin.ticketNo, 'the kiosk walk-in is not this doctor\'s patient');
  ok(await post(`/api/servicepoints/${room.id}/complete`, {}, w.doc.token)); const c2 = ok(await callAs(w.doc.token)); assert.equal(c2.ticketNo, t2.ticketNo); ok(await post(`/api/servicepoints/${room.id}/complete`, {}, w.doc.token));
  assert.equal((await callAs(w.doc.token)).status, 204, 'the session room never takes the kiosk ticket');
  assert.equal(ok(await get(`/api/tickets/${walkin.id}`, w.a)).status, 'WAITING');
});

test('numbering scope SESSION: every doctor session starts again at 001', async () => {
  const w = await clinicWorld(); ok(await put(`/api/admin/numbering/${w.w.svc.id}`, { format: '{PREFIX}-{NNN}', scope: 'SESSION' }, w.a));
  const open = async () => { const s = await w.session(); ok(await post(`/api/sessions/${s.id}/open`, {}, w.doc.token)); return s; };
  const s1 = await open(); ok(await w.w.issue({}), 201); const a1 = ok(await post(`/api/sessions/${s1.id}/tickets`, {}, w.a), 201), a2 = ok(await post(`/api/sessions/${s1.id}/tickets`, {}, w.a), 201);
  assert.deepEqual([a1.ticketNo, a2.ticketNo], [`${w.prefix}-001`, `${w.prefix}-002`], 'the kiosk ticket uses the service counter, the session its own');
  ok(await post(`/api/sessions/${s1.id}/close`, {}, w.doc.token)); const s2 = await open(); assert.equal(ok(await post(`/api/sessions/${s2.id}/tickets`, {}, w.a), 201).ticketNo, `${w.prefix}-001`, 'a new session starts again');
});

test('session delay texts waiting patients; closing needs the room free and cancels the rest', async () => {
  const w = await clinicWorld(); const s = await w.session(); ok(await post(`/api/sessions/${s.id}/open`, {}, w.doc.token));
  const mob = '09' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0'); const a = ok(await post(`/api/sessions/${s.id}/tickets`, { patientName: 'A', mobile: mob }, w.a), 201); const b = ok(await post(`/api/sessions/${s.id}/tickets`, { patientName: 'B' }, w.a), 201);
  assert.equal((await post(`/api/sessions/${s.id}/delay`, { minutes: -1 }, w.doc.token)).status, 400); assert.equal((await post(`/api/sessions/${s.id}/delay`, { minutes: 999 }, w.doc.token)).status, 400);
  const d = ok(await post(`/api/sessions/${s.id}/delay`, { minutes: 20 }, w.doc.token)); assert.equal(d.delayMinutes, 20); assert.equal(d.notified, 1, 'only patients with a mobile number are texted');
  const msgs = ok(await get('/api/outbox', w.a)).messages; const m = msgs.find(x => x.template === 'doctor.delay' && x.to === mob); assert.ok(m, 'message is in the outbox'); assert.match(m.text.en, /about 20 minutes late/); assert.match(m.text.fil, /20 minuto/);
  ok(await post(`/api/servicepoints/${w.w.room.id}/call-next`, {}, w.doc.token)); assert.equal((await post(`/api/sessions/${s.id}/close`, {}, w.doc.token)).status, 409, 'finish the current patient first');
  ok(await post(`/api/servicepoints/${w.w.room.id}/complete`, {}, w.doc.token));
  const c = ok(await post(`/api/sessions/${s.id}/close`, {}, w.doc.token)); assert.equal(c.status, 'CLOSED'); assert.equal(c.cancelledTickets, 1);
  assert.equal(ok(await get(`/api/tickets/${b.id}`, w.a)).status, 'CANCELLED'); assert.equal((await post(`/api/sessions/${s.id}/close`, {}, w.doc.token)).status, 409, 'already closed');
  assert.equal(ok(await get('/api/org/rooms', w.a)).rooms.find(r => r.id === w.w.room.id).sessionId, null, 'the room is free again'); assert.equal((await post(`/api/sessions/${s.id}/tickets`, {}, w.a)).status, 409);
  const s2 = await w.session(); ok(await post(`/api/sessions/${s2.id}/open`, {}, w.doc.token)); ok(await post(`/api/sessions/${s2.id}/close`, {}, w.doc.token));
});

test('every org change is in the audit log', async () => {
  const w = await clinicWorld(); const s = await w.session(); ok(await post(`/api/sessions/${s.id}/open`, {}, w.doc.token));
  const acts = ok(await get('/api/audit?limit=200', w.a)).events.map(e => e.action);
  for (const x of ['clinic.create', 'provider.create', 'service.create', 'room.create', 'session.create', 'session.open']) assert.ok(acts.includes(x), x + ' is logged');
});
