'use strict';
// Organization structure: branches, clinics, rooms, services, doctors (multi-clinic), secretary assignments, schedules, daily sessions.
module.exports = function install(core) {
  const { db, engine, httpErr, ADMIN, STAFF } = core;
  Object.assign(db, { branches: [], clinics: [], rooms: [], providers: [], assignments: [], schedules: [], sessions: [] });
  const tid = u => u.tenantId;
  const mine = (coll, u) => coll.filter(x => x.tenantId === tid(u));
  const adm = { roles: ADMIN };
  const PERMS = ['book', 'checkIn', 'callNext', 'reschedule', 'uploads', 'billing'];

  // ---- Branches, clinics ----
  core.route('GET', '/api/org/branches', { roles: STAFF }, ({ user }) => ({ branches: mine(db.branches, user) }));
  core.route('POST', '/api/org/branches', adm, ({ user, body }) => { core.need(body, ['name']); const b = { id: core.id('B'), tenantId: tid(user), code: body.code ? String(body.code).toUpperCase() : null, name: body.name, address: body.address || '' }; db.branches.push(b); core.audit(user, 'branch.create', b.id); return [201, b]; });
  core.route('GET', '/api/org/clinics', { roles: STAFF }, ({ user, query }) => ({ clinics: mine(db.clinics, user).filter(c => !query.branchId || c.branchId === query.branchId) }));
  core.route('POST', '/api/org/clinics', adm, ({ user, body }) => {
    core.need(body, ['name', 'branchId']); core.find(mine(db.branches, user), body.branchId, 'Branch');
    const type = body.type || 'PRIVATE'; if (!['PRIVATE', 'SHARED', 'SERVICE'].includes(type)) throw httpErr(400, 'Clinic type must be PRIVATE, SHARED or SERVICE');
    const c = { id: core.id('C'), tenantId: tid(user), code: body.code ? String(body.code).toUpperCase() : null, branchId: body.branchId, name: body.name, type }; db.clinics.push(c); core.audit(user, 'clinic.create', c.id); return [201, c];
  });

  // ---- Rooms and services (backed by the queue engine) ----
  core.route('GET', '/api/org/rooms', { roles: STAFF }, ({ user }) => ({ rooms: [...engine.points.values()].map(p => ({ id: p.id, name: p.name, serves: p.serves, status: p.status, sessionId: p.sessionId ?? null, clinicId: (db.rooms.find(r => r.pointId === p.id) || {}).clinicId || null })) }));
  core.route('POST', '/api/org/rooms', adm, ({ user, body }) => {
    core.need(body, ['name']); if (body.clinicId) core.find(mine(db.clinics, user), body.clinicId, 'Clinic');
    const p = engine.addPoint({ name: body.name, serves: body.serves || [] }); db.rooms.push({ pointId: p.id, tenantId: tid(user), clinicId: body.clinicId || null }); core.audit(user, 'room.create', p.id); return [201, { id: p.id, name: p.name, serves: p.serves, clinicId: body.clinicId || null }];
  });
  core.route('POST', '/api/org/services', adm, ({ user, body }) => { core.need(body, ['code', 'name']); if (engine.cfg.services.some(s => s.code === body.code)) throw httpErr(409, 'Service code already exists'); const s = engine.addService(body); core.audit(user, 'service.create', s.id); return [201, s]; });

  // ---- Doctors (one person, several clinics) ----
  core.route('GET', '/api/providers', { roles: core.ROLES }, ({ user, query }) => ({ providers: mine(db.providers, user).filter(p => !query.clinicId || p.clinicIds.includes(query.clinicId)).map(p => user.role === 'PATIENT' ? { ...p, userId: null } : p) }));
  core.route('POST', '/api/providers', adm, ({ user, body }) => {
    core.need(body, ['name', 'prcNo']); if (!/^\d{5,8}$/.test(String(body.prcNo))) throw httpErr(400, 'PRC license number must be 5 to 8 digits');
    if (db.providers.some(p => p.prcNo === String(body.prcNo))) throw httpErr(409, 'A doctor with this PRC number already exists; link them to another clinic instead');
    (body.clinicIds || []).forEach(c => core.find(mine(db.clinics, user), c, 'Clinic'));
    const p = { id: core.id('D'), tenantId: tid(user), userId: body.userId || null, name: body.name, prcNo: String(body.prcNo), ptrNo: body.ptrNo || null, specialty: body.specialty || 'General', queuePrefix: (body.queuePrefix || body.name.replace(/[^A-Za-z]/g, '').slice(0, 3)).toUpperCase(), clinicIds: body.clinicIds || [], inPersonFee: body.inPersonFee ?? null, onlineFee: body.onlineFee ?? null };
    db.providers.push(p); core.audit(user, 'provider.create', p.id); return [201, p];
  });
  core.route('POST', '/api/providers/:id/clinics', adm, ({ user, params, body }) => { const p = core.find(mine(db.providers, user), params.id, 'Doctor'); core.find(mine(db.clinics, user), body.clinicId, 'Clinic'); if (!p.clinicIds.includes(body.clinicId)) p.clinicIds.push(body.clinicId); core.audit(user, 'provider.link', p.id, { clinicId: body.clinicId }); return p; });

  // ---- Secretaries (many to many with doctors) ----
  core.route('POST', '/api/assignments', adm, ({ user, body }) => {
    core.need(body, ['secretaryUserId', 'providerId']); const u = core.find(mine(db.users, user), body.secretaryUserId, 'User'); if (u.role !== 'SECRETARY') throw httpErr(400, 'That user is not a secretary'); core.find(mine(db.providers, user), body.providerId, 'Doctor');
    const perms = Object.fromEntries(PERMS.map(k => [k, body.permissions ? !!body.permissions[k] : k !== 'billing']));
    let a = db.assignments.find(x => x.secretaryUserId === u.id && x.providerId === body.providerId);
    if (a) a.permissions = perms; else { a = { id: core.id('A'), tenantId: tid(user), secretaryUserId: u.id, providerId: body.providerId, permissions: perms }; db.assignments.push(a); }
    core.audit(user, 'assignment.set', a.id, perms); return [201, a];
  });
  core.route('GET', '/api/assignments', { roles: STAFF }, ({ user }) => ({ assignments: user.role === 'SECRETARY' ? db.assignments.filter(a => a.secretaryUserId === user.id) : mine(db.assignments, user) }));
  core.route('DELETE', '/api/assignments/:id', adm, ({ user, params }) => { const i = db.assignments.findIndex(a => a.id === params.id); if (i < 0) throw httpErr(404, 'Not found'); db.assignments.splice(i, 1); core.audit(user, 'assignment.remove', params.id); return { ok: true }; });
  core.secretaryCan = (user, providerId, perm) => user.role !== 'SECRETARY' || db.assignments.some(a => a.secretaryUserId === user.id && a.providerId === providerId && a.permissions[perm]);

  // ---- Weekly schedule ----
  const hhmm = s => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  core.route('GET', '/api/providers/:id/schedules', { roles: STAFF.concat('PATIENT') }, ({ params }) => ({ schedules: db.schedules.filter(s => s.providerId === params.id) }));
  core.route('POST', '/api/providers/:id/schedules', adm, ({ user, params, body }) => {
    const p = core.find(mine(db.providers, user), params.id, 'Doctor'); core.need(body, ['clinicId', 'weekday', 'start', 'end']);
    if (!p.clinicIds.includes(body.clinicId)) throw httpErr(400, 'Doctor does not work at this clinic');
    if (!(body.weekday >= 0 && body.weekday <= 6) || !hhmm(body.start) || !hhmm(body.end) || body.start >= body.end) throw httpErr(400, 'Check weekday (0-6) and times (HH:MM, start before end)');
    const clash = db.schedules.find(s => s.providerId === p.id && s.weekday === body.weekday && s.start < body.end && body.start < s.end);   // one doctor cannot be at two places at once
    if (clash) throw httpErr(409, `Overlaps another schedule (${clash.start}-${clash.end}) for this doctor`);
    const s = { id: core.id('S'), tenantId: tid(user), providerId: p.id, clinicId: body.clinicId, weekday: body.weekday, start: body.start, end: body.end, slotMinutes: body.slotMinutes || 15, capacity: body.capacity || 1, mode: body.mode || 'IN_PERSON', roomId: body.roomId || null, serviceId: body.serviceId || 1 };
    if (!['IN_PERSON', 'ONLINE', 'BOTH'].includes(s.mode)) throw httpErr(400, 'Mode must be IN_PERSON, ONLINE or BOTH');
    db.schedules.push(s); core.audit(user, 'schedule.create', s.id); return [201, s];
  });

  // ---- Daily sessions ----
  core.route('POST', '/api/sessions', { roles: ['SECRETARY', 'DOCTOR', ...ADMIN] }, ({ user, body }) => {
    core.need(body, ['providerId', 'clinicId', 'date']); const p = core.find(mine(db.providers, user), body.providerId, 'Doctor');
    if (!p.clinicIds.includes(body.clinicId)) throw httpErr(400, 'Doctor does not work at this clinic');
    if (user.role === 'DOCTOR' && p.userId !== user.id) throw httpErr(403, 'You can only manage your own sessions');
    if (!core.secretaryCan(user, p.id, 'book')) throw httpErr(403, 'You are not assigned to this doctor');
    const s = { id: core.id('X'), tenantId: tid(user), providerId: p.id, clinicId: body.clinicId, date: body.date, roomId: body.roomId || null, serviceId: body.serviceId || 1, status: 'PLANNED', delayMinutes: 0, openedAt: null };
    db.sessions.push(s); return [201, s];
  });
  core.route('GET', '/api/sessions', { roles: STAFF.concat('PATIENT') }, ({ user, query }) => ({ sessions: db.sessions.filter(s => (!query.date || s.date === query.date) && (!query.providerId || s.providerId === query.providerId) && (!query.clinicId || s.clinicId === query.clinicId)) }));
  const getSession = (user, id) => { const s = core.find(db.sessions, id, 'Session'); const p = db.providers.find(x => x.id === s.providerId);
    if (user.role === 'DOCTOR' && p.userId !== user.id) throw httpErr(403, 'This is not your session'); return [s, p]; };
  core.route('POST', '/api/sessions/:id/open', { roles: ['SECRETARY', 'DOCTOR', ...ADMIN] }, ({ user, params, body }) => {
    const [s, p] = getSession(user, params.id); if (!core.secretaryCan(user, p.id, 'callNext')) throw httpErr(403, 'You are not assigned to this doctor');
    if (!['PLANNED', 'PAUSED'].includes(s.status)) throw httpErr(409, `Session is ${s.status.toLowerCase()}`);
    const roomId = body.roomId || s.roomId; if (!roomId) throw httpErr(400, 'Choose a room');
    const busy = db.sessions.find(x => x.id !== s.id && x.status === 'OPEN' && (x.providerId === p.id || x.roomId === roomId));
    if (busy) throw httpErr(409, busy.providerId === p.id ? 'This doctor already has an open session at another clinic or room' : 'That room already has an open session');
    engine.assignSession(roomId, s.id); s.roomId = roomId; s.status = 'OPEN'; s.openedAt = core.nowIso(); core.audit(user, 'session.open', s.id); engine._emit('session.changed', null, { sessionId: s.id, status: s.status }); return s;
  });
  core.route('POST', '/api/sessions/:id/delay', { roles: ['SECRETARY', 'DOCTOR', ...ADMIN] }, ({ user, params, body }) => {
    const [s, p] = getSession(user, params.id); if (!(body.minutes >= 0 && body.minutes <= 480)) throw httpErr(400, 'Minutes must be 0 to 480');
    s.delayMinutes = body.minutes; const waiting = engine.waiting([s.serviceId], s.id);
    for (const t of waiting) if (t.mobile) core.notify('SMS', t.mobile, 'doctor.delay', { ticketNo: t.ticketNo, minutes: body.minutes, doctor: p.name });
    core.audit(user, 'session.delay', s.id, { minutes: body.minutes }); engine._emit('session.changed', null, { sessionId: s.id, delay: s.delayMinutes }); return { ...s, notified: waiting.filter(t => t.mobile).length };
  });
  core.route('POST', '/api/sessions/:id/close', { roles: ['SECRETARY', 'DOCTOR', ...ADMIN] }, ({ user, params }) => {
    const [s, p] = getSession(user, params.id); if (s.status === 'CLOSED') throw httpErr(409, 'Already closed');
    const point = engine.points.get(s.roomId); if (point && point.currentTicketId) throw httpErr(409, 'Finish the current patient first');
    const leftover = engine.waiting([s.serviceId], s.id); for (const t of leftover) { t.status = 'CANCELLED'; t.endedAt = core.now(); if (t.mobile) core.notify('SMS', t.mobile, 'session.closed', { ticketNo: t.ticketNo, doctor: p.name }); }
    if (point) point.sessionId = null; s.status = 'CLOSED'; core.audit(user, 'session.close', s.id, { cancelled: leftover.length }); engine._emit('session.changed', null, { sessionId: s.id, status: 'CLOSED' }); return { ...s, cancelledTickets: leftover.length };
  });
  core.route('POST', '/api/sessions/:id/tickets', { roles: STAFF.concat('PATIENT') }, ({ user, params, body }) => {
    const s = core.find(db.sessions, params.id, 'Session'); const p = db.providers.find(x => x.id === s.providerId);
    if (s.status !== 'OPEN') throw httpErr(409, 'This doctor is not taking patients right now');
    if (user.role === 'SECRETARY' && !core.secretaryCan(user, p.id, 'book')) throw httpErr(403, 'You are not assigned to this doctor');
    const t = engine.issue({ serviceId: s.serviceId, priorityClass: body.priorityClass || 'NONE', patientName: body.patientName || user.name || null, mobile: body.mobile || null, channel: user.role === 'PATIENT' ? 'APP' : 'DESK', providerSessionId: s.id, prefix: p.queuePrefix, patientId: body.patientId || null });
    return [201, t];
  });
  // Who may operate which room: doctors only their own open session; secretaries only for assigned doctors with callNext permission.
  core.canOperatePoint = (user, pointId) => {
    const p = engine.points.get(pointId); const s = p && p.sessionId ? db.sessions.find(x => x.id === p.sessionId) : null;
    if (user.role === 'DOCTOR') { if (!s) return false; return db.providers.find(x => x.id === s.providerId).userId === user.id; }
    if (user.role === 'SECRETARY') return s ? core.secretaryCan(user, s.providerId, 'callNext') : false;
    return true;
  };
};
