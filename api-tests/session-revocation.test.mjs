import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, ok, admin, makeUser, makePatient, login, sleep } from './lib.mjs';

// Tokens carry their issue time in whole seconds, so a change made in the same second as a login cannot tell them apart: wait a moment before changing.
const settle = () => sleep(1100);

test('an admin deactivating a user ends their session at once; signing in again is blocked until reactivated, and old tokens stay dead', async () => {
  const a = await admin(); const u = await makeUser('NURSE'); await settle();
  assert.equal(ok(await get('/api/me', u.token)).role, 'NURSE');
  ok(await post(`/api/users/${u.id}/active`, { active: false }, a)); assert.equal((await get('/api/me', u.token)).status, 401, 'the token stops working immediately');
  ok(await post(`/api/users/${u.id}/active`, { active: true }, a)); assert.equal((await get('/api/me', u.token)).status, 401, 'reactivating does not bring the old session back');
  assert.equal(ok(await get('/api/me', await login(u.email, u.password))).role, 'NURSE');
});

test('a password set by an admin, reset by link, or changed by the user ends every earlier session', async () => {
  const a = await admin(); const u = await makeUser('CASHIER'); await settle();
  ok(await post(`/api/users/${u.id}/password`, { password: 'AdminSet!Pass1' }, a)); assert.equal((await get('/api/me', u.token)).status, 401);
  const t2 = await login(u.email, 'AdminSet!Pass1'); assert.equal((await get('/api/me', t2)).status, 200); await settle();
  ok(await post('/api/me/password', { current: 'AdminSet!Pass1', new: 'SelfChanged!Pass1' }, t2)); assert.equal((await get('/api/me', t2)).status, 401, 'changing your own password signs you out everywhere');
  const t3 = await login(u.email, 'SelfChanged!Pass1'); await settle();
  ok(await post('/api/auth/password/forgot', { email: u.email })); const m = ok(await get('/api/outbox', a)).messages.find(x => x.to === u.email && x.template === 'password.reset'); const token = m.text.en.match(/t=([\w-]+)/)[1];
  ok(await post('/api/auth/password/reset', { token, password: 'ByLink!Pass12' })); assert.equal((await get('/api/me', t3)).status, 401, 'a reset by link ends the old sessions too');
  assert.equal((await get('/api/me', await login(u.email, 'ByLink!Pass12'))).status, 200);
});

test('a stale token does not break public pages: they simply see an anonymous visitor; protected routes answer 401', async () => {
  const a = await admin(); const u = await makeUser('NURSE'); await settle(); ok(await post(`/api/users/${u.id}/active`, { active: false }, a));
  assert.equal((await get('/api/config', u.token)).status, 200); assert.equal((await get('/api/board', u.token)).status, 200);
  assert.equal((await get('/api/users', u.token)).status, 401); assert.equal((await post('/api/servicepoints/1/call-next', {}, u.token)).status, 401);
});

test('other people\'s sessions are not touched, and a patient\'s session survives a staff change', async () => {
  const a = await admin(); const u = await makeUser('NURSE'); const other = await makeUser('NURSE'); const p = await makePatient(); await settle();
  ok(await post(`/api/users/${u.id}/password`, { password: 'AdminSet!Pass1' }, a));
  assert.equal((await get('/api/me', other.token)).status, 200); assert.equal((await get('/api/me', p.token)).status, 200); assert.equal((await get('/api/me', a)).status, 200);
});
