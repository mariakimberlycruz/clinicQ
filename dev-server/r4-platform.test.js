const test = require('node:test'); const assert = require('node:assert'); const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { QueueEngine } = require('./engine'); const { createServer } = require('./server'); const { boot } = require('./testkit'); const persist = require('./persist');

test('state survives a restart (tickets, counters, users, patients, documents)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-')); process.env.DATA_DIR = dir;
  try {
    const k = await boot(); const a = k.api; const u = await k.mkUser('NURSE', 'Sec', 'sec@x.ph');   // a nurse: a secretary now needs a doctor assignment to add documents
    const p = (await a.post('/api/patients', { lastName: 'Cruz', firstName: 'Ana', birthdate: '1990-05-17', mobile: '09171234567' }, u.token)).b;
    const pdf = Buffer.from('%PDF-1.4\n').toString('base64'); await a.post(`/api/patients/${p.id}/documents`, { title: 'CBC', file: { name: 'a.pdf', mime: 'application/pdf', dataBase64: pdf } }, u.token);
    k.engine.issue({ serviceId: 1 }); k.engine.issue({ serviceId: 1 }); persist.snapshot(k.core); k.close();
    const k2 = await boot(); assert.equal(k2.core.db.patients.length, 1); assert.equal(k2.core.db.users.length, 1); assert.equal(k2.engine.tickets.size, 2);
    assert.equal(k2.engine.issue({ serviceId: 1 }).ticketNo, 'CON-003');                                                    // counter continued, not restarted
    const t = await k2.login('sec@x.ph', 'Passw0rd!x'); assert.ok(t);                                                      // password hash survived
    const doc = k2.core.db.documents[0]; const f = await k2.api.get(`/api/documents/${doc.id}/file`, t); assert.ok(Buffer.from(f.b.dataBase64, 'base64').toString().startsWith('%PDF'));   // file on disk survived
    assert.ok(k2.engine.tickets.get([...k2.engine.tickets.keys()][0]).createdAt instanceof Date); k2.close();
  } finally { delete process.env.DATA_DIR; persist.closeDb(dir); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }   // Windows will not delete a folder while SQLite still has its file open
});

test('security: headers, path traversal, rate limits, no stack traces, production disables dev token', async () => {
  const srv = createServer(new QueueEngine(), { noJobs: true }); await new Promise(r => srv.listen(0, r)); srv.unref(); const base = `http://127.0.0.1:${srv.address().port}`;
  const r = await fetch(base + '/api/config'); assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal((await fetch(base + '/..%2f..%2fetc%2fpasswd')).status, 404); assert.equal((await fetch(base + '/%2e%2e/dev-server/server.js')).status, 404);
  let limited = 0; for (let i = 0; i < 25; i++) if ((await fetch(base + '/api/tickets', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ serviceId: 1 }) })).status === 429) limited++; assert.ok(limited >= 5);
  const bad = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }); assert.equal(bad.status, 400); srv.closeAllConnections(); srv.close();
  process.env.NODE_ENV = 'production'; try { const s2 = createServer(new QueueEngine(), { noJobs: true }); await new Promise(r => s2.listen(0, r)); s2.unref(); const b2 = `http://127.0.0.1:${s2.address().port}`;
    assert.equal((await fetch(b2 + '/api/users', { headers: { 'x-staff-token': 'dev-staff' } })).status, 401); s2.closeAllConnections(); s2.close(); } finally { delete process.env.NODE_ENV; }
});

test('full day, end to end: setup -> appointment -> check-in -> call -> consult note -> bill -> pay -> report', async () => {
  const k = await boot({ start: '2026-11-30T04:00:00Z', tokenTtl: 90 * 86400 }); const a = k.api;
  const br = (await a.post('/api/org/branches', { name: 'Makati', code: 'MKT' }, 'dev')).b; const c = (await a.post('/api/org/clinics', { name: 'Cardio', branchId: br.id }, 'dev')).b;
  const du = await k.mkUser('DOCTOR', 'Dr Reyes', 'dr@x.ph'); const sec = await k.mkUser('SECRETARY', 'Sec', 'sec@x.ph'); const cash = await k.mkUser('CASHIER', 'Cash', 'cash@x.ph');
  const d = (await a.post('/api/providers', { name: 'Dr Reyes', prcNo: '111111', ptrNo: '999999', userId: du.id, clinicIds: [c.id], queuePrefix: 'RYS', inPersonFee: 500 }, 'dev')).b; await a.post('/api/assignments', { secretaryUserId: sec.id, providerId: d.id, permissions: { book: true, checkIn: true, callNext: true } }, 'dev');
  const room = (await a.post('/api/org/rooms', { name: 'Room A', serves: [1], clinicId: c.id }, 'dev')).b; await a.post(`/api/providers/${d.id}/schedules`, { clinicId: c.id, weekday: 2, start: '09:00', end: '12:00', roomId: room.id }, 'dev');
  const pr = (await a.post('/api/billing/prices', { code: 'CON', name: 'Consultation', price: 500 }, 'dev')).b;
  const pt = await k.patient('09171234567', { name: 'Ana Cruz' }); const ap = (await a.post('/api/appointments', { providerId: d.id, clinicId: c.id, date: '2026-12-01', time: '09:00' }, pt.token)).b; assert.equal(ap.status, 'BOOKED');
  k.set('2026-12-01T00:56:00Z'); const s = (await a.post('/api/sessions', { providerId: d.id, clinicId: c.id, date: '2026-12-01', roomId: room.id }, sec.token)).b; await a.post(`/api/sessions/${s.id}/open`, {}, sec.token);
  const ci = (await a.post(`/api/appointments/${ap.id}/checkin`, {}, pt.token)).b; assert.equal(ci.ticket.ticketNo, 'RYS-001');
  const call = (await a.post(`/api/servicepoints/${room.id}/call-next`, {}, du.token)).b; assert.equal(call.rule, 'BR-06'); await a.post(`/api/servicepoints/${room.id}/start`, {}, du.token);
  const rx = (await a.post('/api/prescriptions', { appointmentId: ap.id, items: [{ drug: 'Losartan 50mg', dose: '1 tab', frequency: 'daily' }] }, du.token)); assert.equal(rx.s, 201);
  await a.post(`/api/servicepoints/${room.id}/complete`, {}, du.token);
  const bill = (await a.post('/api/bills', { ticketId: ci.ticket.id, providerId: d.id }, cash.token)).b; await a.post(`/api/bills/${bill.id}/items`, { priceId: pr.id }, cash.token);
  const paid = (await a.post(`/api/bills/${bill.id}/pay`, { method: 'CASH', tendered: 1000 }, cash.token)).b; assert.equal(paid.changeGiven, 500); assert.equal(paid.bill.status, 'PAID');
  const rep = (await a.get('/api/reports/summary?from=2026-12-01&to=2026-12-01', 'dev')).b; assert.equal(rep.tickets.done, 1); assert.equal(rep.revenue.net, 500); assert.equal(rep.appointments.CHECKED_IN, 1);
  assert.ok(k.core.db.outbox.some(n => n.template === 'appointment.confirmed' && n.text.fil)); assert.ok(k.core.db.audit.length > 10);
  assert.equal((await a.get('/api/audit', 'dev')).b.events.length > 5, true); k.close();
});
