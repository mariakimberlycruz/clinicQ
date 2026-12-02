'use strict';
// Bulk import (users, patients, rooms), reports, voice settings, platform (tenants, plans, subscriptions).
module.exports = function install(core) {
  const { db, engine, httpErr, ADMIN } = core;
  Object.assign(db, { batches: [], tenants: [{ id: 1, name: 'Demo Clinic Group', plan: 'PILOT', active: true }], plans: [], invoices: [] });
  const A = { roles: ADMIN };

  // ---------- CSV ----------
  function parseCsv(text) {
    const rows = []; let row = [], f = '', q = false; text = String(text).replace(/^﻿/, '');
    for (let i = 0; i < text.length; i++) { const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { row.push(f); f = ''; } else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some(x => x.trim() !== '')) rows.push(row); row = []; } else f += ch; }
    row.push(f); if (row.some(x => x.trim() !== '')) rows.push(row); return rows;
  }
  const ROLE_MAP = { DOCTOR: 'DOCTOR', FRONT_DESK: 'SECRETARY', SECRETARY: 'SECRETARY', SERVICE_STAFF: 'NURSE', NURSE: 'NURSE', CASHIER: 'CASHIER', CLINIC_ADMIN: 'CLINIC_ADMIN', BRANCH_ADMIN: 'CLINIC_ADMIN', ORG_ADMIN: 'ORG_ADMIN' };
  const mobileOk = m => /^(\+?63|0)9\d{9}$/.test(String(m).replace(/[\s-]/g, '')); const emailOk = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
  const dateOk = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d)) && Date.parse(d) <= core.now().getTime();
  const SPEC = {
    users: { cols: ['username', 'first_name', 'last_name', 'email', 'mobile', 'role'], validate(r, ctx) {
      const e = []; if (!r.first_name) e.push('first_name is required'); if (!r.last_name) e.push('last_name is required'); if (!emailOk(r.email || '')) e.push('email is not valid'); if (r.mobile && !mobileOk(r.mobile)) e.push('mobile is not a valid PH number');
      if (!ROLE_MAP[String(r.role || '').toUpperCase()]) e.push(`role must be one of ${Object.keys(ROLE_MAP).join(', ')}`);
      if (ROLE_MAP[String(r.role).toUpperCase()] === 'DOCTOR' && !/^\d{5,8}$/.test(r.doctor_prc_no || '')) e.push('doctor_prc_no (5 to 8 digits) is required for doctors');
      const dup = db.users.some(u => u.email === (r.email || '').toLowerCase()) ? 'a user with this email already exists' : ctx.seen.has('e' + (r.email || '').toLowerCase()) ? 'duplicate email in this file' : null; return { errors: e, duplicate: dup, key: 'e' + (r.email || '').toLowerCase() }; },
      create(r, user) { const role = ROLE_MAP[r.role.toUpperCase()]; const temp = require('node:crypto').randomBytes(9).toString('base64url'); const u = core.createUser({ name: `${r.first_name} ${r.last_name}`, email: r.email, mobile: r.mobile ? core.normMobile(r.mobile) : null, role, password: temp, tenantId: user.tenantId }); u.mustChangePassword = true;
        core.notify('EMAIL', u.email, 'invite', { name: u.name, url: core.resetLink(core.issueReset(u, 'INVITE', 3 * 86400000)) }); if (role === 'DOCTOR') db.providers.push({ id: core.id('D'), tenantId: user.tenantId, userId: u.id, name: u.name, prcNo: r.doctor_prc_no, ptrNo: null, specialty: 'General', queuePrefix: r.last_name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase(), clinicIds: [], inPersonFee: null, onlineFee: null }); return { coll: 'users', id: u.id }; } },
    patients: { cols: ['first_name', 'last_name', 'birthdate', 'mobile'], validate(r, ctx) {
      const e = []; if (!r.first_name) e.push('first_name is required'); if (!r.last_name) e.push('last_name is required'); if (!dateOk(r.birthdate || '')) e.push('birthdate must be a past date as YYYY-MM-DD'); if (!mobileOk(r.mobile || '')) e.push('mobile is not a valid PH number');
      if (r.priority_class && !['NONE', ...Object.keys(engine.cfg.priorityClasses)].includes(r.priority_class.toUpperCase())) e.push('priority_class is not one of your classes'); if (/SENIOR|PWD/i.test(r.priority_class || '') && !r.senior_or_pwd_id) e.push('senior_or_pwd_id is required for senior / PWD');
      if (r.email && !emailOk(r.email)) e.push('email is not valid'); const m = core.normMobile(r.mobile || ''); const key = `p${(r.last_name || '').toLowerCase()}|${(r.first_name || '').toLowerCase()}|${r.birthdate}|${m}`;
      const dup = db.patients.some(p => p.mobile === m && p.birthdate === r.birthdate && p.lastName.toLowerCase() === (r.last_name || '').toLowerCase() && p.firstName.toLowerCase() === (r.first_name || '').toLowerCase()) ? 'this patient already exists' : ctx.seen.has(key) ? 'duplicate patient in this file' : null; return { errors: e, duplicate: dup, key }; },
      create(r, user) { const p = { id: core.id('P'), tenantId: user.tenantId, lastName: r.last_name.trim(), firstName: r.first_name.trim(), middleName: r.middle_name || '', birthdate: r.birthdate, mobile: core.normMobile(r.mobile), email: r.email || null, sex: r.sex || null, address: r.address || '', externalMrn: r.external_mrn || null, priorityClass: (r.priority_class || 'NONE').toUpperCase(), idNumber: r.senior_or_pwd_id || null, source: 'IMPORT', accountUserId: null, createdAt: core.nowIso(), createdBy: user.id }; db.patients.push(p); return { coll: 'patients', id: p.id }; } },
    rooms: { cols: ['branch_code', 'room_code', 'display_name'], validate(r, ctx) {
      const e = []; const br = db.branches.find(b => b.code === String(r.branch_code || '').toUpperCase()); if (!br) e.push(`branch_code ${r.branch_code || ''} is not set up`); if (!r.room_code) e.push('room_code is required'); if (!r.display_name) e.push('display_name is required');
      let cl = null; if (r.clinic_code) { cl = db.clinics.find(c => c.code === r.clinic_code.toUpperCase() && br && c.branchId === br.id); if (!cl) e.push(`clinic_code ${r.clinic_code} is not set up in that branch`); }
      for (const s of String(r.services || '').split(';').map(x => x.trim()).filter(Boolean)) if (!engine.cfg.services.some(x => x.code === s)) e.push(`service ${s} does not exist`);
      const key = `r${(r.branch_code || '').toUpperCase()}|${(r.room_code || '').toUpperCase()}`; const dup = db.rooms.some(x => x.code === key.slice(1)) ? 'this room code already exists' : ctx.seen.has(key) ? 'duplicate room in this file' : null; return { errors: e, duplicate: dup, key, clinicId: cl && cl.id }; },
      create(r, user, v) { const serves = String(r.services || '').split(';').map(x => x.trim()).filter(Boolean).map(s => engine.cfg.services.find(x => x.code === s).id); const p = engine.addPoint({ name: r.display_name, serves }); db.rooms.push({ pointId: p.id, tenantId: user.tenantId, clinicId: v.clinicId || null, code: `${r.branch_code.toUpperCase()}|${r.room_code.toUpperCase()}`, spoken: { en: r.spoken_name_en || null, fil: r.spoken_name_fil || null } }); return { coll: 'rooms', id: p.id }; } },
  };
  core.route('POST', '/api/import/:type', A, ({ user, params, body }) => {
    const spec = SPEC[params.type]; if (!spec) throw httpErr(404, 'Import type must be users, patients or rooms'); if (typeof body.csv !== 'string' || !body.csv.trim()) throw httpErr(400, 'Upload a CSV file'); if (body.csv.length > 5e6) throw httpErr(413, 'File is too large (5 MB max)');
    const rows = parseCsv(body.csv); const head = rows.shift().map(h => h.trim().toLowerCase()); const missing = spec.cols.filter(c => !head.includes(c)); if (missing.length) throw httpErr(400, `Missing columns: ${missing.join(', ')}`); if (rows.length > 5000) throw httpErr(400, 'Up to 5000 rows at a time');
    const ctx = { seen: new Set() }; const results = rows.map((cells, i) => { const r = Object.fromEntries(head.map((h, j) => [h, (cells[j] ?? '').trim()])); const v = spec.validate(r, ctx); if (!v.errors.length && !v.duplicate) ctx.seen.add(v.key); return { row: i + 2, r, v, status: v.errors.length ? 'ERROR' : v.duplicate ? 'DUPLICATE' : 'OK', messages: v.errors.length ? v.errors : v.duplicate ? [v.duplicate] : [] }; });
    const summary = { total: results.length, ok: results.filter(x => x.status === 'OK').length, errors: results.filter(x => x.status === 'ERROR').length, duplicates: results.filter(x => x.status === 'DUPLICATE').length };
    const out = results.map(x => ({ row: x.row, status: x.status, messages: x.messages })); if (body.dryRun !== false) return { dryRun: true, summary, rows: out.filter(x => x.status !== 'OK').slice(0, 200) };
    if (summary.errors && !body.skipErrors) throw httpErr(422, `${summary.errors} rows have errors. Fix them, or import the valid rows only.`);
    const created = []; for (const x of results) if (x.status === 'OK') created.push(spec.create(x.r, user, x.v)); const batch = { id: core.id('IB'), type: params.type, at: core.nowIso(), by: user.id, created, undone: false }; db.batches.push(batch); core.audit(user, 'import.commit', batch.id, { type: params.type, created: created.length });
    return { batchId: batch.id, created: created.length, summary, rows: out.filter(x => x.status !== 'OK').slice(0, 200) };
  });
  core.route('POST', '/api/import/batches/:id/undo', A, ({ user, params }) => {
    const b = core.find(db.batches, params.id, 'Import batch'); if (b.undone) throw httpErr(409, 'Already undone'); if (core.now().getTime() - Date.parse(b.at) > 24 * 3600000) throw httpErr(409, 'Imports can only be undone within 24 hours');
    let removed = 0, kept = 0; for (const c of b.created) {
      if (c.coll === 'users') { const u = db.users.find(x => x.id === c.id); if (u && !db.audit.some(a => a.by === u.id)) { db.users.splice(db.users.indexOf(u), 1); const pi = db.providers.findIndex(p => p.userId === u.id); if (pi >= 0) db.providers.splice(pi, 1); removed++; } else kept++; }
      if (c.coll === 'patients') { const p = db.patients.find(x => x.id === c.id); if (p && !db.documents.some(d => d.patientId === p.id) && !p.accountUserId) { db.patients.splice(db.patients.indexOf(p), 1); removed++; } else kept++; }
      if (c.coll === 'rooms') { const p = engine.points.get(c.id); if (p && !p.currentTicketId && ![...engine.tickets.values()].some(t => t.servicePointId === p.id)) { engine.points.delete(p.id); db.rooms = db.rooms.filter(r => r.pointId !== p.id); removed++; } else kept++; } }
    b.undone = true; core.audit(user, 'import.undo', b.id, { removed, kept }); return { removed, keptBecauseInUse: kept };
  });

  // ---------- Reports ----------
  core.route('GET', '/api/reports/summary', A, ({ query }) => {
    const off = (engine.cfg.utcOffsetMinutes || 0) * 60000; const day = t => new Date(t.getTime() + off).toISOString().slice(0, 10); const from = query.from || '0000-00-00', to = query.to || '9999-99-99';
    const ts = [...engine.tickets.values()].filter(t => day(t.createdAt) >= from && day(t.createdAt) <= to); const avg = a => a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length * 10) / 10 : null;
    const waits = ts.filter(t => t.calledAt).map(t => (t.calledAt - t.createdAt) / 60000); const svcs = ts.filter(t => t.startedAt && t.endedAt).map(t => (t.endedAt - t.startedAt) / 60000);
    const by = k => ts.reduce((m, t) => { const key = typeof k === 'function' ? k(t) : t[k]; m[key] = (m[key] || 0) + 1; return m; }, {});
    const pay = db.payments.filter(p => day(new Date(p.at)) >= from && day(new Date(p.at)) <= to); const appts = db.appointments.filter(a => a.date >= from && a.date <= to);
    return { range: { from, to }, tickets: { issued: ts.length, done: ts.filter(t => t.status === 'DONE').length, noShow: ts.filter(t => t.status === 'NO_SHOW').length, cancelled: ts.filter(t => t.status === 'CANCELLED').length, waiting: ts.filter(t => t.status === 'WAITING').length, byService: Object.fromEntries(Object.entries(by('serviceId')).map(([id, n]) => [(engine.cfg.services.find(s => s.id == id) || {}).name || id, n])), byChannel: by('channel'), byPriority: by('priorityClass') },
      waitMinutes: { average: avg(waits), max: waits.length ? Math.round(Math.max(...waits) * 10) / 10 : null, over30: waits.filter(w => w > 30).length }, serviceMinutes: { average: avg(svcs) },
      byHour: Object.fromEntries(Object.entries(by(t => String(new Date(t.createdAt.getTime() + off).getUTCHours()).padStart(2, '0'))).sort()),
      appointments: Object.fromEntries(Object.entries(appts.reduce((m, a) => { m[a.status] = (m[a.status] || 0) + 1; return m; }, {}))), onlineConsults: appts.filter(a => a.mode === 'ONLINE' && ['BOOKED', 'DONE'].includes(a.status)).length,
      revenue: { collected: pay.reduce((s, p) => s + p.amountCents, 0) / 100, refunded: pay.reduce((s, p) => s + p.refundedCents, 0) / 100, net: pay.reduce((s, p) => s + p.amountCents - p.refundedCents, 0) / 100, online: db.onlinePayments.reduce((s, p) => s + p.amountCents - p.refundedCents, 0) / 100 } };
  });
  core.route('GET', '/api/reports/doctors', A, () => ({ doctors: db.providers.map(p => { const ss = db.sessions.filter(s => s.providerId === p.id).map(s => s.id); const ts = [...engine.tickets.values()].filter(t => ss.includes(t.providerSessionId)); return { id: p.id, name: p.name, sessions: ss.length, patientsSeen: ts.filter(t => t.status === 'DONE').length, noShows: ts.filter(t => t.status === 'NO_SHOW').length }; }) }));

  // ---------- Voice settings (A13): org -> branch -> display -> room inheritance, TV reads the merged result ----------
  db.voice = { scopes: { org: { languages: ['en', 'fil'], repeat: 1, speed: 0.95, volume: 1, style: 'digits', tone: 'marimba', templates: { en: 'Number {no}, please proceed to {room}.', fil: 'Numero {no}, pumunta po sa {room}.' }, recallTemplates: { en: 'Calling again. Number {no}, {room}.', fil: 'Muli pong tinatawag. Numero {no}, {room}.' } } } };
  const voiceFor = scope => { let v = { ...db.voice.scopes.org }; for (const s of String(scope || '').split('>').filter(Boolean)) if (db.voice.scopes[s]) v = { ...v, ...db.voice.scopes[s] }; return v; };
  function checkVoice(b) {
    for (const k of Object.keys(b)) if (!['languages', 'repeat', 'speed', 'volume', 'style', 'tone', 'templates', 'recallTemplates'].includes(k)) throw httpErr(400, `Unknown setting ${k}`);   // the public TV serves these, so no arbitrary keys
    if (b.languages && (!Array.isArray(b.languages) || !b.languages.length || b.languages.some(l => !['en', 'fil'].includes(l)))) throw httpErr(400, 'languages must be a list of en and/or fil'); if (b.repeat !== undefined && !(Number.isInteger(b.repeat) && b.repeat >= 1 && b.repeat <= 3)) throw httpErr(400, 'repeat must be 1 to 3');
    if (b.speed !== undefined && !(b.speed >= 0.6 && b.speed <= 1.4)) throw httpErr(400, 'speed must be 0.6 to 1.4'); if (b.volume !== undefined && !(b.volume >= 0 && b.volume <= 1)) throw httpErr(400, 'volume must be 0 to 1'); if (b.style !== undefined && !['digits', 'words'].includes(b.style)) throw httpErr(400, 'style must be digits or words');
    if (b.tone !== undefined && !['marimba', 'ding-dong', 'rising', 'airport', 'soft', 'bell'].includes(b.tone)) throw httpErr(400, 'unknown tone');
    for (const k of ['templates', 'recallTemplates']) if (b[k]) for (const [l, t] of Object.entries(b[k])) { if (!['en', 'fil'].includes(l) || typeof t !== 'string' || !t.includes('{no}') || !t.includes('{room}') || t.length > 200) throw httpErr(400, `${k}.${l} must contain {no} and {room} (200 characters max)`); }
  }
  core.route('GET', '/api/public/voice', {}, ({ query }) => voiceFor(query.scope));
  core.route('GET', '/api/settings/voice', A, ({ query }) => ({ scopes: db.voice.scopes, effective: voiceFor(query.scope) }));
  core.route('PUT', '/api/settings/voice/:scope', A, ({ user, params, body }) => { checkVoice(body); const k = params.scope; if (!/^(org|[a-z]+:[\w-]+)$/.test(k)) throw httpErr(400, 'scope must be org or kind:id (branch:1, display:tv1, room:3)'); db.voice.scopes[k] = { ...(db.voice.scopes[k] || {}), ...body }; core.audit(user, 'settings.voice', k, body); return db.voice.scopes[k]; });
  core.route('DELETE', '/api/settings/voice/:scope', A, ({ user, params }) => { if (params.scope === 'org') throw httpErr(400, 'The organization defaults cannot be removed'); delete db.voice.scopes[params.scope]; core.audit(user, 'settings.voice.reset', params.scope); return { ok: true }; });

  // ---------- Platform: tenants, plans, subscriptions (prices stay blank until you decide: PD-2) ----------
  db.plans = [{ code: 'PILOT', name: 'Pilot', priceCents: 0, trialDays: null, addOns: [], published: true, noCharge: true }, { code: 'STARTER', name: 'Starter', priceCents: null, trialDays: null, addOns: [], published: false }, { code: 'PLUS', name: 'Plus', priceCents: null, trialDays: null, addOns: [], published: false }, { code: 'ENTERPRISE', name: 'Enterprise', priceCents: null, trialDays: null, addOns: [], published: false }];
  const P = { roles: ['PLATFORM_ADMIN'] };
  core.route('GET', '/api/platform/plans', P, () => ({ plans: db.plans.map(p => ({ ...p, price: p.priceCents == null ? null : p.priceCents / 100 })), pending: db.plans.filter(p => p.priceCents == null).map(p => p.code) }));
  core.route('PUT', '/api/platform/plans/:code', P, ({ user, params, body }) => {
    const p = core.find(db.plans.map(x => ({ ...x, id: x.code })), params.code, 'Plan'); const plan = db.plans.find(x => x.code === p.code); if (plan.code === 'PILOT') throw httpErr(400, 'The Pilot plan is always free');
    // check everything first, change nothing until it all passes
    if (body.price !== undefined && !(Number(body.price) >= 0)) throw httpErr(400, 'Price must be 0 or more');
    if (body.trialDays !== undefined && (!Number.isInteger(body.trialDays) || body.trialDays < 0 || body.trialDays > 90)) throw httpErr(400, 'Trial days must be 0 to 90');
    if (body.published && (body.price !== undefined ? Number(body.price) : plan.priceCents == null ? null : 0) == null) throw httpErr(400, 'Set a price before publishing');
    if (body.price !== undefined) { plan.priceCents = Math.round(Number(body.price) * 100); plan.priceEffectiveFrom = new Date(core.now().getTime() + 30 * 86400000).toISOString(); }   // 30 days' notice for tenants already on a plan
    if (body.trialDays !== undefined) { if (!Number.isInteger(body.trialDays) || body.trialDays < 0 || body.trialDays > 90) throw httpErr(400, 'Trial days must be 0 to 90'); plan.trialDays = body.trialDays; } if (body.addOns) plan.addOns = body.addOns; if (body.published !== undefined) { if (body.published && plan.priceCents == null) throw httpErr(400, 'Set a price before publishing'); plan.published = !!body.published; }
    core.audit(user, 'plan.update', plan.code, body); return plan;
  });
  core.route('GET', '/api/platform/tenants', P, () => ({ tenants: db.tenants.map(t => ({ ...t, usage: { users: db.users.filter(u => u.tenantId === t.id).length, tickets: engine.tickets.size } })) }));
  core.route('POST', '/api/platform/tenants', P, ({ user, body }) => { core.need(body, ['name', 'adminEmail', 'adminName']); const id = Math.max(...db.tenants.map(t => t.id)) + 1; const temp = require('node:crypto').randomBytes(9).toString('base64url'); const t = { id, name: body.name, plan: 'PILOT', active: true }; db.tenants.push(t);
    const a = core.createUser({ name: body.adminName, email: body.adminEmail, role: 'ORG_ADMIN', password: temp, tenantId: id }); a.mustChangePassword = true; core.notify('EMAIL', a.email, 'invite', { org: t.name, url: core.resetLink(core.issueReset(a, 'INVITE', 3 * 86400000)) }); core.audit(user, 'tenant.create', String(id)); return [201, { tenant: t, adminUserId: a.id }]; });
  core.route('POST', '/api/platform/tenants/:id/plan', P, ({ user, params, body }) => { const t = core.find(db.tenants, params.id, 'Tenant'); const plan = db.plans.find(p => p.code === body.plan); if (!plan) throw httpErr(404, 'Plan not found'); if (plan.priceCents == null) throw httpErr(400, 'This plan has no price yet. Set it in Plans & pricing first.');
    t.plan = plan.code; t.trialEndsAt = plan.trialDays ? new Date(core.now().getTime() + plan.trialDays * 86400000).toISOString() : null; core.audit(user, 'tenant.plan', String(t.id), { plan: plan.code }); return t; });
  core.route('POST', '/api/platform/tenants/:id/active', P, ({ user, params, body }) => { const t = core.find(db.tenants, params.id, 'Tenant'); if (typeof body.active !== 'boolean') throw httpErr(400, 'active must be true or false'); t.active = body.active; core.audit(user, 'tenant.active', String(t.id), { active: t.active }); return t; });
  core.route('GET', '/api/me/subscription', { roles: ADMIN }, ({ user }) => { const t = db.tenants.find(x => x.id === user.tenantId); const plan = db.plans.find(p => p.code === t.plan); return { plan: plan.code, name: plan.name, noCharge: !!plan.noCharge, invoices: db.invoices.filter(i => i.tenantId === t.id), trialEndsAt: t.trialEndsAt || null }; });
};
