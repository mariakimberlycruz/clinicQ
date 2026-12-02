// Regression tests for the weaknesses found while porting the server to ASP.NET + SQL Server (see README).
const test = require('node:test'); const assert = require('node:assert'); const { boot } = require('./testkit');
const pdf = Buffer.from('%PDF-1.4\n%test\n').toString('base64');
const other = async (k, role, email) => { k.core.createUser({ name: role, email, role, password: 'Passw0rd!x', tenantId: 2 }); return { token: await k.login(email, 'Passw0rd!x') }; };   // a user of a second organisation

test('tickets: anonymous cancel refused; no patient names on the board or public ticket; kiosk cannot set an appointment time or doctor session', async () => {
  const k = await boot(); const a = k.api;
  const t = (await a.post('/api/tickets', { serviceId: 1, patientName: 'Secret Name', mobile: '09171234567' })).b;
  assert.equal(t.patientName, undefined, 'issue response is public'); assert.equal((await a.get(`/api/tickets/${t.id}`)).b.patientName, undefined);
  assert.equal((await a.get(`/api/tickets/${t.id}`, 'dev')).b.patientName, 'Secret Name', 'staff still see it');
  assert.ok(!JSON.stringify((await a.get('/api/board')).b).includes('Secret Name'), 'the TV board never shows names');
  assert.equal((await a.post(`/api/tickets/${t.id}/cancel`, {})).s, 401); assert.equal((await a.post(`/api/tickets/${t.id}/cancel`, {}, 'dev')).s, 200); assert.equal((await a.post(`/api/tickets/${t.id}/cancel`, {}, 'dev')).s, 409);
  // BR-06: an appointment time moves a ticket up the call order, so only staff may set it
  const r1 = (await a.post('/api/tickets', { serviceId: 1 })).b; const sneaky = (await a.post('/api/tickets', { serviceId: 1, appointmentSlot: k.engine.now().toISOString(), providerSessionId: 'X1', prefix: 'HACK', checkedIn: true })).b;
  assert.equal(k.engine.tickets.get(sneaky.id).appointmentSlot, null); assert.equal(k.engine.tickets.get(sneaky.id).providerSessionId, null); assert.ok(!sneaky.ticketNo.includes('HACK'));
  assert.equal((await a.post('/api/servicepoints/1/call-next', {}, 'dev')).b.ticketNo, r1.ticketNo, 'the kiosk user did not jump the queue');
  const real = (await a.post('/api/tickets', { serviceId: 1, appointmentSlot: k.engine.now().toISOString() }, 'dev')).b; assert.ok(k.engine.tickets.get(real.id).appointmentSlot, 'staff can');
  k.close();
});

test('users: an admin cannot change another organisation\'s users, or deactivate themselves', async () => {
  const k = await boot(); const a = k.api; const adm = await k.mkUser('CLINIC_ADMIN', 'Boss', 'boss@x.ph'); const foreign = await other(k, 'NURSE', 'n2@x.ph'); const f = k.core.db.users.find(u => u.email === 'n2@x.ph');
  assert.equal((await a.post(`/api/users/${f.id}/active`, { active: false }, adm.token)).s, 404); assert.equal((await a.post(`/api/users/${f.id}/password`, { password: 'Hijacked!pass1' }, adm.token)).s, 404);
  assert.ok(await k.login('n2@x.ph', 'Passw0rd!x'), 'still works'); assert.equal((await a.post(`/api/users/${adm.id}/active`, { active: false }, adm.token)).s, 400);
  assert.ok(foreign.token); k.close();
});

test('doctors: patients can list them (the app and the patient site need it) but do not see user ids', async () => {
  const k = await boot(); const a = k.api; const br = (await a.post('/api/org/branches', { name: 'M' }, 'dev')).b; const c = (await a.post('/api/org/clinics', { name: 'C', branchId: br.id }, 'dev')).b;
  const du = await k.mkUser('DOCTOR', 'Dr R', 'r@x.ph'); await a.post('/api/providers', { name: 'Dr R', prcNo: '111111', userId: du.id, clinicIds: [c.id] }, 'dev');
  const p = await k.patient('09171230000', { name: 'Pat' }); const list = await a.get('/api/providers', p.token); assert.equal(list.s, 200); assert.equal(list.b.providers.length, 1); assert.equal(list.b.providers[0].userId, null);
  assert.equal((await a.get('/api/providers')).s, 401); assert.ok((await a.get('/api/providers', 'dev')).b.providers[0].userId); k.close();
});

test('documents: another organisation cannot read, release or share them; a doctor without a profile sees no appointments', async () => {
  const k = await boot(); const a = k.api; const nurse = await k.mkUser('NURSE', 'N', 'n@x.ph'); const foreign = await other(k, 'DOCTOR', 'd2@x.ph');
  const p = (await a.post('/api/patients', { lastName: 'Cruz', firstName: 'Ana', birthdate: '1990-05-17', mobile: '09171234567' }, nurse.token)).b;
  const d = (await a.post(`/api/patients/${p.id}/documents`, { title: 'CBC', file: { name: 'a.pdf', mime: 'application/pdf', dataBase64: pdf } }, nurse.token)).b;
  assert.equal((await a.get(`/api/documents/${d.id}/file`, foreign.token)).s, 404); assert.equal((await a.post(`/api/documents/${d.id}/share`, {}, foreign.token)).s, 404); assert.equal((await a.post(`/api/documents/${d.id}/release`, {}, foreign.token)).s, 404);
  assert.equal((await a.get(`/api/documents/${d.id}/file`, nurse.token)).s, 200);
  const lonely = await k.mkUser('DOCTOR', 'No Profile', 'np@x.ph'); k.core.db.appointments.push({ id: 'AP1', tenantId: 1, providerId: 'D1', start: k.engine.now().toISOString(), date: '2026-12-01', status: 'BOOKED' });
  assert.equal((await a.get('/api/appointments', lonely.token)).b.appointments.length, 0); k.close();
});

test('share link: the code opens the document once, and a new code cannot be asked for within 30 seconds', async () => {
  const k = await boot(); const a = k.api; const nurse = await k.mkUser('NURSE', 'N', 'n@x.ph');
  const p = (await a.post('/api/patients', { lastName: 'Cruz', firstName: 'Ana', birthdate: '1990-05-17', mobile: '09171234567' }, nurse.token)).b;
  const d = (await a.post(`/api/patients/${p.id}/documents`, { title: 'CBC', file: { name: 'a.pdf', mime: 'application/pdf', dataBase64: pdf } }, nurse.token)).b; const tk = (await a.post(`/api/documents/${d.id}/share`, {}, nurse.token)).b.token;
  const o = (await a.post(`/api/public/doc/${tk}/otp`, {})).b; assert.ok(o.devCode); assert.equal((await a.post(`/api/public/doc/${tk}/otp`, {})).s, 429, 'asked again at once');
  assert.equal((await a.post(`/api/public/doc/${tk}`, { otp: o.devCode, birthdate: '1990-05-17' })).s, 200);
  assert.equal((await a.post(`/api/public/doc/${tk}`, { otp: o.devCode, birthdate: '1990-05-17' })).s, 403, 'the code was used up');
  k.tick(1); const o2 = await a.post(`/api/public/doc/${tk}/otp`, {}); assert.equal(o2.s, 200); k.close();
});

test('billing: supervisor approval locks after 5 failures; secretary needs the billing permission; LOA valid through its last day; Z-report date checked', async () => {
  const k = await boot(); const a = k.api; const cashier = await k.mkUser('CASHIER', 'C', 'c@x.ph'); const boss = await k.mkUser('CLINIC_ADMIN', 'B', 'b@x.ph'); const sec = await k.mkUser('SECRETARY', 'S', 's@x.ph');
  const pr = (await a.post('/api/billing/prices', { code: 'CON', name: 'Consult', price: 500 }, boss.token)).b.id; const bill = (await a.post('/api/bills', { patientName: 'Ana' }, cashier.token)).b; await a.post(`/api/bills/${bill.id}/items`, { priceId: pr, qty: 1 }, cashier.token);
  assert.equal((await a.post('/api/bills', { patientName: 'x' }, sec.token)).s, 403, 'a secretary with no billing permission'); assert.equal((await a.get(`/api/bills/${bill.id}`, sec.token)).s, 403);
  const bad = () => a.post(`/api/bills/${bill.id}/void`, { reason: 'x', approverUserId: boss.id, approverPassword: 'wrong' }, cashier.token);
  for (let i = 0; i < 5; i++) assert.equal((await bad()).s, 403); assert.equal((await bad()).s, 429);
  assert.equal((await a.post(`/api/bills/${bill.id}/void`, { reason: 'x', approverUserId: boss.id, approverPassword: 'Passw0rd!x' }, cashier.token)).s, 429, 'even the right password is refused while locked');
  k.tick(6); const bill2 = (await a.post('/api/bills', { patientName: 'Ben' }, cashier.token)).b; await a.post(`/api/bills/${bill2.id}/items`, { priceId: pr, qty: 1 }, cashier.token);
  const today = k.engine.now().toISOString().slice(0, 10); assert.equal((await a.post(`/api/bills/${bill2.id}/hmo`, { company: 'M', loaNumber: 'L', validUntil: today, coverage: 100 }, cashier.token)).s, 200, 'valid through the end of its last day');
  assert.equal((await a.post(`/api/bills/${bill2.id}/hmo`, { company: 'M', loaNumber: 'L', validUntil: '2020-01-01', coverage: 100 }, cashier.token)).s, 400);
  assert.equal((await a.get('/api/cashier/z-report?date=yesterday', cashier.token)).s, 400); k.close();
});

test('admin: voice settings accept only known keys; a plan change is all or nothing; tenant active must be explicit', async () => {
  const k = await boot(); const a = k.api; const boss = await k.mkUser('CLINIC_ADMIN', 'B', 'b@x.ph'); k.core.createUser({ name: 'Plat', email: 'plat@x.ph', role: 'PLATFORM_ADMIN', password: 'Passw0rd!x', tenantId: 1 }); const plat = await k.login('plat@x.ph', 'Passw0rd!x');
  assert.equal((await a.put('/api/settings/voice/org', { speed: 1, evil: '<script>' }, boss.token)).s, 400); assert.equal((await a.put('/api/settings/voice/org', { speed: 1.1 }, boss.token)).s, 200);
  const before = (await a.get('/api/platform/plans', plat)).b.plans.find(p => p.code === 'STARTER').priceCents; assert.equal(before, null);
  assert.equal((await a.put('/api/platform/plans/STARTER', { price: 999, trialDays: 500 }, plat)).s, 400); assert.equal((await a.get('/api/platform/plans', plat)).b.plans.find(p => p.code === 'STARTER').priceCents, null, 'the bad request changed nothing');
  assert.equal((await a.put('/api/platform/plans/STARTER', { published: true }, plat)).s, 400, 'no price yet'); assert.equal((await a.put('/api/platform/plans/STARTER', { price: 999, published: true }, plat)).s, 200);
  assert.equal((await a.post('/api/platform/tenants/1/active', {}, plat)).s, 400); assert.equal(k.core.db.tenants[0].active, true); k.close();
});

test('production: no webhook secret means every webhook is refused; no mock checkout', async () => {
  const k = await boot(); const prev = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
  try { const r = await fetch(k.base + '/api/webhooks/paymongo', { method: 'POST', headers: { 'content-type': 'application/json', 'paymongo-signature': 't=1,te=abc,li=' }, body: '{}' }); assert.equal(r.status, 401);
    await assert.rejects(k.core.gateway.createCheckout({ amountCents: 100, description: 'x', reference: 'r' }), /not set up/); } finally { process.env.NODE_ENV = prev; k.close(); }
});
