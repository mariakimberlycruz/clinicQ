const test = require('node:test'); const assert = require('node:assert'); const { boot } = require('./testkit');

test('login, roles, lockout, patient OTP', async () => {
  const k = await boot(); const { api } = k;
  assert.equal((await api.get('/api/users')).s, 401);
  const doc = await k.mkUser('DOCTOR', 'Dr Reyes', 'reyes@x.ph');
  assert.equal((await api.get('/api/users', doc.token)).s, 403);                         // doctor is not an admin
  assert.equal((await api.post('/api/users', { role: 'DOCTOR', name: 'x', email: 'y@x.ph', password: 'short' }, 'dev')).s, 400);
  assert.equal((await api.post('/api/users', { role: 'DOCTOR', name: 'x', email: 'reyes@x.ph', password: 'Passw0rd!x' }, 'dev')).s, 409);
  for (let i = 0; i < 5; i++) assert.equal((await api.post('/api/auth/login', { email: 'reyes@x.ph', password: 'bad' })).s, 401);
  assert.equal((await api.post('/api/auth/login', { email: 'reyes@x.ph', password: 'Passw0rd!x' })).s, 429);   // locked after 5 misses
  const p = await k.patient('09171234567', { name: 'Ana Cruz' }); assert.equal(p.user.role, 'PATIENT'); assert.equal(p.created, true);
  assert.equal((await api.get('/api/me', p.token)).b.role, 'PATIENT'); assert.equal((await api.get('/api/users', p.token)).s, 403);
  assert.equal((await api.post('/api/auth/otp/request', { mobile: '12345' })).s, 400);
  const o = await api.post('/api/auth/otp/request', { mobile: '09179999999' }); assert.equal((await api.post('/api/auth/otp/request', { mobile: '09179999999' })).s, 429);
  assert.equal((await api.post('/api/auth/otp/verify', { mobile: '09179999999', code: '000000' })).s, 400);
  assert.equal((await api.get('/api/me', p.token + 'x')).s, 401);                          // tampered token
  k.close();
});

test('tokens expire', async () => {
  const k = await boot(); const u = await k.mkUser('NURSE', 'N', 'n@x.ph'); assert.equal((await k.api.get('/api/me', u.token)).s, 200);
  k.tick(9 * 60); assert.equal((await k.api.get('/api/me', u.token)).s, 401); k.close();
});

async function setup(k) {
  const a = k.api; const br = (await a.post('/api/org/branches', { name: 'Main' }, 'dev')).b; const c1 = (await a.post('/api/org/clinics', { name: 'Cardio', branchId: br.id, type: 'PRIVATE' }, 'dev')).b;
  const c2 = (await a.post('/api/org/clinics', { name: 'Shared Clinic', branchId: br.id, type: 'SHARED' }, 'dev')).b;
  const docUser = await k.mkUser('DOCTOR', 'Dr Reyes', 'reyes@x.ph');
  const d = (await a.post('/api/providers', { name: 'Dr Reyes', prcNo: '123456', userId: docUser.id, clinicIds: [c1.id, c2.id], queuePrefix: 'RYS' }, 'dev')).b;
  const r1 = (await a.post('/api/org/rooms', { name: 'Room A', serves: [1], clinicId: c1.id }, 'dev')).b; const r2 = (await a.post('/api/org/rooms', { name: 'Room B', serves: [1], clinicId: c2.id }, 'dev')).b;
  return { br, c1, c2, docUser, d, r1, r2 };
}

test('one doctor at several clinics; PRC unique; schedule overlap blocked', async () => {
  const k = await boot(); const a = k.api; const o = await setup(k);
  assert.deepEqual(o.d.clinicIds, [o.c1.id, o.c2.id]);
  assert.equal((await a.post('/api/providers', { name: 'Dup', prcNo: '123456' }, 'dev')).s, 409);
  assert.equal((await a.post('/api/providers', { name: 'Bad', prcNo: '12' }, 'dev')).s, 400);
  const s1 = await a.post(`/api/providers/${o.d.id}/schedules`, { clinicId: o.c1.id, weekday: 2, start: '08:00', end: '12:00', mode: 'BOTH' }, 'dev'); assert.equal(s1.s, 201);
  assert.equal((await a.post(`/api/providers/${o.d.id}/schedules`, { clinicId: o.c2.id, weekday: 2, start: '11:00', end: '15:00' }, 'dev')).s, 409);   // same doctor, two clinics, overlapping
  assert.equal((await a.post(`/api/providers/${o.d.id}/schedules`, { clinicId: o.c2.id, weekday: 2, start: '13:00', end: '17:00' }, 'dev')).s, 201);
  assert.equal((await a.post(`/api/providers/${o.d.id}/schedules`, { clinicId: o.c1.id, weekday: 9, start: '08:00', end: '12:00' }, 'dev')).s, 400);
  k.close();
});

test('sessions: open, doctor queue numbering, no double-booking of doctor or room, delay notice, close', async () => {
  const k = await boot(); const a = k.api; const o = await setup(k);
  const s = (await a.post('/api/sessions', { providerId: o.d.id, clinicId: o.c1.id, date: '2026-12-01', roomId: o.r1.id }, 'dev')).b;
  assert.equal((await a.post(`/api/sessions/${s.id}/tickets`, { patientName: 'x' }, 'dev')).s, 409);     // not open yet
  assert.equal((await a.post(`/api/sessions/${s.id}/open`, {}, 'dev')).b.status, 'OPEN');
  const s2 = (await a.post('/api/sessions', { providerId: o.d.id, clinicId: o.c2.id, date: '2026-12-01', roomId: o.r2.id }, 'dev')).b;
  assert.equal((await a.post(`/api/sessions/${s2.id}/open`, {}, 'dev')).s, 409);                          // doctor already open at Cardio
  const t1 = (await a.post(`/api/sessions/${s.id}/tickets`, { patientName: 'Ana', mobile: '09171111111' }, 'dev')).b; assert.equal(t1.ticketNo, 'RYS-001');
  const t2 = (await a.post(`/api/sessions/${s.id}/tickets`, { patientName: 'Ben', mobile: '09172222222' }, 'dev')).b; assert.equal(t2.ticketNo, 'RYS-002');
  // doctor calls only from their own room; another doctor cannot
  const other = await k.mkUser('DOCTOR', 'Dr Other', 'other@x.ph');
  assert.equal((await a.post(`/api/servicepoints/${o.r1.id}/call-next`, {}, other.token)).s, 403);
  const c = await a.post(`/api/servicepoints/${o.r1.id}/call-next`, {}, o.docUser.token); assert.equal(c.s, 200); assert.equal(c.b.ticketNo, 'RYS-001');
  const dl = await a.post(`/api/sessions/${s.id}/delay`, { minutes: 20 }, o.docUser.token); assert.equal(dl.b.notified, 1);
  assert.ok(k.core.db.outbox.some(n => n.template === 'doctor.delay' && n.to === '09172222222'));
  assert.equal((await a.post(`/api/sessions/${s.id}/close`, {}, 'dev')).s, 409);                          // patient still in room
  await a.post(`/api/servicepoints/${o.r1.id}/complete`, {}, o.docUser.token);
  const cl = await a.post(`/api/sessions/${s.id}/close`, {}, 'dev'); assert.equal(cl.b.cancelledTickets, 1);
  assert.equal((await a.post(`/api/sessions/${s2.id}/open`, {}, 'dev')).s, 200);                          // now free to work at the other clinic
  k.close();
});

test('secretary only works for assigned doctors with permission', async () => {
  const k = await boot(); const a = k.api; const o = await setup(k);
  const sec = await k.mkUser('SECRETARY', 'Sec', 'sec@x.ph');
  const s = (await a.post('/api/sessions', { providerId: o.d.id, clinicId: o.c1.id, date: '2026-12-01', roomId: o.r1.id }, 'dev')).b;
  assert.equal((await a.post(`/api/sessions/${s.id}/open`, {}, sec.token)).s, 403);                       // not assigned
  assert.equal((await a.post('/api/assignments', { secretaryUserId: sec.id, providerId: o.d.id, permissions: { book: true, callNext: true } }, 'dev')).s, 201);
  assert.equal((await a.post(`/api/sessions/${s.id}/open`, {}, sec.token)).s, 200);
  await a.post('/api/assignments', { secretaryUserId: sec.id, providerId: o.d.id, permissions: { book: true, callNext: false } }, 'dev');   // permission removed
  await a.post(`/api/sessions/${s.id}/tickets`, { patientName: 'x' }, sec.token);
  assert.equal((await a.post(`/api/servicepoints/${o.r1.id}/call-next`, {}, sec.token)).s, 403);
  assert.equal((await a.post('/api/assignments', { secretaryUserId: o.docUser.id, providerId: o.d.id }, 'dev')).s, 400);   // not a secretary
  k.close();
});
