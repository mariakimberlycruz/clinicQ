'use strict';
// Dev server: zero-dependency HTTP + Server-Sent Events wrapper around the engine.
// Same REST contract as the ASP.NET Core API in /api, so apps and TV work against either.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { QueueEngine } = require('./engine');
const { createCore } = require('./core');
const MODULES = ['auth', 'org', 'patients', 'appointments', 'billing', 'online', 'admin', 'notify'];
const persist = require('./persist');
const RESET_POLICIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY', 'SHIFT', 'NEVER', 'MANUAL'];
const TOKENS = ['PP', 'PREFIX', 'NNN', 'SERIES', 'SVC', 'BR', 'YYYY', 'YY', 'MM', 'DD', 'WW', 'SHIFT'];
const CALL_RULES = ['EMERGENCY', 'APPOINTMENT_DUE', 'WAIT_OVER', 'PRIORITY_RATIO', 'FIFO'];

function createServer(engine = new QueueEngine(), opts = {}) { const { staticDir = path.join(__dirname, '..', 'tv'), staffToken = process.env.STAFF_TOKEN || (process.env.NODE_ENV === 'production' ? null : 'dev-staff'), devOtp = !!process.env.DEV_OTP, core = null } = opts; return build(engine, opts, { staticDir, staffToken, devOtp, core }); }
function build(engine, opts, { staticDir, staffToken, devOtp, core }) {
  const clients = new Set();
  core = core || createCore({ engine, clock: () => engine.now(), devOtp, dataDir: process.env.DATA_DIR || null });
  core.staffToken = staffToken; core.installed = core.installed || MODULES.map(m => { require('./modules/' + m)(core); return m; });
  createServer.lastCore = core;
  engine.on('event', ev => { const m = `id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`; for (const c of clients) c.write(m); });

  const SEC = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', ...SEC }); res.end(JSON.stringify(body)); };
  // Simple per-IP limiter for public and login routes (the real deployment also uses the Azure edge). 60 requests a minute; tickets 20.
  const hits = new Map(); const limited = (req, key, max) => { const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); const k = key + ip; const now = Date.now(); const a = (hits.get(k) || []).filter(t => t > now - 60000); a.push(now); hits.set(k, a); if (hits.size > 5000) for (const [kk, v] of hits) if (!v.some(t => t > now - 60000)) hits.delete(kk); return a.length > max; };
  const readBody = req => new Promise((ok, no) => { let d = ''; req.on('data', c => { d += c; if (d.length > 20e6) req.destroy(); }); req.on('end', () => { req.rawBody = d; try { ok(d ? JSON.parse(d) : {}); } catch { no(Object.assign(new Error('Bad JSON'), { status: 400 })); } }); });
  // What a person who is not logged in may see of a ticket: never the patient's name or record links (ticket ids are guessable numbers, and the board is on a public TV).
  const publicView = t => { if (!t) return t; const { patientName, patientId, appointmentId, providerSessionId, ...rest } = t; return rest; };
  const isStaff = req => { const u = core.authenticate(req.headers); return !!u && core.STAFF.includes(u.role); };
  const staffOnly = (req, pointId) => { const u = core.authenticate(req.headers); if (!u) throw Object.assign(new Error('Staff login required'), { status: 401 });
    if (!core.STAFF.includes(u.role)) throw Object.assign(new Error('Not allowed for your role'), { status: 403 });
    if (pointId != null && !core.canOperatePoint(u, pointId)) throw Object.assign(new Error('You are not assigned to this room'), { status: 403 }); return u; };

  if (core.dataDir && opts.restore !== false) persist.restore(core);
  let dirtyT = null; const markDirty = () => { if (!core.dataDir || dirtyT) return; dirtyT = setTimeout(() => { dirtyT = null; try { persist.snapshot(core); } catch (e) { console.error('save', e); } }, opts.saveDelayMs ?? 500); dirtyT.unref(); };
  const srv = http.createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') res.on('finish', markDirty);
    const url = new URL(req.url, 'http://x'); const p = url.pathname; const m = req.method;
    try {
      if (m === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,x-staff-token,authorization', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS' }); return res.end(); }
      if (!opts.noRateLimit && m === 'POST' && (p.startsWith('/api/public/') || p.startsWith('/api/auth/') || p === '/api/tickets') && limited(req, p === '/api/tickets' ? 'T' : 'P', p === '/api/tickets' ? 20 : 60)) return send(res, 429, { error: 'Too many requests. Please slow down.' });
      if (p.startsWith('/api/') && core.has(m, p)) {
        const body = ['POST', 'PUT', 'DELETE'].includes(m) ? await readBody(req) : {};
        const r = await core.dispatch({ method: m, path: p, query: Object.fromEntries(url.searchParams), body, headers: req.headers, raw: req.rawBody });
        if (Array.isArray(r) && typeof r[0] === 'number') return send(res, r[0], r[1]);
        return send(res, 200, r);
      }
      if (p === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'access-control-allow-origin': '*' });
        res.write('retry: 2000\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
      }
      if (p === '/api/config' && m === 'GET') return send(res, 200, { branch: engine.cfg.branch, services: engine.cfg.services, priorityClasses: engine.cfg.priorityClasses, rooms: [...engine.points.values()] });
      if (p === '/api/board' && m === 'GET') { const b = engine.board(); return send(res, 200, { ...b, rooms: b.rooms.map(r => ({ ...r, current: publicView(r.current) })), waiting: b.waiting.map(s => ({ ...s, tickets: s.tickets.map(publicView) })) }); }
      if (p === '/api/tickets' && m === 'POST') { const b = await readBody(req); const staff = isStaff(req);
        // Only staff may set what moves a ticket up the call order (appointment time, BR-06) or ties it to a doctor session / patient record; a kiosk user may not.
        const t = engine.issue(staff ? b : core.pick(b, ['serviceId', 'priorityClass', 'patientName', 'mobile', 'channel', 'clientRef'])); return send(res, 201, staff ? t : publicView(t)); }
      // Admin: numbering and call-order arrangement (dev: staff token; real API: admin role)
      if (p === '/api/admin/numbering' && m === 'GET') { staffOnly(req);
        return send(res, 200, { services: engine.cfg.services.map(sv => ({ id: sv.id, code: sv.code, name: sv.name, prefix: sv.prefix, priorityPrefix: sv.priorityPrefix, numbering: engine.numberingOf(sv) })), resetPolicies: RESET_POLICIES, tokens: TOKENS, shifts: engine.cfg.shifts }); }
      if (p === '/api/admin/call-order' && m === 'GET') { staffOnly(req); return send(res, 200, { rules: engine.cfg.callOrder, available: CALL_RULES }); }
      if (p === '/api/admin/call-order' && m === 'PUT') { staffOnly(req); return send(res, 200, { rules: engine.setCallOrder((await readBody(req)).rules) }); }
      let mt;
      if ((mt = p.match(/^\/api\/admin\/numbering\/(\d+)(?:\/(reset|preview))?$/))) {
        staffOnly(req); const id = +mt[1];
        if (!mt[2] && m === 'PUT') return send(res, 200, engine.setNumbering(id, await readBody(req)));
        if (mt[2] === 'reset' && m === 'POST') return send(res, 200, engine.resetNumbering(id));
        if (mt[2] === 'preview' && m === 'POST') { const b = await readBody(req); return send(res, 200, { regular: engine.previewNumbers(id, 'R', 4, b), priority: engine.previewNumbers(id, 'P', 2, b) }); }
        if (mt[2] === 'preview' && m === 'GET') { const series = url.searchParams.get('series') === 'P' ? 'P' : 'R'; return send(res, 200, { numbers: engine.previewNumbers(id, series, Math.min(+url.searchParams.get('count') || 5, 20)) }); }
      }
      if ((mt = p.match(/^\/api\/tickets\/(\d+)$/)) && m === 'GET') { const t = engine.tickets.get(+mt[1]); return t ? send(res, 200, isStaff(req) ? engine.view(t) : publicView(engine.view(t))) : send(res, 404, { error: 'Ticket not found' }); }
      if ((mt = p.match(/^\/api\/tickets\/(\d+)\/cancel$/)) && m === 'POST') { staffOnly(req); return send(res, 200, engine.cancel(+mt[1])); }   // staff only: ticket numbers are guessable, so an anonymous cancel would let anyone drop others from the queue
      if ((mt = p.match(/^\/api\/servicepoints\/(\d+)\/(call-next|recall|start|complete|no-show|status)$/)) && m === 'POST') {
        staffOnly(req, +mt[1]); const id = +mt[1]; const act = mt[2];
        if (act === 'call-next') { const r = engine.callNext(id); return r ? send(res, 200, r) : send(res, 204, {}); }
        if (act === 'recall') return send(res, 200, engine.recall(id));
        if (act === 'start') return send(res, 200, engine.start(id));
        if (act === 'complete') return send(res, 200, engine.complete(id));
        if (act === 'no-show') return send(res, 200, engine.noShow(id));
        const b = await readBody(req); return send(res, 200, engine.setPointStatus(id, b.status));
      }
      if (m === 'GET' && !p.startsWith('/api')) { // static TV / web files
        const f = path.normalize(path.join(staticDir, p === '/' ? 'index.html' : decodeURIComponent(p)));
        if (f.startsWith(path.normalize(staticDir + path.sep)) && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { ...SEC, 'cache-control': 'no-cache', 'content-type': { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mp3': 'audio/mpeg' }[path.extname(f)] || 'application/octet-stream' }); return fs.createReadStream(f).pipe(res); }
      }
      send(res, 404, { error: 'Not found' });
    } catch (e) { send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong' }); if (!e.status) console.error(e); }
  });
  // Background work: reminders / no-shows / expiring holds every minute; save state every 30 s when DATA_DIR is set.
  if (!opts.noJobs) {
    const jobs = setInterval(() => { try { core.runAppointmentJobs(); core.markNoShowOnline(); } catch (e) { console.error('jobs', e); } }, 60000); jobs.unref();
    if (core.dataDir) { const snap = setInterval(() => { try { persist.snapshot(core); } catch (e) { console.error('snapshot', e); } }, 30000); snap.unref(); srv.on('close', () => { clearInterval(snap); try { persist.snapshot(core); } catch {} persist.closeDb(core.dataDir); }); }
  }
  srv.core = core; return srv;
}

module.exports = { createServer };
if (require.main === module) {
  const port = +process.env.PORT || 3000;
  const srv = createServer();
  const core = srv.core; const email = process.env.BOOTSTRAP_ADMIN_EMAIL, pw = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!core.db.users.length && email && pw) { core.createUser({ name: 'Administrator', email, password: pw, role: 'CLINIC_ADMIN' }); console.log('Created the first administrator:', email); }
  else if (!core.db.users.length && process.env.NODE_ENV === 'production') console.warn('No users yet. Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD once to create the first administrator.');
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { srv.close(); setTimeout(() => process.exit(0), 200); });
  srv.listen(port, () => console.log(`ClinicQ server on http://localhost:${port}  (TV: /, admin: /admin.html, staff: /staff.html)`));
}
