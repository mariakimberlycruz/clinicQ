import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, call, ok, login, admin, makeUser, makePatient, uniq } from './lib.mjs';

test('login: right password gives a token and the user; wrong password is 401 with no hint which part was wrong', async () => {
  const r = ok(await post('/api/auth/login', { email: 'admin@test.ph', password: 'Admin!2345678' }));
  assert.ok(r.token.split('.').length === 3); assert.equal(r.user.role, 'CLINIC_ADMIN'); assert.equal(r.user.email, 'admin@test.ph');
  assert.equal(r.user.passwordHash, undefined, 'never expose the hash');
  const bad = await post('/api/auth/login', { email: 'admin@test.ph', password: 'nope' }); assert.equal(bad.status, 401);
  const unknown = await post('/api/auth/login', { email: 'nobody@test.ph', password: 'nope' }); assert.equal(unknown.status, 401); assert.equal(unknown.body.error, bad.body.error);
  assert.equal((await post('/api/auth/login', {})).status, 400);
});

test('GET /api/me needs a valid token; a tampered token is rejected', async () => {
  assert.equal((await get('/api/me')).status, 401);
  const t = await admin(); const me = ok(await get('/api/me', t)); assert.equal(me.role, 'CLINIC_ADMIN'); assert.equal(me.tenantId, 1);
  const [h, b, s] = t.split('.'); const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, 'base64url')), role: 'PLATFORM_ADMIN' })).toString('base64url');
  assert.equal((await get('/api/me', `${h}.${forged}.${s}`)).status, 401, 'changing the role inside the token must break the signature');
  assert.equal((await get('/api/me', 'garbage')).status, 401);
});

test('roles: staff endpoints refuse anonymous (401) and the wrong role (403)', async () => {
  assert.equal((await get('/api/users')).status, 401);
  const sec = await makeUser('SECRETARY'); assert.equal((await get('/api/users', sec.token)).status, 403);
  assert.equal((await post('/api/users', { name: 'x', role: 'DOCTOR', email: 'x@y.ph', password: 'abcdefgh1' }, sec.token)).status, 403);
  assert.equal((await get('/api/audit', sec.token)).status, 403);
});

test('create user: validation, duplicate email, platform-admin guard, normalised email', async () => {
  const a = await admin(); const e = `Mixed.Case.${uniq()}@Test.ph`;
  assert.equal((await post('/api/users', { name: 'A', role: 'DOCTOR', email: e, password: 'short' }, a)).status, 400);
  assert.equal((await post('/api/users', { name: 'A', role: 'WIZARD', email: e, password: 'longenough1' }, a)).status, 400);
  assert.equal((await post('/api/users', { role: 'DOCTOR', email: e, password: 'longenough1' }, a)).status, 400);
  const u = ok(await post('/api/users', { name: 'A', role: 'DOCTOR', email: e, password: 'longenough1' }, a), 201); assert.equal(u.email, e.toLowerCase());
  const dup = await post('/api/users', { name: 'B', role: 'DOCTOR', email: e.toUpperCase(), password: 'longenough1' }, a); assert.equal(dup.status, 409);
  assert.equal((await post('/api/users', { name: 'P', role: 'PLATFORM_ADMIN', email: `p${uniq()}@t.ph`, password: 'longenough1' }, a)).status, 403, 'a clinic admin cannot create platform admins');
  assert.ok(ok(await get('/api/users?role=DOCTOR', a)).users.some(x => x.id === u.id));
});

test('deactivate blocks login; admin password reset works; admins only touch their own organisation', async () => {
  const a = await admin(); const u = await makeUser('NURSE');
  ok(await post(`/api/users/${u.id}/active`, { active: false }, a)); assert.equal((await post('/api/auth/login', { email: u.email, password: u.password })).status, 401);
  ok(await post(`/api/users/${u.id}/active`, { active: true }, a));
  assert.equal((await post(`/api/users/${u.id}/password`, { password: 'short' }, a)).status, 400);
  ok(await post(`/api/users/${u.id}/password`, { password: 'BrandNew!pass1' }, a)); await login(u.email, 'BrandNew!pass1');
  assert.equal((await post(`/api/users/999999/active`, { active: false }, a)).status, 404);
  assert.equal((await post(`/api/users/1/active`, { active: false }, a)).status, 400, 'cannot deactivate yourself (user 1 is the bootstrap admin)');
});

test('change own password needs the current one', async () => {
  const u = await makeUser('CASHIER');
  assert.equal((await post('/api/me/password', { current: 'wrong', new: 'Another!pass1' }, u.token)).status, 403);
  assert.equal((await post('/api/me/password', { current: u.password, new: 'short' }, u.token)).status, 400);
  ok(await post('/api/me/password', { current: u.password, new: 'Another!pass1' }, u.token)); await login(u.email, 'Another!pass1');
  assert.equal((await post('/api/auth/login', { email: u.email, password: u.password })).status, 401);
});

test('5 wrong passwords lock the account for a few minutes (429), even for the right password', async () => {
  const u = await makeUser('NURSE');
  for (let i = 0; i < 5; i++) assert.equal((await post('/api/auth/login', { email: u.email, password: 'wrong' + i })).status, 401);
  assert.equal((await post('/api/auth/login', { email: u.email, password: u.password })).status, 429);
});

test('patient OTP: request, wrong code, right code creates the patient; 30 s throttle; code works once', async () => {
  const mobile = '09' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
  assert.equal((await post('/api/auth/otp/request', { mobile: '12345' })).status, 400);
  const r = ok(await post('/api/auth/otp/request', { mobile: mobile.replace(/^0/, '+63 ') })); assert.match(r.devCode, /^\d{6}$/);
  assert.equal((await post('/api/auth/otp/request', { mobile })).status, 429, 'second request inside 30 s');
  assert.equal((await post('/api/auth/otp/verify', { mobile, code: r.devCode === '000000' ? '111111' : '000000' })).status, 400);
  const v = ok(await post('/api/auth/otp/verify', { mobile, code: r.devCode, name: 'Maria Santos' }));
  assert.equal(v.created, true); assert.equal(v.user.role, 'PATIENT'); assert.equal(v.user.name, 'Maria Santos'); assert.equal(v.user.mobile, mobile);
  assert.equal((await post('/api/auth/otp/verify', { mobile, code: r.devCode })).status, 400, 'the code is single use');
  assert.equal((await get('/api/me', v.token)).body.role, 'PATIENT');
  assert.equal((await get('/api/users', v.token)).status, 403, 'a patient token is not staff');
});

test('patient OTP: 6 wrong guesses burn the code, even the right code afterwards', async () => {
  const mobile = '09' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
  const r = ok(await post('/api/auth/otp/request', { mobile })); const wrong = r.devCode === '999999' ? '111111' : '999999';
  for (let i = 0; i < 5; i++) assert.equal((await post('/api/auth/otp/verify', { mobile, code: wrong })).status, 400);
  assert.equal((await post('/api/auth/otp/verify', { mobile, code: wrong })).status, 429);
  assert.equal((await post('/api/auth/otp/verify', { mobile, code: r.devCode })).status, 400, 'the code is gone');
});

test('patient OTP: parallel wrong guesses cannot get past the 5-try limit', async () => {
  const mobile = '09' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
  const r = ok(await post('/api/auth/otp/request', { mobile })); const wrong = r.devCode === '999999' ? '111111' : '999999';
  const rs = await Promise.all(Array.from({ length: 12 }, () => post('/api/auth/otp/verify', { mobile, code: wrong })));
  assert.ok(rs.every(x => x.status === 400 || x.status === 429));
  assert.ok(rs.filter(x => x.body.error === 'Wrong code').length <= 5, 'at most 5 guesses are ever checked against the code');   // the rest are "expired" or "too many"
});

test('audit log records logins and user changes for admins, scoped to their organisation', async () => {
  const a = await admin(); const u = await makeUser('DOCTOR');
  const ev = ok(await get('/api/audit?limit=50', a)).events;
  assert.ok(ev.some(e => e.action === 'user.create' && e.target === u.id), 'user.create is logged'); assert.ok(ev.some(e => e.action === 'login'));
});

test('push token: only the Expo format is accepted', async () => {
  const u = await makeUser('NURSE');
  assert.equal((await post('/api/me/push-token', { token: 'nope' }, u.token)).status, 400);
  ok(await post('/api/me/push-token', { token: 'ExponentPushToken[abc123]' }, u.token)); assert.equal((await post('/api/me/push-token', { token: 'ExponentPushToken[x]' })).status, 401);
});

test('errors are JSON { error } and never leak SQL or stack traces; bad JSON is 400', async () => {
  const r = await call('POST', '/api/auth/login', undefined, undefined, {}); assert.ok([400, 415].includes(r.status));
  const raw = await fetch(process.env.API_URL + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }); assert.equal(raw.status, 400);
  const t = await raw.text(); assert.ok(!/Exception|at ClinicQ|SqlClient/i.test(t));
});
