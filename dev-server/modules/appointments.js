'use strict';
// Appointments: slots from the doctor's schedule, booking rules, cancel/reschedule, check-in window, late arrivals, no-show strikes, waitlist, reminders.
module.exports = function install(core) {
  const { db, engine, httpErr, ADMIN, STAFF } = core;
  Object.assign(db, { appointments: [], waitlist: [] });
  db.bookingSettings = { cancelHoursFree: 2, minLeadMinutes: 30, maxDaysAhead: 60, checkInBeforeMin: 60, checkInAfterMin: 15, noShowStrikes: 3, noShowWindowDays: 90, noShowAction: 'DESK_ONLY', holdMinutes: 15, offerMinutes: 15 };
  const S = () => db.bookingSettings; const off = () => (engine.cfg.utcOffsetMinutes || 0) * 60000;
  const toUtc = (date, time) => new Date(Date.parse(`${date}T${time}:00Z`) - off());                // branch-local date+time -> UTC
  const localDate = d => new Date(d.getTime() + off()).toISOString().slice(0, 10);
  const weekday = date => new Date(`${date}T00:00:00Z`).getUTCDay();
  const mins = hm => +hm.slice(0, 2) * 60 + +hm.slice(3);
  const hm = n => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  const live = a => ['BOOKED', 'PENDING_PAYMENT', 'CHECKED_IN'].includes(a.status);

  function slotsFor(providerId, clinicId, date) {
    const out = []; for (const sch of db.schedules.filter(s => s.providerId === providerId && s.clinicId === clinicId && s.weekday === weekday(date))) {
      for (let m = mins(sch.start); m + sch.slotMinutes <= mins(sch.end); m += sch.slotMinutes) {
        const start = toUtc(date, hm(m)); const taken = db.appointments.filter(a => a.providerId === providerId && a.clinicId === clinicId && a.start === start.toISOString() && live(a)).length;
        const sess = db.sessions.find(x => x.providerId === providerId && x.clinicId === clinicId && x.date === date && x.status === 'CANCELLED');
        out.push({ time: hm(m), start: start.toISOString(), capacity: sch.capacity, taken, available: !sess && taken < sch.capacity && start.getTime() >= core.now().getTime() + S().minLeadMinutes * 60000, mode: sch.mode, scheduleId: sch.id, fee: { IN_PERSON: null, ONLINE: null }[0] ?? null });
      }
    } return out;
  }
  const strikes = userId => db.appointments.filter(a => a.userId === userId && a.status === 'NO_SHOW' && Date.parse(a.start) > core.now().getTime() - S().noShowWindowDays * 86400000).length;
  const view = a => ({ ...a });

  core.route('GET', '/api/providers/:id/slots', { roles: core.ROLES }, ({ params, query }) => {
    core.need(query, ['clinicId', 'date']); core.find(db.providers, params.id, 'Doctor'); if (!/^\d{4}-\d{2}-\d{2}$/.test(query.date)) throw httpErr(400, 'Date must be YYYY-MM-DD');
    return { slots: slotsFor(params.id, query.clinicId, query.date) };
  });

  function book(user, body) {
    core.need(body, ['providerId', 'clinicId', 'date', 'time']); const prov = core.find(db.providers, body.providerId, 'Doctor');
    const slot = slotsFor(prov.id, body.clinicId, body.date).find(s => s.time === body.time); if (!slot) throw httpErr(400, 'There is no such slot in this doctor\'s schedule');
    const mode = body.mode || (slot.mode === 'BOTH' ? 'IN_PERSON' : slot.mode); if (slot.mode !== 'BOTH' && slot.mode !== mode) throw httpErr(400, `This slot is ${slot.mode === 'ONLINE' ? 'online only' : 'in person only'}`);
    const now = core.now().getTime(); const startMs = Date.parse(slot.start);
    if (startMs < now + S().minLeadMinutes * 60000) throw httpErr(400, `Book at least ${S().minLeadMinutes} minutes ahead`); if (startMs > now + S().maxDaysAhead * 86400000) throw httpErr(400, `You can book up to ${S().maxDaysAhead} days ahead`);
    if (slot.taken >= slot.capacity) throw httpErr(409, 'This slot was just taken. Pick another or join the waitlist.');
    let userId = null, patientId = body.patientId || null, name = body.patientName || null, mobile = body.mobile || null;
    if (user.role === 'PATIENT') { userId = user.id; const u = db.users.find(x => x.id === user.id); name = name || u.name; mobile = mobile || u.mobile;
      if (patientId && !db.patients.some(p => p.id === patientId && p.accountUserId === user.id)) throw httpErr(403, 'That patient record is not yours');
      if (S().noShowAction === 'DESK_ONLY' && strikes(userId) >= S().noShowStrikes) throw httpErr(403, 'Too many missed appointments. Please book at the clinic desk.'); }
    else { if (!core.secretaryCan(user, prov.id, 'book')) throw httpErr(403, 'You are not assigned to this doctor'); if (patientId) core.find(db.patients, patientId, 'Patient'); }
    if (!patientId && !name) throw httpErr(400, 'Patient name is required');
    const same = db.appointments.find(a => live(a) && a.start === slot.start && ((userId && a.userId === userId) || (patientId && a.patientId === patientId))); if (same) throw httpErr(409, 'This patient already has an appointment at that time');
    const needsPay = mode === 'ONLINE'; const fee = mode === 'ONLINE' ? prov.onlineFee : prov.inPersonFee;
    const a = { id: core.id('AP'), tenantId: prov.tenantId, providerId: prov.id, clinicId: body.clinicId, start: slot.start, date: body.date, time: body.time, mode, userId, patientId, patientName: name, mobile: mobile ? core.normMobile ? core.normMobile(mobile) : mobile : null, note: body.note || '', fee: fee ?? 0,
      status: needsPay && fee > 0 ? 'PENDING_PAYMENT' : 'BOOKED', holdUntil: needsPay && fee > 0 ? new Date(now + S().holdMinutes * 60000).toISOString() : null, ticketId: null, reminders: [], createdAt: core.nowIso(), createdBy: user.id };
    db.appointments.push(a); core.audit(user, 'appointment.book', a.id);
    if (a.status === 'BOOKED' && a.mobile) core.notify('SMS', a.mobile, 'appointment.confirmed', { when: `${a.date} ${a.time}`, doctor: prov.name });
    return a;
  }
  core.route('POST', '/api/appointments', { roles: ['PATIENT', 'SECRETARY', ...ADMIN] }, ({ user, body }) => [201, view(book(user, body))]);
  core.route('GET', '/api/me/appointments', { roles: ['PATIENT'] }, ({ user }) => ({ appointments: db.appointments.filter(a => a.userId === user.id).sort((x, y) => x.start.localeCompare(y.start)).map(view) }));
  core.route('GET', '/api/appointments', { roles: ['SECRETARY', 'DOCTOR', 'NURSE', ...ADMIN] }, ({ user, query }) => {
    const prov = user.role === 'DOCTOR' ? db.providers.find(p => p.userId === user.id) : null;
    return { appointments: db.appointments.filter(a => a.tenantId === user.tenantId && (!query.date || a.date === query.date) && (!query.providerId || a.providerId === query.providerId) && (user.role !== 'DOCTOR' || (prov && a.providerId === prov.id)) && (user.role !== 'SECRETARY' || core.secretaryCan(user, a.providerId, 'book'))).sort((x, y) => x.start.localeCompare(y.start)).map(view) };
  });

  const own = (user, a) => { if (user.role === 'PATIENT') { if (a.userId !== user.id) throw httpErr(404, 'Appointment not found'); } else if (user.role === 'SECRETARY' && !core.secretaryCan(user, a.providerId, 'reschedule')) throw httpErr(403, 'You are not allowed to change this doctor\'s appointments'); };
  function offerFreed(a) {                                  // BR: waitlist gets the freed slot, first come first served
    const w = db.waitlist.filter(x => x.status === 'WAITING' && x.providerId === a.providerId && x.clinicId === a.clinicId && x.date === a.date).sort((p, q) => p.createdAt.localeCompare(q.createdAt))[0];
    if (!w) return; w.status = 'OFFERED'; w.offer = { time: a.time, until: new Date(core.now().getTime() + S().offerMinutes * 60000).toISOString() };
    core.notify(w.userId ? 'PUSH' : 'SMS', w.userId || w.mobile, 'waitlist.offer', { when: `${a.date} ${a.time}`, minutes: S().offerMinutes });
  }
  core.route('POST', '/api/appointments/:id/cancel', { roles: ['PATIENT', 'SECRETARY', ...ADMIN] }, ({ user, params, body }) => {
    const a = core.find(db.appointments, params.id, 'Appointment'); own(user, a); if (!live(a) || a.status === 'CHECKED_IN') throw httpErr(409, `Appointment is ${a.status.toLowerCase().replace('_', ' ')}`);
    const hoursLeft = (Date.parse(a.start) - core.now().getTime()) / 3600000; const late = hoursLeft < S().cancelHoursFree;
    if (late && user.role === 'PATIENT' && a.fee > 0 && a.mode === 'ONLINE') a.refund = 'NONE'; else a.refund = a.fee > 0 && a.status === 'BOOKED' && a.mode === 'ONLINE' ? 'FULL' : null;   // refund policy for paid online bookings
    a.status = 'CANCELLED'; a.cancelledAt = core.nowIso(); core.audit(user, 'appointment.cancel', a.id, { late }); if (core.onAppointmentCancelled) core.onAppointmentCancelled(a); offerFreed(a); return { ...view(a), lateCancel: late };
  });
  core.route('POST', '/api/appointments/:id/reschedule', { roles: ['PATIENT', 'SECRETARY', ...ADMIN] }, ({ user, params, body }) => {
    const a = core.find(db.appointments, params.id, 'Appointment'); own(user, a); if (a.status !== 'BOOKED') throw httpErr(409, 'Only confirmed appointments can be moved'); core.need(body, ['date', 'time']);
    const slot = slotsFor(a.providerId, a.clinicId, body.date).find(s => s.time === body.time); if (!slot || !slot.available) throw httpErr(409, 'That slot is not available');
    const old = { ...a }; a.start = slot.start; a.date = body.date; a.time = body.time; a.reminders = []; core.audit(user, 'appointment.reschedule', a.id, { from: old.start }); offerFreed(old);
    if (a.mobile) core.notify('SMS', a.mobile, 'appointment.moved', { when: `${a.date} ${a.time}` }); return view(a);
  });

  // ---- Check-in: window -60 to +15 min of the slot; later arrivals become walk-ins unless staff override (BR-04, BR-96) ----
  core.route('POST', '/api/appointments/:id/checkin', { roles: ['PATIENT', 'SECRETARY', 'NURSE', ...ADMIN] }, ({ user, params, body }) => {
    const a = core.find(db.appointments, params.id, 'Appointment'); if (user.role === 'PATIENT' && a.userId !== user.id) throw httpErr(404, 'Appointment not found'); if (user.role === 'SECRETARY' && !core.secretaryCan(user, a.providerId, 'checkIn')) throw httpErr(403, 'You are not allowed to check in this doctor\'s patients');
    if (a.status === 'CHECKED_IN') return { ...view(a), ticket: engine.view(engine.tickets.get(a.ticketId)) }; if (a.status !== 'BOOKED') throw httpErr(409, `Appointment is ${a.status.toLowerCase().replace('_', ' ')}`);
    if (a.mode === 'ONLINE') throw httpErr(400, 'Online visits join through the video waiting room');
    const diff = (core.now().getTime() - Date.parse(a.start)) / 60000; let asWalkIn = false;
    if (diff < -S().checkInBeforeMin) throw httpErr(409, `Check-in opens ${S().checkInBeforeMin} minutes before your time`);
    if (diff > S().checkInAfterMin) { if (user.role === 'PATIENT') throw httpErr(409, 'Your slot has passed. Please see the front desk; you may be added as a walk-in.'); if (body.override) asWalkIn = false; else if (body.asWalkIn) asWalkIn = true; else throw httpErr(409, 'Late arrival: check in as walk-in (asWalkIn) or override');
      if (!body.override && !asWalkIn) throw httpErr(409, 'Late arrival'); asWalkIn = !!body.asWalkIn && !body.override; }
    const sess = db.sessions.find(s => s.providerId === a.providerId && s.clinicId === a.clinicId && s.date === a.date && s.status === 'OPEN'); if (!sess) throw httpErr(409, 'The doctor has not opened the clinic yet. Please wait.');
    if (body.geofenceOk === false) throw httpErr(403, 'Please check in when you are at the clinic');
    const prov = db.providers.find(p => p.id === a.providerId);
    const t = engine.issue({ serviceId: sess.serviceId, patientName: a.patientName, mobile: a.mobile, channel: user.role === 'PATIENT' ? 'APP' : 'DESK', appointmentSlot: asWalkIn ? null : a.start, providerSessionId: sess.id, prefix: prov.queuePrefix, patientId: a.patientId, appointmentId: a.id });
    a.status = 'CHECKED_IN'; a.ticketId = t.id; a.walkInConversion = asWalkIn; a.checkedInAt = core.nowIso(); core.audit(user, 'appointment.checkin', a.id, { asWalkIn }); return { ...view(a), ticket: t };
  });

  // ---- Waitlist ----
  core.route('POST', '/api/waitlist', { roles: ['PATIENT', 'SECRETARY', ...ADMIN] }, ({ user, body }) => {
    core.need(body, ['providerId', 'clinicId', 'date']); core.find(db.providers, body.providerId, 'Doctor'); if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date)) throw httpErr(400, 'Date must be YYYY-MM-DD'); if (user.role === 'SECRETARY' && !core.secretaryCan(user, body.providerId, 'book')) throw httpErr(403, 'You are not assigned to this doctor'); if (user.role === 'PATIENT' && db.waitlist.some(w => w.userId === user.id && w.providerId === body.providerId && w.date === body.date && ['WAITING', 'OFFERED'].includes(w.status))) throw httpErr(409, 'You are already on this waitlist');
    const free = slotsFor(body.providerId, body.clinicId, body.date).some(s => s.available); if (free) throw httpErr(409, 'There are still free slots on that day. Book one instead.');
    const w = { id: core.id('W'), providerId: body.providerId, clinicId: body.clinicId, date: body.date, userId: user.role === 'PATIENT' ? user.id : null, mobile: body.mobile || null, name: body.patientName || user.name, status: 'WAITING', createdAt: core.nowIso() }; db.waitlist.push(w); return [201, w];
  });
  core.route('POST', '/api/waitlist/:id/accept', { roles: ['PATIENT'] }, ({ user, params }) => {
    const w = core.find(db.waitlist, params.id, 'Waitlist entry'); if (w.userId !== user.id || w.status !== 'OFFERED') throw httpErr(404, 'No offer found');
    if (Date.parse(w.offer.until) < core.now().getTime()) { w.status = 'EXPIRED'; throw httpErr(410, 'The offer has expired'); }
    const a = book(user, { providerId: w.providerId, clinicId: w.clinicId, date: w.date, time: w.offer.time }); w.status = 'BOOKED'; return [201, view(a)];
  });

  // ---- Jobs: reminders (T-24h, T-1h), no-shows, expiring holds and offers. Admin can trigger; the server also runs them every minute. ----
  function runJobs() {
    const now = core.now().getTime(); const r = { reminders: 0, noShows: 0, expiredHolds: 0, expiredOffers: 0 };
    for (const a of db.appointments) {
      if (a.status === 'PENDING_PAYMENT' && a.holdUntil && Date.parse(a.holdUntil) < now) { a.status = 'EXPIRED'; r.expiredHolds++; offerFreed(a); }
      if (a.status === 'BOOKED') {
        const h = (Date.parse(a.start) - now) / 3600000;
        for (const [key, lim] of [['24h', 24], ['1h', 1]]) if (h <= lim && h > 0 && !a.reminders.includes(key) && a.mobile && !(key === '24h' && h < 2)) { a.reminders.push(key); core.notify('SMS', a.mobile, 'appointment.reminder', { when: `${a.date} ${a.time}`, in: key }); r.reminders++; }
        if (a.mode === 'IN_PERSON' && (now - Date.parse(a.start)) / 60000 > S().checkInAfterMin + 30) { a.status = 'NO_SHOW'; r.noShows++; core.audit(null, 'appointment.noshow', a.id); }
      }
    }
    for (const w of db.waitlist) if (w.status === 'OFFERED' && Date.parse(w.offer.until) < now) { w.status = 'EXPIRED'; r.expiredOffers++; }
    return r;
  }
  core.runAppointmentJobs = runJobs;
  core.route('POST', '/api/jobs/run', { roles: ADMIN }, () => runJobs());
  core.route('GET', '/api/settings/booking', { roles: STAFF }, () => db.bookingSettings);
  core.route('PUT', '/api/settings/booking', { roles: ADMIN }, ({ user, body }) => {
    const n = { ...db.bookingSettings }; for (const k of Object.keys(n)) if (body[k] !== undefined) n[k] = body[k];
    for (const k of ['cancelHoursFree', 'minLeadMinutes', 'maxDaysAhead', 'checkInBeforeMin', 'checkInAfterMin', 'noShowStrikes', 'noShowWindowDays', 'holdMinutes', 'offerMinutes']) if (!Number.isInteger(n[k]) || n[k] < 0 || n[k] > 100000) throw httpErr(400, `${k} must be a whole number of 0 or more`);
    if (!['DESK_ONLY', 'NONE'].includes(n.noShowAction)) throw httpErr(400, 'noShowAction must be DESK_ONLY or NONE'); db.bookingSettings = n; core.audit(user, 'settings.booking', null, n); return n;
  });
};
