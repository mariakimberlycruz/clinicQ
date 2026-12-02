'use strict';
// ClinicQ queue engine (Release 1). Pure logic, no I/O. Mirrors BRS 8.3 / 8.4 (BR-05..BR-08).
const EventEmitter = require('node:events');

const DEFAULT_NUMBERING = {
  format: '{PP}{PREFIX}-{NNN}', // tokens: {PP} {PREFIX} {NNN} {SERIES} {SVC} {BR} {YYYY} {YY} {MM} {DD} {WW} {SHIFT}  ({NNN} required)
  pad: 3, startAt: 1,
  resetPolicy: 'DAILY',          // DAILY | WEEKLY | MONTHLY | YEARLY | SHIFT | NEVER | MANUAL
  scope: 'SERVICE',              // SERVICE = own counter per service; BRANCH = shared by all services; SESSION = restarts for each doctor session
  separatePrioritySeries: true,  // priority tickets count separately (PCON-001)
  max: null,                     // null = no limit (digits grow); a number = wrap to startAt after it
  skipContaining: [],            // e.g. ['4'] never issues 4, 14, 40..49
};
const RESET_POLICIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY', 'SHIFT', 'NEVER', 'MANUAL'];
const TOKENS = ['PP', 'PREFIX', 'NNN', 'SERIES', 'SVC', 'BR', 'YYYY', 'YY', 'MM', 'DD', 'WW', 'SHIFT'];
const CALL_RULES = ['EMERGENCY', 'APPOINTMENT_DUE', 'WAIT_OVER', 'PRIORITY_RATIO', 'FIFO'];
const RULE_CODES = { EMERGENCY: 'BR-05', APPOINTMENT_DUE: 'BR-06', PRIORITY_RATIO: 'BR-07', FIFO: 'BR-08', WAIT_OVER: 'BR-122' };

const DEFAULT_CONFIG = {
  branch: { id: 1, name: 'Demo Branch' },
  services: [
    { id: 1, code: 'CON', name: 'Consultation', prefix: 'CON', priorityPrefix: 'P', pad: 3, startAt: 1 },
    { id: 2, code: 'LAB', name: 'Laboratory', prefix: 'LAB', priorityPrefix: 'P', pad: 3, startAt: 1 },
    { id: 3, code: 'CSH', name: 'Cashier', prefix: 'CSH', priorityPrefix: 'P', pad: 3, startAt: 1 },
  ],
  servicePoints: [
    { id: 1, name: 'Room 1', serves: [1] },
    { id: 2, name: 'Room 2', serves: [1] },
    { id: 3, name: 'Lab Bay', serves: [2] },
    { id: 4, name: 'Cashier 1', serves: [3] },
  ],
  // rank 0 = always first. ratioEvery: serve 1 of this class after N regular calls (BR-07)
  priorityClasses: {
    NONE: { rank: 9, ratioEvery: null, label: 'Regular' },
    EMERGENCY: { rank: 0, ratioEvery: null, label: 'Emergency' },
    PWD: { rank: 1, ratioEvery: 2, label: 'PWD' },
    SENIOR: { rank: 1, ratioEvery: 2, label: 'Senior' },
    PREGNANT: { rank: 1, ratioEvery: 2, label: 'Pregnant' },
  },
  // Arrangement of the call order: rules are tried top to bottom; first rule that finds a ticket wins. Reorder / disable / tune freely.
  callOrder: [
    { rule: 'EMERGENCY', enabled: true },
    { rule: 'APPOINTMENT_DUE', enabled: true, leadMinutes: 5 },
    { rule: 'WAIT_OVER', enabled: false, maxWaitMinutes: 45 },
    { rule: 'PRIORITY_RATIO', enabled: true },
    { rule: 'FIFO', enabled: true, tiebreak: 'OLDEST_FIRST' },
  ],
  shifts: [ { name: 'Morning', start: '06:00', end: '14:00' }, { name: 'Afternoon', start: '14:00', end: '22:00' }, { name: 'Night', start: '22:00', end: '06:00' } ],
  utcOffsetMinutes: 480,
  appointmentLeadMinutes: 5,
  defaultServiceMinutes: 8,
};

class QueueEngine extends EventEmitter {
  constructor(config = DEFAULT_CONFIG, clock = () => new Date()) {
    super();
    this.cfg = structuredClone(config);   // never share (and mutate) the defaults between engines
    this.now = clock;
    this.tickets = new Map();
    this.counters = new Map();   // key service|date|series -> last
    this.ratio = new Map();      // service -> regular calls since last priority
    this.points = new Map(this.cfg.servicePoints.map(p => [p.id, { ...p, status: 'OPEN', currentTicketId: null }]));
    this.events = [];
    this.durations = new Map();  // service -> recent minutes
    this.epochs = new Map();
    this.seq = 0;
  }

  _emit(type, ticket, extra = {}) {
    const ev = { id: ++this.seq, type, at: this.now().toISOString(), ticket: ticket ? this.view(ticket) : null, ...extra };
    this.events.push(ev);
    this.emit('event', ev);
    return ev;
  }

  _service(id) { const s = this.cfg.services.find(x => x.id === id); if (!s) throw httpErr(404, 'Unknown service'); return s; }

  numberingOf(service) { return { ...DEFAULT_NUMBERING, ...(service.numbering || {}) }; }

  _local() { return new Date(this.now().getTime() + (this.cfg.utcOffsetMinutes || 0) * 60000); }
  _isoWeek(d) { const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
    const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1)); return { y: t.getUTCFullYear(), w: Math.ceil(((t - y0) / 86400000 + 1) / 7) }; }
  _shift() { const d = this._local(); const hm = d.getUTCHours() * 60 + d.getUTCMinutes();
    for (const sh of this.cfg.shifts || []) { const [h1, m1] = sh.start.split(':').map(Number), [h2, m2] = sh.end.split(':').map(Number); const a = h1 * 60 + m1, b = h2 * 60 + m2;
      const inside = a < b ? hm >= a && hm < b : hm >= a || hm < b; if (inside) { const date = new Date(d); if (a >= b && hm < b) date.setUTCDate(date.getUTCDate() - 1); return { name: sh.name, date }; } }
    return { name: 'X', date: d }; }
  _ymd(d) { return d.toISOString().slice(0, 10); }

  periodKey(policy) {
    const d = this._local();
    switch (policy) {
      case 'DAILY': return this._ymd(d);
      case 'WEEKLY': { const w = this._isoWeek(d); return `${w.y}-W${String(w.w).padStart(2, '0')}`; }
      case 'MONTHLY': return this._ymd(d).slice(0, 7);
      case 'YEARLY': return this._ymd(d).slice(0, 4);
      case 'SHIFT': { const s = this._shift(); return `${this._ymd(s.date)}:${s.name}`; }
      default: return 'ALL';   // NEVER, MANUAL (MANUAL restarts only when staff press Reset)
    }
  }

  renderNumber(service, series, n, num) {
    const d = this._local(); const w = this._isoWeek(d);
    const digits = String(num).padStart(n.pad, '0');   // widens past the pad length, never truncates
    const map = { PP: series === 'P' ? (service.priorityPrefix || '') : '', PREFIX: service.prefix, NNN: digits, SERIES: series, SVC: service.code,
      BR: String(this.cfg.branch.code || this.cfg.branch.id), YYYY: String(d.getUTCFullYear()), YY: String(d.getUTCFullYear()).slice(2),
      MM: String(d.getUTCMonth() + 1).padStart(2, '0'), DD: String(d.getUTCDate()).padStart(2, '0'), WW: String(w.w).padStart(2, '0'), SHIFT: this._shift().name[0] };
    return n.format.replace(/\{([A-Z]+)\}/g, (_, k) => map[k] ?? '');
  }

  // commit=false previews without consuming a number. Atomic in the DB via UPDLOCK/HOLDLOCK (q.usp_NextTicketNumber).
  nextTicketNo(service, series, commit = true, peek = 0, sessionId = null) {
    const n = this.numberingOf(service);
    const scopeId = n.scope === 'BRANCH' ? 'B' : n.scope === 'SESSION' && sessionId ? `P${sessionId}` : `S${service.id}`;
    const eff = n.separatePrioritySeries ? series : 'R';
    const epoch = this.epochs.get(scopeId) || 0;
    const base = `${scopeId}|${this.periodKey(n.resetPolicy)}|e${epoch}`;
    const key = `${base}|${eff}`;
    // only tickets of the same counting period can clash; leftovers from an earlier period are closed by the end-of-day job
    const open = new Set([...this.tickets.values()].filter(t => t.cKey === base && ['WAITING', 'CALLED', 'SERVING'].includes(t.status)).map(t => t.ticketNo));
    let cur = this.counters.has(key) ? this.counters.get(key) : n.startAt - 1;
    const limit = (n.max != null ? n.max - n.startAt + 1 : 0) + 100000;
    let out = null, produced = 0;
    for (let i = 0; i < limit && produced <= peek; i++) {
      cur += 1;
      if (n.max != null && cur > n.max) cur = n.startAt;
      if (n.skipContaining.some(x => String(cur).includes(String(x)))) continue;
      const no = this.renderNumber(service, series, n, cur);
      if (open.has(no)) continue;                      // never duplicate a number that is still in use (wrap-around safe)
      out = no; produced++;
      if (produced > peek) break;
    }
    if (out == null) throw httpErr(409, 'No free ticket number: widen the range or lower the skip list');
    if (commit) { this.counters.set(key, cur); this.lastCKey = base; }
    return out;
  }

  previewNumbers(serviceId, series = 'R', count = 5, draft = null) {
    const svc = this._service(serviceId); const res = []; const saved = svc.numbering;
    if (draft) svc.numbering = this.validateNumbering(draft);   // try unsaved settings without keeping them
    try { for (let i = 0; i < count; i++) res.push(this.nextTicketNo(svc, series, false, i)); } finally { svc.numbering = saved; }
    return res;
  }

  validateNumbering(n) {
    const m = { ...DEFAULT_NUMBERING, ...n };
    if (typeof m.format !== 'string' || !m.format.includes('{NNN}')) throw httpErr(400, 'Format must contain {NNN}');
    for (const t of m.format.matchAll(/\{([A-Z]+)\}/g)) if (!TOKENS.includes(t[1])) throw httpErr(400, `Unknown token {${t[1]}}`);
    if (m.format.length > 40) throw httpErr(400, 'Format is too long (40 max)');
    if (!Number.isInteger(m.pad) || m.pad < 1 || m.pad > 9) throw httpErr(400, 'Digits must be 1 to 9');
    if (!Number.isInteger(m.startAt) || m.startAt < 0) throw httpErr(400, 'Start must be 0 or more');
    if (!RESET_POLICIES.includes(m.resetPolicy)) throw httpErr(400, 'Unknown reset policy');
    if (!['SERVICE', 'BRANCH', 'SESSION'].includes(m.scope)) throw httpErr(400, 'Unknown scope');
    if (m.max != null && (!Number.isInteger(m.max) || m.max < m.startAt)) throw httpErr(400, 'Max must be at least the start number');
    if (!Array.isArray(m.skipContaining) || m.skipContaining.some(x => !/^\d{1,3}$/.test(String(x)))) throw httpErr(400, 'Skip list must be digits');
    return m;
  }
  setNumbering(serviceId, n) { const svc = this._service(serviceId); svc.numbering = this.validateNumbering(n); this._emit('numbering.changed', null, { serviceId }); return svc.numbering; }
  resetNumbering(serviceId) { const svc = this._service(serviceId); const n = this.numberingOf(svc); const scopeId = n.scope === 'BRANCH' ? 'B' : `S${svc.id}`;
    this.epochs.set(scopeId, (this.epochs.get(scopeId) || 0) + 1); this._emit('numbering.reset', null, { serviceId, scope: scopeId }); return { ok: true }; }

  validateCallOrder(list) {
    if (!Array.isArray(list) || !list.length) throw httpErr(400, 'Call order needs at least one rule');
    const seen = new Set();
    for (const r of list) {
      if (!CALL_RULES.includes(r.rule)) throw httpErr(400, `Unknown rule ${r.rule}`);
      if (seen.has(r.rule)) throw httpErr(400, `Rule ${r.rule} listed twice`); seen.add(r.rule);
      if (r.rule === 'APPOINTMENT_DUE' && !(r.leadMinutes >= 0 && r.leadMinutes <= 240)) throw httpErr(400, 'Lead minutes must be 0 to 240');
      if (r.rule === 'WAIT_OVER' && !(r.maxWaitMinutes >= 1 && r.maxWaitMinutes <= 600)) throw httpErr(400, 'Max wait must be 1 to 600 minutes');
      if (r.rule === 'FIFO' && !['OLDEST_FIRST', 'NEWEST_FIRST'].includes(r.tiebreak || 'OLDEST_FIRST')) throw httpErr(400, 'Unknown tiebreak');
    }
    return list.map(r => ({ ...r, enabled: r.enabled !== false }));
  }
  setCallOrder(list) { this.cfg.callOrder = this.validateCallOrder(list); this._emit('callorder.changed', null); return this.cfg.callOrder; }

  issue({ serviceId, priorityClass = 'NONE', patientName = null, mobile = null, channel = 'KIOSK', appointmentSlot = null, checkedIn = true, providerSessionId = null, patientId = null, appointmentId = null, prefix = null, clientRef = null, issuedOfflineAt = null }) {
    if (clientRef) { for (const x of this.tickets.values()) if (x.clientRef === clientRef) return this.view(x); } // replays from an offline desk never create a second number
    const service = this._service(serviceId);
    const cls = this.cfg.priorityClasses[priorityClass];
    if (!cls) throw httpErr(400, 'Unknown priority class');
    const series = priorityClass === 'NONE' ? 'R' : 'P';
    const t = {
      clientRef, issuedOfflineAt,
      id: ++this.seq + 1000, ticketNo: this.nextTicketNo(prefix ? { ...service, prefix } : service, series, true, 0, providerSessionId), serviceId, providerSessionId, patientId, appointmentId, priorityClass,
      patientName, mobile, channel, status: 'WAITING', cKey: this.lastCKey, createdAt: this.now(),
      appointmentSlot: appointmentSlot ? new Date(appointmentSlot) : null, checkedIn,
      servicePointId: null, calledAt: null, startedAt: null, endedAt: null, recalls: 0,
    };
    this.tickets.set(t.id, t);
    this._emit('ticket.issued', t);
    return this.view(t);
  }

  waiting(serviceIds, sessionId = undefined) {
    return [...this.tickets.values()].filter(t => t.status === 'WAITING' && t.checkedIn && serviceIds.includes(t.serviceId)
      && (sessionId === undefined || sessionId === null ? true : t.providerSessionId === sessionId));
  }

  // Walks cfg.callOrder top to bottom; the first enabled rule that finds a ticket wins. Returns { ticket, rule } or null.
  pick(serviceIds, sessionId = null) {
    const cands = this.waiting(serviceIds, sessionId);
    if (!cands.length) return null;
    const now = this.now().getTime();
    const byAge = (a, b) => a.createdAt - b.createdAt || a.id - b.id;
    const pcOf = t => this.cfg.priorityClasses[t.priorityClass];
    const rank = t => pcOf(t).rank;
    const order = [...this.cfg.callOrder];
    if (!order.some(r => r.rule === 'FIFO' && r.enabled !== false)) order.push({ rule: 'FIFO', enabled: true });   // safety net: nobody is ever stuck
    const lead = (order.find(r => r.rule === 'APPOINTMENT_DUE') || {}).leadMinutes ?? this.cfg.appointmentLeadMinutes;
    const horizon = now + lead * 60000;
    const future = t => t.appointmentSlot && t.appointmentSlot.getTime() > horizon;
    const pool = (() => { const r = cands.filter(t => !future(t)); return r.length ? r : cands; })();

    for (const r of order) {
      if (r.enabled === false) continue;
      let t = null;
      if (r.rule === 'EMERGENCY') t = cands.filter(x => rank(x) === 0 && pcOf(x).ratioEvery == null && x.priorityClass !== 'NONE').sort(byAge)[0];
      else if (r.rule === 'APPOINTMENT_DUE') t = cands.filter(x => x.appointmentSlot && x.appointmentSlot.getTime() <= horizon).sort((a, b) => a.appointmentSlot - b.appointmentSlot || a.id - b.id)[0];
      else if (r.rule === 'WAIT_OVER') t = pool.filter(x => (now - x.createdAt.getTime()) / 60000 >= r.maxWaitMinutes).sort(byAge)[0];
      else if (r.rule === 'PRIORITY_RATIO') {
        const prio = pool.filter(x => x.priorityClass !== 'NONE').sort((a, b) => rank(a) - rank(b) || byAge(a, b));
        const reg = pool.filter(x => x.priorityClass === 'NONE');
        if (prio.length) {
          const every = pcOf(prio[0]).ratioEvery ?? 2;
          const served = serviceIds.reduce((m, s) => Math.max(m, this.ratio.get(s) || 0), 0);
          if (!reg.length || served >= every) t = prio[0];
        }
      } else if (r.rule === 'FIFO') {
        const reg = pool.filter(x => x.priorityClass === 'NONE').sort(byAge); const src = reg.length ? reg : pool.slice().sort((a, b) => rank(a) - rank(b) || byAge(a, b));
        t = (r.tiebreak === 'NEWEST_FIRST' ? src.slice().reverse() : src)[0];
      }
      if (t) return { ticket: t, rule: RULE_CODES[r.rule] };
    }
    return null;
  }

  callNext(servicePointId) {
    const sp = this._point(servicePointId);
    if (sp.status === 'CLOSED') throw httpErr(409, 'Service point is closed');
    if (sp.currentTicketId) throw httpErr(409, 'Finish the current ticket first');
    const res = this.pick(sp.serves, sp.sessionId ?? null);
    if (!res) return null;
    const t = res.ticket;
    const isPrio = t.priorityClass !== 'NONE';
    this.ratio.set(t.serviceId, isPrio ? 0 : (this.ratio.get(t.serviceId) || 0) + 1);
    t.status = 'CALLED'; t.servicePointId = sp.id; t.calledAt = this.now();
    sp.currentTicketId = t.id; sp.status = 'BUSY';
    this._emit('ticket.called', t, { rule: res.rule, servicePoint: sp.name });
    return { ...this.view(t), rule: res.rule };
  }

  recall(servicePointId) {
    const sp = this._point(servicePointId); const t = this.tickets.get(sp.currentTicketId);
    if (!t) throw httpErr(409, 'Nothing to recall');
    t.recalls++; this._emit('ticket.recalled', t, { servicePoint: sp.name }); return this.view(t);
  }
  start(servicePointId) {
    const sp = this._point(servicePointId); const t = this._current(sp);
    if (t.status !== 'CALLED') throw httpErr(409, 'Ticket not in CALLED state');
    t.status = 'SERVING'; t.startedAt = this.now(); this._emit('ticket.started', t); return this.view(t);
  }
  complete(servicePointId) {
    const sp = this._point(servicePointId); const t = this._current(sp);
    if (t.status !== 'SERVING' && t.status !== 'CALLED') throw httpErr(409, 'Ticket not active');
    t.status = 'DONE'; t.endedAt = this.now(); this._release(sp);
    const from = t.startedAt || t.calledAt; const mins = (t.endedAt - from) / 60000;
    const arr = this.durations.get(t.serviceId) || []; arr.push(Math.max(mins, 0.5)); if (arr.length > 20) arr.shift(); this.durations.set(t.serviceId, arr);
    this._emit('ticket.done', t); return this.view(t);
  }
  noShow(servicePointId) {
    const sp = this._point(servicePointId); const t = this._current(sp);
    if (t.status !== 'CALLED') throw httpErr(409, 'Only a called ticket can be a no-show');
    t.status = 'NO_SHOW'; t.endedAt = this.now(); this._release(sp); this._emit('ticket.noshow', t); return this.view(t);
  }
  cancel(ticketId) {
    const t = this.tickets.get(ticketId); if (!t) throw httpErr(404, 'Ticket not found');
    if (t.status !== 'WAITING') throw httpErr(409, 'Only waiting tickets can be cancelled');
    t.status = 'CANCELLED'; t.endedAt = this.now(); this._emit('ticket.cancelled', t); return this.view(t);
  }
  setPointStatus(id, status) {
    const sp = this._point(id); if (!['OPEN', 'CLOSED', 'PAUSED'].includes(status)) throw httpErr(400, 'Bad status');
    if (sp.currentTicketId && status !== 'OPEN') throw httpErr(409, 'Finish the current ticket first');
    sp.status = status; this._emit('room.status', null, { servicePoint: sp.name, status }); return sp;
  }

  addService({ code, name, prefix, priorityPrefix = 'P', pad = 3, startAt = 1, numbering }) {
    const id = Math.max(0, ...this.cfg.services.map(x => x.id)) + 1;
    const sv = { id, code, name, prefix: prefix || code, priorityPrefix, pad, startAt, ...(numbering ? { numbering: this.validateNumbering(numbering) } : {}) };
    this.cfg.services.push(sv); return sv;
  }
  addPoint({ name, serves = [] }) {
    const id = Math.max(0, ...this.points.keys()) + 1; const p = { id, name, serves, status: 'OPEN', currentTicketId: null, sessionId: null };
    this.points.set(id, p); this.cfg.servicePoints.push({ id, name, serves }); return p;
  }
  assignSession(pointId, sessionId) { const sp = this._point(pointId); if (sp.currentTicketId) throw httpErr(409, 'Finish the current ticket first'); sp.sessionId = sessionId; return sp; }
  _point(id) { const sp = this.points.get(id); if (!sp) throw httpErr(404, 'Unknown service point'); return sp; }
  _current(sp) { const t = this.tickets.get(sp.currentTicketId); if (!t) throw httpErr(409, 'No active ticket'); return t; }
  _release(sp) { sp.currentTicketId = null; sp.status = 'OPEN'; }

  etaMinutes(t) {
    if (t.status !== 'WAITING') return 0;
    const ahead = this.waiting([t.serviceId]).filter(x => x.id !== t.id && (x.createdAt < t.createdAt || (x.createdAt.getTime() === t.createdAt.getTime() && x.id < t.id) || (x.priorityClass !== 'NONE' && t.priorityClass === 'NONE'))).length;
    const open = [...this.points.values()].filter(p => p.serves.includes(t.serviceId) && p.status !== 'CLOSED').length || 1;
    const d = this.durations.get(t.serviceId); const avg = d && d.length ? d.reduce((a, b) => a + b, 0) / d.length : this.cfg.defaultServiceMinutes;
    return Math.round(((ahead + 1) * avg) / open);
  }

  view(t) {
    const sp = t.servicePointId ? this.points.get(t.servicePointId) : null;
    return { id: t.id, ticketNo: t.ticketNo, serviceId: t.serviceId, priorityClass: t.priorityClass, status: t.status,
      patientName: t.patientName, channel: t.channel, servicePoint: sp ? sp.name : null, servicePointId: t.servicePointId, providerSessionId: t.providerSessionId ?? null, patientId: t.patientId ?? null, appointmentId: t.appointmentId ?? null,
      createdAt: t.createdAt, calledAt: t.calledAt, etaMinutes: this.etaMinutes(t),
      position: t.status === 'WAITING' ? this.waiting([t.serviceId]).filter(x => (x.createdAt < t.createdAt || (x.createdAt.getTime() === t.createdAt.getTime() && x.id < t.id))).length + 1 : 0 };
  }

  board() {
    return {
      now: this.now().toISOString(),
      rooms: [...this.points.values()].map(p => ({ id: p.id, name: p.name, status: p.status, serves: p.serves,
        current: p.currentTicketId ? this.view(this.tickets.get(p.currentTicketId)) : null })),
      waiting: this.cfg.services.map(s => ({ serviceId: s.id, service: s.name,
        tickets: this.waiting([s.id]).sort((a, b) => a.createdAt - b.createdAt).map(t => this.view(t)) })),
    };
  }
}

function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
module.exports = { QueueEngine, DEFAULT_CONFIG, DEFAULT_NUMBERING, httpErr };
