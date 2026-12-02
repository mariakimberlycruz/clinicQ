'use strict';
// Login, roles, patient mobile-OTP sign-up, user management, audit view.
const crypto = require('node:crypto');
module.exports = function install(core) {
  const { db, httpErr, ADMIN, STAFF } = core;
  db.resets = [];                                           // password reset / invitation links: only the SHA-256 of the token is kept
  const publicUser = u => core.pick(u, ['id', 'name', 'email', 'mobile', 'role', 'tenantId', 'active']);
  const tokenFor = u => core.sign({ sub: u.id, role: u.role, tid: u.tenantId, name: u.name });

  core.createUser = ({ name, email, mobile, role, password, tenantId = 1 }) => {
    if (!core.ROLES.includes(role)) throw httpErr(400, 'Unknown role');
    if (email && db.users.some(u => u.email === email.toLowerCase())) throw httpErr(409, 'Email already used');
    if (role !== 'PATIENT' && (!password || password.length < 8)) throw httpErr(400, 'Password must be at least 8 characters');
    const u = { id: core.id('U'), tenantId, name, email: email ? email.toLowerCase() : null, mobile: mobile || null, role, pw: password ? core.hashPw(password) : null, active: true, createdAt: core.nowIso() };
    db.users.push(u); return u;
  };

  core.route('POST', '/api/auth/login', {}, ({ body }) => {
    core.need(body, ['email', 'password']); const key = body.email.toLowerCase(); const f = db.loginFails.get(key) || { n: 0, until: 0 };
    if (f.until > core.now().getTime()) throw httpErr(429, 'Too many attempts. Try again in a few minutes.');
    const u = db.users.find(x => x.email === key && x.active && x.role !== 'PATIENT');
    if (!u || !core.checkPw(body.password, u.pw)) { f.n++; if (f.n >= 5) { f.until = core.now().getTime() + 5 * 60000; f.n = 0; } db.loginFails.set(key, f); throw httpErr(401, 'Wrong email or password'); }
    db.loginFails.delete(key); core.audit(u, 'login', u.id); return { token: tokenFor(u), user: publicUser(u) };
  });

  // Patients: mobile OTP. The code goes out by SMS (outbox); with devOtp it is also returned so you can test without a gateway.
  core.route('POST', '/api/auth/otp/request', {}, ({ body }) => {
    core.need(body, ['mobile']); const mobile = String(body.mobile).replace(/\s|-/g, ''); if (!/^(\+?63|0)9\d{9}$/.test(mobile)) throw httpErr(400, 'Enter a valid Philippine mobile number');
    const prev = db.otps.get(mobile); if (prev && prev.sentAt > core.now().getTime() - 30000) throw httpErr(429, 'Please wait 30 seconds before asking for a new code');
    const code = String(Math.floor(100000 + Math.random() * 900000));
    db.otps.set(mobile, { code, exp: core.now().getTime() + 5 * 60000, sentAt: core.now().getTime(), tries: 0 });
    core.notify('SMS', mobile, 'otp', { code }); return core.devOtp ? { sent: true, devCode: code } : { sent: true };
  });
  core.route('POST', '/api/auth/otp/verify', {}, ({ body }) => {
    core.need(body, ['mobile', 'code']); const mobile = String(body.mobile).replace(/\s|-/g, ''); const o = db.otps.get(mobile);
    if (!o || o.exp < core.now().getTime()) throw httpErr(400, 'Code expired. Ask for a new one.');
    if (++o.tries > 5) { db.otps.delete(mobile); throw httpErr(429, 'Too many wrong codes. Ask for a new one.'); }
    if (o.code !== String(body.code)) throw httpErr(400, 'Wrong code');
    db.otps.delete(mobile);
    let u = db.users.find(x => x.mobile === mobile && x.role === 'PATIENT'); let created = false;
    if (!u) { u = core.createUser({ name: body.name || 'Patient', mobile, role: 'PATIENT' }); created = true; core.audit(u, 'patient.signup', u.id); }
    const linked = core.linkPatientAccount ? core.linkPatientAccount(u, body) : { linked: 0 };
    return { token: tokenFor(u), user: publicUser(u), created, linked };
  });

  const adminOnly = { roles: ADMIN };
  core.route('GET', '/api/users', adminOnly, ({ user, query }) => ({ users: db.users.filter(u => u.tenantId === user.tenantId && (!query.role || u.role === query.role)).map(publicUser) }));
  core.route('POST', '/api/users', adminOnly, ({ user, body }) => {
    core.need(body, ['name', 'role']); if (body.role === 'PLATFORM_ADMIN' && user.role !== 'PLATFORM_ADMIN') throw httpErr(403, 'Only a platform admin can create platform admins');
    const u = core.createUser({ ...body, tenantId: user.tenantId }); core.audit(user, 'user.create', u.id, { role: u.role }); return [201, publicUser(u)];
  });
  core.route('POST', '/api/users/:id/active', adminOnly, ({ user, params, body }) => { const u = core.find(db.users.filter(x => x.tenantId === user.tenantId), params.id, 'User'); if (u.id === user.id && !body.active) throw httpErr(400, 'You cannot deactivate yourself'); u.active = !!body.active; u.tokensValidFrom = Math.floor(core.now().getTime() / 1000); core.audit(user, 'user.active', u.id, { active: u.active }); return publicUser(u); });
  core.route('POST', '/api/users/:id/password', adminOnly, ({ user, params, body }) => { const u = core.find(db.users.filter(x => x.tenantId === user.tenantId), params.id, 'User'); if (!body.password || body.password.length < 8) throw httpErr(400, 'Password must be at least 8 characters'); u.pw = core.hashPw(body.password); u.tokensValidFrom = Math.floor(core.now().getTime() / 1000); core.audit(user, 'user.password', u.id); return { ok: true }; });
  // ---- Password reset and invitation links: single use, expiring, hash stored, at most 3 an hour per user ----
  const sha = t => crypto.createHash('sha256').update(t).digest('hex');
  core.issueReset = (u, purpose, ttlMs, { limit = false } = {}) => {
    const now = core.now().getTime(); if (limit && db.resets.filter(r => r.userId === u.id && r.at > now - 3600000).length >= 3) return null;
    const token = crypto.randomBytes(32).toString('base64url'); db.resets.push({ hash: sha(token), userId: u.id, purpose, at: now, exp: now + ttlMs, used: false }); return token;
  };
  core.resetLink = token => `${(process.env.APP_PUBLIC_URL || '').replace(/\/$/, '')}/reset.html?t=${token}`;
  const usable = u => u && u.active && u.role !== 'PATIENT' && !(db.tenants || []).some(t => t.id === u.tenantId && t.active === false);
  core.route('POST', '/api/auth/password/forgot', {}, ({ body }) => {
    const email = String(body.email || '').trim().toLowerCase(); if (!email || email.length > 200) throw httpErr(400, 'email is required');
    const u = db.users.find(x => x.email === email);
    if (usable(u)) { const token = core.issueReset(u, 'RESET', 3600000, { limit: true }); if (token) { core.notify('EMAIL', email, 'password.reset', { url: core.resetLink(token), minutes: 60, name: u.name }); core.audit(u, 'user.password.forgot', u.id); } }
    return { sent: true };                                  // the same answer whether or not the address is known
  });
  core.route('POST', '/api/auth/password/reset', {}, ({ body }) => {
    if (typeof body.token !== 'string' || !body.token || body.token.length > 100) throw httpErr(400, 'This link is not valid or has expired.');
    if (typeof body.password !== 'string' || body.password.length < 8) throw httpErr(400, 'Password must be at least 8 characters');
    if (body.password.length > 128) throw httpErr(400, 'Password is too long');   // checked before the link is used, so a typo does not burn it
    const h = sha(body.token); const r = db.resets.find(x => x.hash === h && !x.used && x.exp > core.now().getTime()); const u = r && db.users.find(x => x.id === r.userId);
    if (!r || !usable(u)) throw httpErr(400, 'This link is not valid or has expired.');
    for (const x of db.resets) if (x.userId === u.id) x.used = true;   // this link and every other open link of the user
    u.pw = core.hashPw(body.password); u.mustChangePassword = false; u.tokensValidFrom = Math.floor(core.now().getTime() / 1000); db.loginFails.delete(u.email); core.audit(u, 'user.password.reset', u.id); return { ok: true };
  });
  core.route('POST', '/api/users/:id/reset-link', adminOnly, ({ user, params }) => {
    const u = core.find(db.users.filter(x => x.tenantId === user.tenantId), params.id, 'User'); if (!usable(u) || !u.email) throw httpErr(404, 'User not found');
    const token = core.issueReset(u, 'INVITE', 3 * 86400000, { limit: true }); if (!token) throw httpErr(429, 'A link was already sent several times in the last hour. Try again later.');
    core.notify('EMAIL', u.email, 'invite', { url: core.resetLink(token), name: u.name }); core.audit(user, 'user.reset-link', u.id); return { sent: true };
  });

  core.route('GET', '/api/me', { roles: core.ROLES }, ({ user }) => user);
  core.route('GET', '/api/audit', adminOnly, ({ query }) => ({ events: db.audit.slice(-Math.min(+query.limit || 100, 500)).reverse() }));
  core.route('GET', '/api/outbox', adminOnly, () => ({ messages: db.outbox.slice(-100).reverse() }));
};
