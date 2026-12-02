import test from 'node:test';
import assert from 'node:assert/strict';
import { post, ok } from './lib.mjs';

const mobile = () => '09' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');

// A deadlock between parallel OTP requests used to surface as a 500 now and then.
test('60 patients asking for a code at the same moment all succeed (no deadlock)', async () => {
  const rs = await Promise.all(Array.from({ length: 60 }, () => post('/api/auth/otp/request', { mobile: mobile() })));
  assert.deepEqual([...new Set(rs.map(r => r.status))], [200], JSON.stringify(rs.filter(r => r.status !== 200).map(r => r.text).slice(0, 3)));
});

test('60 parallel sign-ups (request then verify) all succeed and create 60 different patients', async () => {
  const rs = await Promise.all(Array.from({ length: 60 }, async () => {
    const m = mobile(); const r = await post('/api/auth/otp/request', { mobile: m }); if (r.status !== 200) return r;
    return post('/api/auth/otp/verify', { mobile: m, code: r.body.devCode, name: 'Parallel' });
  }));
  assert.deepEqual([...new Set(rs.map(r => r.status))], [200], JSON.stringify(rs.filter(r => r.status !== 200).map(r => r.text).slice(0, 3)));
  assert.equal(new Set(rs.map(r => r.body.user.id)).size, 60);
});

test('two requests for the same number at once: one sends, one is told to wait (never a 500)', async () => {
  const m = mobile(); const rs = await Promise.all([post('/api/auth/otp/request', { mobile: m }), post('/api/auth/otp/request', { mobile: m }), post('/api/auth/otp/request', { mobile: m })]);
  assert.ok(rs.every(r => r.status === 200 || r.status === 429), JSON.stringify(rs.map(r => r.status))); assert.ok(rs.some(r => r.status === 200));
  ok(await post('/api/auth/otp/verify', { mobile: m, code: rs.find(r => r.status === 200).body.devCode, name: 'X' }));
});
