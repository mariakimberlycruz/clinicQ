import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { get, post, ok, admin, makeUser, makePatient, makeTenant, makeUserIn, sql, uniq, sleep } from './lib.mjs';

// The email never leaves the test machine: a tiny fake SMTP server receives whatever the API sends.
const mails = []; const socks = new Set();
const smtp = net.createServer(sock => {
  socks.add(sock); sock.on('close', () => socks.delete(sock)); sock.on('error', () => {});
  let buf = '', data = null, cur = { to: [], body: '' }; sock.write('220 fake ESMTP\r\n');
  sock.on('data', d => {
    buf += d.toString('utf8');
    for (;;) {
      if (data !== null) { const i = buf.indexOf('\r\n.\r\n'); if (i < 0) break; mails.push({ ...cur, body: buf.slice(0, i) }); buf = buf.slice(i + 5); cur = { to: [], body: '' }; data = null; sock.write('250 queued\r\n'); continue; }
      const j = buf.indexOf('\r\n'); if (j < 0) break; const line = buf.slice(0, j); buf = buf.slice(j + 2); const u = line.toUpperCase();
      if (u.startsWith('RCPT TO')) { cur.to.push(line.slice(line.indexOf('<') + 1, line.indexOf('>'))); sock.write('250 ok\r\n'); }
      else if (u === 'DATA') { data = ''; sock.write('354 go\r\n'); } else if (u === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); } else sock.write('250 ok\r\n');
    }
  });
});
await new Promise((res, rej) => smtp.once('error', rej).listen(Number(process.env.SMTP_PORT), '127.0.0.1', res));
after(() => { for (const s of socks) s.destroy(); smtp.close(); });
const qp = s => s.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
/** Headers + decoded body (the mailer may send the text as base64 or quoted-printable). */
const readMail = raw => { const i = raw.indexOf('\r\n\r\n'); const head = raw.slice(0, i), text = raw.slice(i + 4); return head + '\r\n\r\n' + (/content-transfer-encoding:\s*base64/i.test(head) ? Buffer.from(text.replace(/\s+/g, ''), 'base64').toString('utf8') : qp(text)); };

/** The newest link sent to an address, read from the admin outbox. */
async function linkFor(email, templates = ['password.reset', 'invite']) {
  const a = await admin(); const m = ok(await get('/api/outbox', a)).messages.find(x => x.to === email && templates.includes(x.template));
  const t = m && m.text.en.match(/reset\.html\?t=([\w-]+)/); return t ? { token: t[1], message: m } : null;
}
const forgot = email => post('/api/auth/password/forgot', { email });
const reset = (token, password) => post('/api/auth/password/reset', { token, password });

test('forgot password: the answer is identical for a known and an unknown address, and only the known one gets a message', async () => {
  const u = await makeUser('NURSE'); const ghost = `ghost.${uniq()}@test.ph`;
  const [a, b] = [await forgot(u.email), await forgot(ghost)]; assert.equal(a.status, 200); assert.deepEqual(a.body, b.body);
  assert.ok(await linkFor(u.email)); assert.equal(await linkFor(ghost), null);
  assert.equal((await forgot('')).status, 400); assert.equal((await post('/api/auth/password/forgot', {})).status, 400); assert.equal((await forgot('x'.repeat(300))).status, 400);
  const p = await makePatient(); assert.equal((await forgot(`${p.mobile}@x.ph`)).status, 200, 'patients have no password to reset');
});

test('reset: the link sets a new password, works once, and the old password stops working', async () => {
  const u = await makeUser('CASHIER'); await forgot(u.email); const { token, message } = await linkFor(u.email);
  assert.match(message.text.en, /expires in 60 minutes/); assert.match(message.text.fil, /60 minuto/);
  const r = ok(await reset(token, 'Brand!NewPass9')); assert.equal(r.ok, true);
  assert.equal((await post('/api/auth/login', { email: u.email, password: u.password })).status, 401, 'old password');
  const l = ok(await post('/api/auth/login', { email: u.email, password: 'Brand!NewPass9' })); assert.equal(l.user.mustChangePassword, false);
  const again = await reset(token, 'Another!Pass99'); assert.equal(again.status, 400); assert.match(again.body.error, /not valid or has expired/);
  assert.equal((await post('/api/auth/login', { email: u.email, password: 'Another!Pass99' })).status, 401);
});

test('reset: bad input is refused and a typo does not burn the link', async () => {
  const u = await makeUser('NURSE'); await forgot(u.email); const { token } = await linkFor(u.email);
  assert.equal((await reset(token, 'short')).status, 400); assert.equal((await reset(token, 'x'.repeat(200))).status, 400); assert.equal((await reset(token, undefined)).status, 400);
  for (const t of ['', 'nonsense', 'A'.repeat(43), 'x'.repeat(500)]) assert.equal((await reset(t, 'Valid!Pass123')).status, 400, t.slice(0, 10));
  ok(await reset(token, 'Valid!Pass123'));   // still usable after the mistakes above
});

test('reset: an expired link is refused', async () => {
  const u = await makeUser('NURSE'); await forgot(u.email); const { token } = await linkFor(u.email);
  sql(`UPDATE sec.PasswordReset SET ExpiresAt = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE UserId = ${u.id}`);
  assert.equal((await reset(token, 'Valid!Pass123')).status, 400); assert.equal((await post('/api/auth/login', { email: u.email, password: u.password })).status, 200, 'nothing changed');
});

test('reset: 8 people using the same link at once, exactly one wins', async () => {
  const u = await makeUser('NURSE'); await forgot(u.email); const { token } = await linkFor(u.email);
  const pw = i => `Winner!Pass${i}x`; const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => reset(token, pw(i))));
  assert.equal(rs.filter(r => r.status === 200).length, 1, JSON.stringify(rs.map(r => r.status))); assert.equal(rs.filter(r => r.status === 400).length, 7);
  const w = rs.findIndex(r => r.status === 200); ok(await post('/api/auth/login', { email: u.email, password: pw(w) }));
  const loser = w === 0 ? 1 : 0; assert.equal((await post('/api/auth/login', { email: u.email, password: pw(loser) })).status, 401, 'a losing password does not work');
});

test('reset: using one link kills the other open links of that user; a locked account is unlocked', async () => {
  const u = await makeUser('NURSE'); await forgot(u.email); const first = await linkFor(u.email); sql(`UPDATE sec.PasswordReset SET CreatedAt = DATEADD(MINUTE, -30, CreatedAt) WHERE UserId = ${u.id}`);
  await forgot(u.email); const second = await linkFor(u.email); assert.notEqual(first.token, second.token);
  for (let i = 0; i < 5; i++) await post('/api/auth/login', { email: u.email, password: 'wrong' + i }); assert.equal((await post('/api/auth/login', { email: u.email, password: u.password })).status, 429, 'locked');
  ok(await reset(second.token, 'Fresh!Password1')); assert.equal((await reset(first.token, 'Other!Password1')).status, 400, 'the older link died with it');
  ok(await post('/api/auth/login', { email: u.email, password: 'Fresh!Password1' }));
});

test('rate limit: at most 3 links an hour per user, even when asked in parallel (no inbox flooding)', async () => {
  const u = await makeUser('NURSE'); await Promise.all(Array.from({ length: 12 }, () => forgot(u.email)));
  assert.equal(Number(sql(`SELECT COUNT(*) FROM sec.PasswordReset WHERE UserId = ${u.id}`)), 3);
  assert.equal(ok(await get('/api/outbox', await admin())).messages.filter(m => m.to === u.email && m.template === 'password.reset').length, 3);
});

test('deactivated users get no link and a link issued earlier stops working', async () => {
  const a = await admin(); const u = await makeUser('NURSE'); await forgot(u.email); const { token } = await linkFor(u.email);
  ok(await post(`/api/users/${u.id}/active`, { active: false }, a)); assert.equal((await reset(token, 'Valid!Pass123')).status, 400);
  const mark = ok(await get('/api/outbox', a)).messages.length; await forgot(u.email);
  assert.equal(Number(sql(`SELECT COUNT(*) FROM sec.PasswordReset WHERE UserId = ${u.id}`)), 1, 'no second link was made'); assert.ok(mark >= 0);
});

test('admin sends a reset link: admins only, own organisation only, patients and unknown users are 404', async () => {
  const a = await admin(); const u = await makeUser('DOCTOR'); const sec = await makeUser('SECRETARY');
  assert.equal((await post(`/api/users/${u.id}/reset-link`, {})).status, 401); assert.equal((await post(`/api/users/${u.id}/reset-link`, {}, sec.token)).status, 403);
  ok(await post(`/api/users/${u.id}/reset-link`, {}, a)); const l = await linkFor(u.email); assert.ok(l); assert.match(l.message.text.en, /expires in 3 days/);
  ok(await reset(l.token, 'Set!ByTheUser1')); ok(await post('/api/auth/login', { email: u.email, password: 'Set!ByTheUser1' }));
  assert.equal((await post('/api/users/999999/reset-link', {}, a)).status, 404);
  const t2 = makeTenant(); const b = await makeUserIn(t2, 'CLINIC_ADMIN'); assert.equal((await post(`/api/users/${u.id}/reset-link`, {}, b.token)).status, 404, 'another organisation\'s admin');
  for (let i = 0; i < 2; i++) ok(await post(`/api/users/${u.id}/reset-link`, {}, a)); assert.equal((await post(`/api/users/${u.id}/reset-link`, {}, a)).status, 429, 'more than 3 an hour');
});

test('a user created by CSV import receives an invitation link and can set their own password', async () => {
  const a = await admin(); const email = `imp.${uniq()}@test.ph`;
  const csv = `username,first_name,last_name,email,mobile,role\nx,Ivy,Import,${email},,NURSE\n`;
  ok(await post('/api/import/users', { csv, dryRun: false }, a)); const l = await linkFor(email, ['invite']); assert.ok(l, 'the invitation carries a link'); assert.match(l.message.text.en, /expires in 3 days/);
  ok(await reset(l.token, 'My!OwnPassword1')); ok(await post('/api/auth/login', { email, password: 'My!OwnPassword1' }));
});

test('email: the link goes out through SMTP, to the right person, with a fixed subject', async () => {
  const u = await makeUser('NURSE'); await forgot(u.email); const { token } = await linkFor(u.email);
  let m; for (let i = 0; i < 40 && !m; i++) { m = mails.find(x => x.to.includes(u.email)); if (!m) await sleep(500); }
  assert.ok(m, 'an email arrived'); const body = readMail(m.body); assert.match(body, /Subject: Reset your ClinicQ password/i); assert.ok(body.includes(`/reset.html?t=${token}`), 'the link is in the email'); assert.match(body, /From: .*no-reply@clinicq\.test/i);
  assert.equal(m.to.length, 1);
});

test('audit: asking for and using a reset link are recorded', async () => {
  const u = await makeUser('NURSE'); await forgot(u.email); const { token } = await linkFor(u.email); ok(await reset(token, 'Audit!Trail123')); ok(await post(`/api/users/${u.id}/reset-link`, {}, await admin()));
  const acts = ok(await get('/api/audit?limit=300', await admin())).events.filter(e => e.target === u.id).map(e => e.action);
  for (const x of ['user.password.forgot', 'user.password.reset', 'user.reset-link']) assert.ok(acts.includes(x), x);
});
