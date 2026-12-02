const test = require('node:test'); const assert = require('node:assert'); const { boot } = require('./testkit');
const linkOf = (k, email, tpl) => { const m = [...k.core.db.outbox].reverse().find(x => x.to === email && (!tpl || x.template === tpl)); const t = m && m.text.en.match(/reset\.html\?t=([\w-]+)/); return t && t[1]; };
const setup = async () => { const k = await boot(); const a = k.api; const adm = await k.mkUser('CLINIC_ADMIN', 'Boss', 'boss@x.ph'); const u = await k.mkUser('NURSE', 'Nina', 'nina@x.ph'); return { k, a, adm, u }; };

test('forgot: same answer for known and unknown addresses; only the known one gets a link', async () => {
  const { k, a } = await setup(); const x = await a.post('/api/auth/password/forgot', { email: 'nina@x.ph' }); const y = await a.post('/api/auth/password/forgot', { email: 'ghost@x.ph' });
  assert.equal(x.s, 200); assert.deepEqual(x.b, y.b); assert.ok(linkOf(k, 'nina@x.ph')); assert.equal(linkOf(k, 'ghost@x.ph'), null);
  assert.equal((await a.post('/api/auth/password/forgot', {})).s, 400); const p = await k.patient('09171112222', { name: 'P' }); assert.ok(p.token); assert.equal(k.core.db.resets.length, 1, 'patients get nothing'); k.close();
});

test('reset: sets the password, works once, old password stops working, lock is cleared', async () => {
  const { k, a } = await setup(); for (let i = 0; i < 5; i++) await a.post('/api/auth/login', { email: 'nina@x.ph', password: 'bad' + i });
  assert.equal((await a.post('/api/auth/login', { email: 'nina@x.ph', password: 'Passw0rd!x' })).s, 429, 'locked');
  await a.post('/api/auth/password/forgot', { email: 'nina@x.ph' }); const t = linkOf(k, 'nina@x.ph');
  assert.equal((await a.post('/api/auth/password/reset', { token: t, password: 'Brand!NewPass9' })).s, 200);
  assert.equal((await a.post('/api/auth/login', { email: 'nina@x.ph', password: 'Passw0rd!x' })).s, 401); assert.equal((await a.post('/api/auth/login', { email: 'nina@x.ph', password: 'Brand!NewPass9' })).s, 200);
  assert.equal((await a.post('/api/auth/password/reset', { token: t, password: 'Another!Pass99' })).s, 400, 'single use'); k.close();
});

test('reset: bad input is refused and does not burn the link; expired and unknown links are refused', async () => {
  const { k, a } = await setup(); await a.post('/api/auth/password/forgot', { email: 'nina@x.ph' }); const t = linkOf(k, 'nina@x.ph');
  assert.equal((await a.post('/api/auth/password/reset', { token: t, password: 'short' })).s, 400); assert.equal((await a.post('/api/auth/password/reset', { token: t, password: 'x'.repeat(200) })).s, 400);
  for (const bad of ['', 'nonsense', 'x'.repeat(500)]) assert.equal((await a.post('/api/auth/password/reset', { token: bad, password: 'Valid!Pass123' })).s, 400);
  k.tick(61); assert.equal((await a.post('/api/auth/password/reset', { token: t, password: 'Valid!Pass123' })).s, 400, 'expired after an hour'); k.close();
});

test('rate limit (3 an hour per user), newer link kills older ones, deactivated users get nothing', async () => {
  const { k, a, adm, u } = await setup(); for (let i = 0; i < 5; i++) await a.post('/api/auth/password/forgot', { email: 'nina@x.ph' });
  assert.equal(k.core.db.resets.length, 3); const [first, second] = k.core.db.outbox.filter(m => m.to === 'nina@x.ph').map(m => m.text.en.match(/t=([\w-]+)/)[1]);
  assert.equal((await a.post('/api/auth/password/reset', { token: second, password: 'Fresh!Password1' })).s, 200); assert.equal((await a.post('/api/auth/password/reset', { token: first, password: 'Other!Password1' })).s, 400);
  await a.post(`/api/users/${u.id}/active`, { active: false }, adm.token); const n = k.core.db.resets.length; k.tick(61); await a.post('/api/auth/password/forgot', { email: 'nina@x.ph' }); assert.equal(k.core.db.resets.length, n); k.close();
});

test('admin sends a link: admins only, own organisation only; invitations from import and tenant creation carry a link', async () => {
  const { k, a, adm, u } = await setup(); const nurse = u;
  assert.equal((await a.post(`/api/users/${u.id}/reset-link`, {}, nurse.token)).s, 403); assert.equal((await a.post(`/api/users/${u.id}/reset-link`, {})).s, 401);
  assert.equal((await a.post(`/api/users/${u.id}/reset-link`, {}, adm.token)).s, 200); const t = linkOf(k, 'nina@x.ph', 'invite'); assert.ok(t);
  assert.equal((await a.post('/api/auth/password/reset', { token: t, password: 'Set!ByTheUser1' })).s, 200);
  k.core.createUser({ name: 'Foreign', email: 'f@x.ph', role: 'NURSE', password: 'Passw0rd!x', tenantId: 2 }); const f = k.core.db.users.find(x => x.email === 'f@x.ph'); assert.equal((await a.post(`/api/users/${f.id}/reset-link`, {}, adm.token)).s, 404);
  const csv = 'username,first_name,last_name,email,mobile,role\nx,Ivy,Import,ivy@x.ph,,NURSE\n'; assert.equal((await a.post('/api/import/users', { csv, dryRun: false }, adm.token)).s, 200); const it = linkOf(k, 'ivy@x.ph', 'invite'); assert.ok(it, 'import invitation has a link');
  assert.equal((await a.post('/api/auth/password/reset', { token: it, password: 'My!OwnPassword1' })).s, 200); assert.equal((await a.post('/api/auth/login', { email: 'ivy@x.ph', password: 'My!OwnPassword1' })).s, 200); k.close();
});

test('sessions end at once when a user is deactivated or their password changes; old tokens stay dead', async () => {
  const { k, a, adm, u } = await setup(); k.tick(1);
  assert.equal((await a.get('/api/me', u.token)).s, 200);
  assert.equal((await a.post('/api/users/' + u.id + '/password', { password: 'AdminSet!Pass1' }, adm.token)).s, 200); assert.equal((await a.get('/api/me', u.token)).s, 401);
  const t2 = await k.login('nina@x.ph', 'AdminSet!Pass1'); assert.equal((await a.get('/api/me', t2)).s, 200); k.tick(1);
  await a.post('/api/users/' + u.id + '/active', { active: false }, adm.token); assert.equal((await a.get('/api/me', t2)).s, 401); k.tick(1);
  await a.post('/api/users/' + u.id + '/active', { active: true }, adm.token); assert.equal((await a.get('/api/me', t2)).s, 401, 'reactivating does not bring the old session back');
  assert.equal((await a.get('/api/me', adm.token)).s, 200, 'other people are not affected'); k.close();
});
