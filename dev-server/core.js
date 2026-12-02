'use strict';
// Shared core: in-memory store, router, auth (scrypt passwords, HS256 tokens), audit log, notification outbox.
const crypto = require('node:crypto');
const { httpErr } = require('./engine');
const ROLES = ['PATIENT', 'SECRETARY', 'NURSE', 'DOCTOR', 'CASHIER', 'CLINIC_ADMIN', 'ORG_ADMIN', 'PLATFORM_ADMIN'];
const STAFF = ['SECRETARY', 'NURSE', 'DOCTOR', 'CASHIER', 'CLINIC_ADMIN', 'ORG_ADMIN', 'PLATFORM_ADMIN'];
const ADMIN = ['CLINIC_ADMIN', 'ORG_ADMIN', 'PLATFORM_ADMIN'];

const b64 = b => Buffer.from(b).toString('base64url');
function sign(payload, secret, ttlSec = 8 * 3600, now = Date.now()) {
  const body = b64(JSON.stringify({ ...payload, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + ttlSec }));
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  return `${head}.${body}.${crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')}`;
}
function verify(token, secret, now = Date.now()) {
  const [h, b, sig] = String(token || '').split('.'); if (!sig) return null;
  const good = crypto.createHmac('sha256', secret).update(`${h}.${b}`).digest('base64url');
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  const p = JSON.parse(Buffer.from(b, 'base64url').toString()); return p.exp * 1000 > now ? p : null;
}
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
const checkPw = (pw, stored) => { const [salt, h] = String(stored || '').split(':'); if (!h) return false; const t = crypto.scryptSync(pw, salt, 32); const a = Buffer.from(h, 'hex'); return a.length === t.length && crypto.timingSafeEqual(a, t); };

function createCore({ engine, clock = () => new Date(), secret = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'), devOtp = false, dataDir = null } = {}) {
  let seq = 0;
  const db = { users: [], audit: [], outbox: [], otps: new Map(), loginFails: new Map() };
  const routes = [];
  const core = {
    engine, db, now: () => clock(), secret, devOtp, dataDir, ROLES, STAFF, ADMIN, httpErr,
    id: p => `${p}${String(++seq).padStart(5, '0')}`,
    nowIso: () => clock().toISOString(),
    tokenTtl: null, sign: (p, ttl) => sign(p, secret, ttl ?? core.tokenTtl ?? 8 * 3600, clock().getTime()), verify: t => verify(t, secret, clock().getTime()),
    hashPw, checkPw,
    audit(user, action, target, detail) { db.audit.push({ at: clock().toISOString(), by: user ? user.id : 'system', role: user ? user.role : null, action, target, detail: detail ?? null }); },
    notify(channel, to, template, data) { const n = { id: core.id('N'), at: clock().toISOString(), channel, to, template, data }; db.outbox.push(n); engine.emit('notification', n); return n; },
    route(method, path, opts, handler) {
      const keys = []; const re = new RegExp('^' + path.replace(/:([a-zA-Z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
      routes.push({ method, re, keys, roles: opts.roles ?? null, handler });
    },
    has(method, path) { return routes.some(x => x.method === method && x.re.test(path)); },
    async dispatch({ method, path, query, body, headers, raw }) {
      const r = routes.find(x => x.method === method && x.re.test(path)); if (!r) return null;
      const m = path.match(r.re); const params = {}; r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      const user = core.authenticate(headers);
      if (r.roles) { if (!user) throw httpErr(401, 'Login required'); if (!r.roles.includes(user.role)) throw httpErr(403, 'Not allowed for your role'); }
      return r.handler({ params, query, body, user, headers, raw });
    },
    authenticate(headers) {
      const h = headers['authorization']; if (h && h.startsWith('Bearer ')) { const p = core.verify(h.slice(7)); if (!p) return null; const u = db.users.find(x => x.id === p.sub);
        if (u && (!u.active || p.iat < (u.tokensValidFrom || 0))) return null;   // deactivated, or the password changed after this token was issued
        return { id: p.sub, role: p.role, tenantId: p.tid, name: p.name }; }
      if (core.staffToken && headers['x-staff-token'] && headers['x-staff-token'] === core.staffToken) return { id: 'dev', role: 'CLINIC_ADMIN', tenantId: 1, name: 'Dev staff', dev: true };
      return null;
    },
    pick: (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]])),
    need(body, fields) { for (const f of fields) if (body[f] === undefined || body[f] === null || body[f] === '') throw httpErr(400, `${f} is required`); },
    find(coll, id, label = 'Record') { const x = coll.find(y => String(y.id) === String(id)); if (!x) throw httpErr(404, `${label} not found`); return x; },
  };
  return core;
}
module.exports = { createCore, ROLES, STAFF, ADMIN, sign, verify };
