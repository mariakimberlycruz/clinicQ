const test = require('node:test'); const assert = require('node:assert'); const { boot } = require('./testkit');
const csv = rows => rows.map(r => r.map(x => /[,"\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x).join(',')).join('\n');
test('patients import: dry run reports every problem; commit skips errors on request; undo', async () => {
  const k = await boot(); const a = k.api; const H = ['external_mrn', 'first_name', 'last_name', 'birthdate', 'sex', 'mobile', 'priority_class', 'senior_or_pwd_id'];
  const file = csv([H, ['M1', 'Rosa', 'Dela Cruz', '1948-03-12', 'F', '0917 555 0142', 'SENIOR', 'SC-1'], ['M2', 'Jun', 'Reyes', '1990-13-45', 'M', '0917555014', '', ''], ['M3', 'Liza', 'Moreno', '1985-02-02', 'F', '09175550143', 'SENIOR', ''], ['M4', 'Rosa', 'Dela Cruz', '1948-03-12', 'F', '09175550142', '', ''], ['M5', 'Ben', 'Lim', '2001-01-01', 'M', '09175550144', 'NONE', '']]);
  const dry = (await a.post('/api/import/patients', { csv: file }, 'dev')).b; assert.equal(dry.dryRun, true); assert.deepEqual([dry.summary.ok, dry.summary.errors, dry.summary.duplicates], [2, 2, 1]);
  assert.match(dry.rows.find(r => r.row === 3).messages.join(), /birthdate/); assert.match(dry.rows.find(r => r.row === 4).messages.join(), /senior_or_pwd_id/); assert.match(dry.rows.find(r => r.row === 5).messages.join(), /duplicate patient in this file/);
  assert.equal((await a.post('/api/import/patients', { csv: file, dryRun: false }, 'dev')).s, 422); assert.equal(k.core.db.patients.length, 0);                    // nothing imported until errors are dealt with
  const done = (await a.post('/api/import/patients', { csv: file, dryRun: false, skipErrors: true }, 'dev')).b; assert.equal(done.created, 2); assert.equal(k.core.db.patients.length, 2);
  assert.equal((await a.post('/api/import/patients', { csv: file, dryRun: false, skipErrors: true }, 'dev')).b.created, 0);                                         // re-import = all duplicates
  assert.equal((await a.post('/api/import/patients', { csv: 'a,b\n1,2' }, 'dev')).s, 400); assert.equal((await a.post('/api/import/widgets', { csv: 'x' }, 'dev')).s, 404);
  assert.equal((await a.post(`/api/import/batches/${done.batchId}/undo`, {}, 'dev')).b.removed, 2); assert.equal(k.core.db.patients.length, 0); assert.equal((await a.post(`/api/import/batches/${done.batchId}/undo`, {}, 'dev')).s, 409); k.close();
});
test('users and rooms import map codes; doctors need PRC; undo keeps rooms already used', async () => {
  const k = await boot(); const a = k.api; const br = (await a.post('/api/org/branches', { name: 'Makati', code: 'mkt' }, 'dev')).b; await a.post('/api/org/clinics', { name: 'Cardio', branchId: br.id, code: 'CARD' }, 'dev');
  const u = csv([['username', 'first_name', 'last_name', 'email', 'mobile', 'role', 'doctor_prc_no'], ['a', 'Ana', 'Reyes', 'ana@x.ph', '09171234567', 'DOCTOR', '0123456'], ['b', 'Bo', 'Lee', 'bo@x.ph', '', 'DOCTOR', ''], ['c', 'Cy', 'Tan', 'cy@x.ph', '', 'FRONT_DESK', ''], ['d', 'Di', 'Uy', 'bad-email', '', 'WIZARD', '']]);
  const r = (await a.post('/api/import/users', { csv: u, dryRun: false, skipErrors: true }, 'dev')).b; assert.equal(r.created, 2); assert.equal(k.core.db.users.find(x => x.email === 'cy@x.ph').role, 'SECRETARY'); assert.equal(k.core.db.providers.length, 1); assert.ok(k.core.db.users.find(x => x.email === 'ana@x.ph').mustChangePassword);
  assert.equal(r.rows.length, 2); assert.ok(!JSON.stringify(r).includes('Passw'));                                                                                   // temp passwords never returned
  const rm = csv([['branch_code', 'clinic_code', 'room_code', 'display_name', 'spoken_name_en', 'services'], ['MKT', 'CARD', 'RM1', 'Rm 1', 'Room one', 'CON;LAB'], ['XXX', '', 'RM2', 'Rm 2', '', 'CON'], ['MKT', 'NOPE', 'RM3', 'Rm 3', '', 'CON'], ['MKT', '', 'RM4', 'Rm 4', '', 'ZZZ']]);
  const dry = (await a.post('/api/import/rooms', { csv: rm }, 'dev')).b; assert.equal(dry.summary.ok, 1); assert.equal(dry.summary.errors, 3);
  const c = (await a.post('/api/import/rooms', { csv: rm, dryRun: false, skipErrors: true }, 'dev')).b; const pid = k.core.db.rooms.find(x => x.code === 'MKT|RM1').pointId; assert.deepEqual(k.engine.points.get(pid).serves, [1, 2]);
  k.engine.issue({ serviceId: 1 }); k.engine.callNext(pid); assert.equal((await a.post(`/api/import/batches/${c.batchId}/undo`, {}, 'dev')).b.keptBecauseInUse, 1); k.close();
});
test('reports summarize waits, volumes, revenue', async () => {
  const k = await boot(); const e = k.engine; const t1 = e.issue({ serviceId: 1 }); k.tick(10); e.issue({ serviceId: 1, priorityClass: 'PWD', channel: 'APP' }); e.callNext(1); k.tick(5); e.start(1); k.tick(8); e.complete(1);
  const r = (await k.api.get('/api/reports/summary?from=2026-12-01&to=2026-12-01', 'dev')).b; assert.equal(r.tickets.issued, 2); assert.equal(r.tickets.done, 1); assert.equal(r.tickets.byChannel.APP, 1); assert.equal(r.serviceMinutes.average, 8); assert.equal(r.waitMinutes.average, 10);
  assert.equal((await k.api.get('/api/reports/summary', k.core.db.users[0]?.token)).s, 401); k.close();
});
test('voice settings inherit org -> scope; validated; TV reads the merged result', async () => {
  const k = await boot(); const a = k.api; assert.equal((await a.get('/api/public/voice')).b.languages.length, 2);
  assert.equal((await a.put('/api/settings/voice/room:3', { languages: ['fil'], speed: 0.8, templates: { fil: 'Numero {no}, {room}.' } }, 'dev')).s, 200); const eff = (await a.get('/api/public/voice?scope=room:3')).b; assert.deepEqual(eff.languages, ['fil']); assert.equal(eff.speed, 0.8); assert.equal(eff.volume, 1); assert.equal(eff.templates.fil, 'Numero {no}, {room}.');
  assert.equal((await a.put('/api/settings/voice/org', { speed: 3 }, 'dev')).s, 400); assert.equal((await a.put('/api/settings/voice/org', { templates: { en: 'Hello' } }, 'dev')).s, 400); assert.equal((await a.put('/api/settings/voice/org', { languages: ['jp'] }, 'dev')).s, 400); assert.equal((await a.put('/api/settings/voice/bad scope', {}, 'dev')).s, 400);
  await a.del('/api/settings/voice/room:3', 'dev'); assert.equal((await a.get('/api/public/voice?scope=room:3')).b.languages.length, 2); assert.equal((await a.del('/api/settings/voice/org', 'dev')).s, 400); k.close();
});
test('platform: plans have no prices until set; Pilot is free; plan needs a price; tenant onboarding', async () => {
  const k = await boot(); const a = k.api; k.core.createUser({ name: 'Plat', email: 'plat@x.ph', role: 'PLATFORM_ADMIN', password: 'Passw0rd!x' }); const pa = { token: await k.login('plat@x.ph', 'Passw0rd!x') }; const ca = await k.mkUser('CLINIC_ADMIN', 'CA', 'ca@x.ph');
  assert.equal((await a.get('/api/platform/plans', ca.token)).s, 403); const pl = (await a.get('/api/platform/plans', pa.token)).b; assert.deepEqual(pl.pending, ['STARTER', 'PLUS', 'ENTERPRISE']); assert.equal(pl.plans[0].price, 0);
  assert.equal((await a.put('/api/platform/plans/PILOT', { price: 10 }, pa.token)).s, 400); assert.equal((await a.put('/api/platform/plans/STARTER', { published: true }, pa.token)).s, 400); assert.equal((await a.post('/api/platform/tenants/1/plan', { plan: 'PLUS' }, pa.token)).s, 400);
  const sub = (await a.get('/api/me/subscription', ca.token)).b; assert.equal(sub.noCharge, true); assert.equal(sub.invoices.length, 0);
  assert.equal((await a.put('/api/platform/plans/STARTER', { price: 1500, trialDays: 30 }, pa.token)).s, 200); assert.equal((await a.put('/api/platform/plans/STARTER', { published: true }, pa.token)).b.published, true); assert.equal((await a.post('/api/platform/tenants/1/plan', { plan: 'STARTER' }, pa.token)).b.plan, 'STARTER');
  const t = (await a.post('/api/platform/tenants', { name: 'New Org', adminEmail: 'o@new.ph', adminName: 'Owner' }, pa.token)); assert.equal(t.s, 201); assert.equal(t.b.tenant.plan, 'PILOT'); assert.ok(k.core.db.outbox.some(n => n.template === 'invite' && n.to === 'o@new.ph')); k.close();
});
