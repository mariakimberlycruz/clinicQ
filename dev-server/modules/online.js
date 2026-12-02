'use strict';
// Online consultation: PayMongo checkout (prepay), signed webhook, refunds, self-hosted Jitsi rooms with per-visit tokens (no recording), waiting room, e-prescriptions.
const crypto = require('node:crypto');
module.exports = function install(core) {
  const { db, engine, httpErr, ADMIN } = core;
  Object.assign(db, { consults: [], onlinePayments: [], prescriptions: [], webhookSeen: new Set() });
  const env = process.env; const WEBHOOK_SECRET = () => core.webhookSecret || env.PAYMONGO_WEBHOOK_SECRET || (env.NODE_ENV === 'production' ? null : 'whsec_dev'); const JITSI = { host: env.JITSI_HOST || 'meet.example.org', appId: env.JITSI_APP_ID || 'clinicq', secret: env.JITSI_APP_SECRET || 'dev-jitsi-secret' };

  // ---- Gateway adapter: real PayMongo when PAYMONGO_SECRET_KEY is set, otherwise a local mock that behaves the same way ----
  core.gateway = core.gateway || {
    async createCheckout({ amountCents, description, reference, successUrl, cancelUrl }) {
      if (env.PAYMONGO_SECRET_KEY) {   // NOT exercised in tests: needs a real PayMongo test account
        const r = await fetch((env.PAYMONGO_URL || 'https://api.paymongo.com') + '/v1/checkout_sessions', { signal: AbortSignal.timeout(15000), method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(env.PAYMONGO_SECRET_KEY + ':').toString('base64') },
          body: JSON.stringify({ data: { attributes: { line_items: [{ currency: 'PHP', amount: amountCents, name: description, quantity: 1 }], payment_method_types: ['gcash', 'card', 'paymaya', 'grab_pay'], success_url: successUrl, cancel_url: cancelUrl, description, reference_number: reference, send_email_receipt: false } } }) });
        const j = await r.json(); if (!r.ok) throw httpErr(502, 'Payment provider error'); return { id: j.data.id, url: j.data.attributes.checkout_url };
      }
      if (env.NODE_ENV === 'production') throw httpErr(503, 'Online payment is not set up'); const id = 'cs_mock_' + crypto.randomBytes(6).toString('hex'); return { id, url: `/pay-mock.html?cs=${id}` };
    },
    async refund({ paymentRef, amountCents, reason }) {
      if (env.PAYMONGO_SECRET_KEY) { const r = await fetch((env.PAYMONGO_URL || 'https://api.paymongo.com') + '/v1/refunds', { signal: AbortSignal.timeout(15000), method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(env.PAYMONGO_SECRET_KEY + ':').toString('base64') }, body: JSON.stringify({ data: { attributes: { amount: amountCents, payment_id: paymentRef, reason: 'others', notes: reason } } }) }); if (!r.ok) throw httpErr(502, 'Refund failed at the payment provider'); }
      return { ok: true };
    },
  };
  const fee = a => Math.round(a.fee * 100);

  core.route('POST', '/api/online/checkout', { roles: ['PATIENT'] }, async ({ user, body }) => {
    const a = core.find(db.appointments, body.appointmentId, 'Appointment'); if (a.userId !== user.id) throw httpErr(404, 'Appointment not found'); if (a.mode !== 'ONLINE') throw httpErr(400, 'Only online visits are paid online');
    if (a.status !== 'PENDING_PAYMENT') throw httpErr(409, a.status === 'EXPIRED' ? 'The hold expired. Please book again.' : `Appointment is ${a.status.toLowerCase().replace('_', ' ')}`); if (Date.parse(a.holdUntil) < core.now().getTime()) throw httpErr(410, 'The hold expired. Please book again.');
    const okUrl = u => u === undefined || (typeof u === 'string' && /^(https?:\/\/|\/(?!\/))/.test(u)); if (!okUrl(body.successUrl) || !okUrl(body.cancelUrl)) throw httpErr(400, 'Return addresses must start with http(s):// or /'); const prov = db.providers.find(p => p.id === a.providerId); const cs = await core.gateway.createCheckout({ amountCents: fee(a), description: `Online consultation with ${prov.name}`, reference: a.id, successUrl: body.successUrl || '/paid.html', cancelUrl: body.cancelUrl || '/cancelled.html' });
    a.checkoutId = cs.id; return { checkoutId: cs.id, url: cs.url, amount: a.fee };
  });

  // ---- Webhook: signature (t=timestamp, te=test / li=live HMAC-SHA256 of "t.rawBody"), 5-minute tolerance, idempotent per event id ----
  const sigOk = (header, raw) => { if (!WEBHOOK_SECRET()) return false; const parts = Object.fromEntries(String(header || '').split(',').map(x => x.split('='))); if (!parts.t) return false; if (Math.abs(core.now().getTime() / 1000 - +parts.t) > 300) return false;
    const good = crypto.createHmac('sha256', WEBHOOK_SECRET()).update(`${parts.t}.${raw}`).digest('hex'); return [parts.te, parts.li].some(x => x && x.length === good.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(good))); };
  core.signWebhook = raw => { const t = Math.floor(core.now().getTime() / 1000); return `t=${t},te=${crypto.createHmac('sha256', WEBHOOK_SECRET()).update(`${t}.${raw}`).digest('hex')},li=`; };
  core.route('POST', '/api/webhooks/paymongo', {}, ({ headers, raw, body }) => {
    if (!sigOk(headers['paymongo-signature'], raw)) throw httpErr(401, 'Bad signature'); const ev = body.data; if (!ev || !ev.attributes) throw httpErr(400, 'Bad event');
    if (db.webhookSeen.has(ev.id)) return { ok: true, duplicate: true };   // remembered only after it was handled, so a failed delivery can be retried
    if (ev.attributes.type !== 'checkout_session.payment.paid') { db.webhookSeen.add(ev.id); return { ok: true, ignored: true }; }
    const data = ev.attributes.data.attributes; const ref = data.reference_number; const a = db.appointments.find(x => x.id === ref); if (!a) { db.webhookSeen.add(ev.id); return { ok: true, unknown: true }; }
    const amount = data.payments?.[0]?.attributes?.amount ?? data.line_items?.[0]?.amount; if (amount !== fee(a)) { core.audit(null, 'payment.mismatch', a.id, { expected: fee(a), got: amount }); throw httpErr(422, 'Amount does not match'); }
    if (a.status === 'EXPIRED' || a.status === 'CANCELLED') { a.needsRefund = true; core.audit(null, 'payment.late', a.id); db.webhookSeen.add(ev.id); return { ok: true, late: true }; }                       // paid after the hold ended: must be refunded
    db.webhookSeen.add(ev.id); a.status = 'BOOKED'; a.holdUntil = null; const p = { id: core.id('OP'), appointmentId: a.id, amountCents: amount, reference: data.payments?.[0]?.id || ev.id, at: core.nowIso(), refundedCents: 0, status: 'SUCCEEDED' }; db.onlinePayments.push(p); a.paymentId = p.id;
    core.audit(null, 'payment.paid', a.id, { amount }); if (a.mobile) core.notify('SMS', a.mobile, 'appointment.confirmed', { when: `${a.date} ${a.time}`, doctor: db.providers.find(x => x.id === a.providerId).name }); return { ok: true };
  });
  core.devPay = checkoutId => {                              // mock checkout "Pay" button (dev only): sends the same signed event the real provider would
    const a = db.appointments.find(x => x.checkoutId === checkoutId); if (!a) throw httpErr(404, 'Unknown checkout'); const raw = JSON.stringify({ data: { id: 'evt_' + crypto.randomBytes(5).toString('hex'), attributes: { type: 'checkout_session.payment.paid', data: { attributes: { reference_number: a.id, payments: [{ id: 'pay_' + crypto.randomBytes(5).toString('hex'), attributes: { amount: fee(a) } }] } } } } });
    return { raw, signature: core.signWebhook(raw) };
  };
  core.route('POST', '/api/online/mock-pay/:cs', {}, ({ params }) => { if (!core.devOtp) throw httpErr(404, 'Not found'); return core.devPay(params.cs); });

  core.onAppointmentCancelled = a => {                       // refund paid online bookings per policy (full unless cancelled late)
    if (a.mode !== 'ONLINE' || !a.paymentId) return; const p = db.onlinePayments.find(x => x.id === a.paymentId); if (!p || a.refund !== 'FULL') return;
    Promise.resolve(core.gateway.refund({ paymentRef: p.reference, amountCents: p.amountCents, reason: 'Cancelled by patient' })).then(() => { p.refundedCents = p.amountCents; p.status = 'REFUNDED'; core.audit(null, 'payment.refund.auto', a.id); });
  };

  // ---- Rooms (self-hosted Jitsi). A signed token per visit; recording is not enabled; the doctor is the moderator ----
  const consultOf = a => { let c = db.consults.find(x => x.appointmentId === a.id); if (!c) { c = { id: core.id('CN'), appointmentId: a.id, room: 'cq-' + crypto.randomBytes(9).toString('hex'), status: 'SCHEDULED', patientIn: null, doctorIn: null }; db.consults.push(c); } return c; };
  const roomToken = (c, name, moderator) => core.sign({ aud: 'jitsi', iss: JITSI.appId, sub: JITSI.host, room: c.room, moderator, context: { user: { name } }, features: { recording: false, livestreaming: false } }, 2 * 3600);   // signed with the same secret in dev; Jitsi uses its own secret in production
  const jitsiJwt = (c, name, moderator) => { const b = o => Buffer.from(JSON.stringify(o)).toString('base64url'); const now = Math.floor(core.now().getTime() / 1000); const h = b({ alg: 'HS256', typ: 'JWT' }); const p = b({ aud: 'jitsi', iss: JITSI.appId, sub: JITSI.host, room: c.room, exp: now + 7200, nbf: now - 10, context: { user: { name, moderator } }, moderator, features: { recording: false, livestreaming: false } }); return `${h}.${p}.${crypto.createHmac('sha256', JITSI.secret).update(`${h}.${p}`).digest('base64url')}`; };
  function access(user, a) {
    const prov = db.providers.find(p => p.id === a.providerId); const isDoc = user.role === 'DOCTOR' && prov.userId === user.id; const isPt = user.role === 'PATIENT' && a.userId === user.id;
    if (!isDoc && !isPt) throw httpErr(404, 'Appointment not found'); if (a.mode !== 'ONLINE') throw httpErr(400, 'This is not an online visit'); if (a.status !== 'BOOKED') throw httpErr(409, a.status === 'PENDING_PAYMENT' ? 'Payment is not complete yet' : `Appointment is ${a.status.toLowerCase().replace('_', ' ')}`);
    const mins = (core.now().getTime() - Date.parse(a.start)) / 60000; if (mins < -15) throw httpErr(409, 'The room opens 15 minutes before your time'); if (mins > 75) throw httpErr(410, 'This visit window has ended'); return { isDoc, prov };
  }
  core.route('POST', '/api/online/appointments/:id/join', { roles: ['PATIENT', 'DOCTOR'] }, ({ user, params }) => {
    const a = core.find(db.appointments, params.id, 'Appointment'); const { isDoc, prov } = access(user, a); const c = consultOf(a); const now = core.nowIso();
    if (isDoc) { c.doctorIn = now; if (c.status === 'SCHEDULED' || c.status === 'WAITING') c.status = c.patientIn ? 'WAITING' : 'SCHEDULED'; } else { c.patientIn = now; if (c.status === 'SCHEDULED') c.status = 'WAITING'; core.notify('PUSH', prov.userId, 'consult.waiting', { patient: a.patientName }); }
    const name = isDoc ? prov.name : a.patientName; const admitted = isDoc || c.status === 'IN_PROGRESS';
    return { status: c.status, admitted, url: admitted ? `https://${JITSI.host}/${c.room}?jwt=${jitsiJwt(c, name, isDoc)}` : null, recording: false, tips: 'Use headphones and a quiet place. This visit is not recorded.' };
  });
  core.route('POST', '/api/online/appointments/:id/admit', { roles: ['DOCTOR'] }, ({ user, params }) => { const a = core.find(db.appointments, params.id, 'Appointment'); access(user, a); const c = consultOf(a); if (!c.patientIn) throw httpErr(409, 'The patient has not joined yet'); c.status = 'IN_PROGRESS'; c.startedAt = core.nowIso(); return { status: c.status }; });
  core.route('POST', '/api/online/appointments/:id/end', { roles: ['DOCTOR'] }, ({ user, params }) => { const a = core.find(db.appointments, params.id, 'Appointment'); const prov = db.providers.find(p => p.id === a.providerId); if (prov.userId !== user.id) throw httpErr(404, 'Appointment not found'); if (a.status !== 'BOOKED') throw httpErr(409, `Appointment is ${a.status.toLowerCase().replace('_', ' ')}`); const c = consultOf(a); c.status = 'ENDED'; c.endedAt = core.nowIso(); a.status = 'DONE'; core.audit(user, 'consult.end', a.id); return { status: c.status }; });
  core.route('GET', '/api/online/waiting', { roles: ['DOCTOR'] }, ({ user }) => { const prov = db.providers.find(p => p.userId === user.id); return { waiting: db.consults.filter(c => c.status === 'WAITING').map(c => ({ c, a: db.appointments.find(x => x.id === c.appointmentId) })).filter(x => prov && x.a.providerId === prov.id).map(x => ({ appointmentId: x.a.id, patient: x.a.patientName, since: x.c.patientIn })) }; });
  core.markNoShowOnline = () => { for (const a of db.appointments) if (a.mode === 'ONLINE' && a.status === 'BOOKED' && (core.now().getTime() - Date.parse(a.start)) / 60000 > 75) { a.status = 'NO_SHOW'; } };

  // ---- E-prescriptions: PRC/PTR printed, verification code, public check (no patient details beyond initials) ----
  const code = id => crypto.createHmac('sha256', core.secret).update('rx:' + id).digest('hex').slice(0, 10).toUpperCase();
  core.route('POST', '/api/prescriptions', { roles: ['DOCTOR'] }, ({ user, body }) => {
    const prov = db.providers.find(p => p.userId === user.id); if (!prov) throw httpErr(403, 'No doctor profile for this login'); if (!prov.ptrNo) throw httpErr(400, 'Add your PTR number to your doctor profile before issuing prescriptions');
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 20) throw httpErr(400, 'Add 1 to 20 medicines'); for (const i of body.items) { if (!i.drug || !i.dose || !i.frequency) throw httpErr(400, 'Each medicine needs a name, dose and frequency'); }
    let patient = null; if (body.patientId) patient = core.find(db.patients, body.patientId, 'Patient'); const a = body.appointmentId ? core.find(db.appointments, body.appointmentId, 'Appointment') : null; if (!patient && !a) throw httpErr(400, 'Choose a patient or appointment'); if (a && a.providerId !== prov.id) throw httpErr(403, 'This appointment belongs to another doctor');
    const r = { id: core.id('RX'), tenantId: prov.tenantId, providerId: prov.id, patientId: patient ? patient.id : (a && a.patientId) || null, patientName: patient ? `${patient.firstName} ${patient.lastName}` : a.patientName, appointmentId: a ? a.id : null, items: body.items.map(i => core.pick(i, ['drug', 'dose', 'frequency', 'duration', 'qty', 'notes'])), notes: body.notes || '', issuedAt: core.nowIso(), prcNo: prov.prcNo, ptrNo: prov.ptrNo, status: 'ACTIVE' }; r.verifyCode = code(r.id); db.prescriptions.push(r);
    core.audit(user, 'rx.issue', r.id); const pt = r.patientId && db.patients.find(p => p.id === r.patientId); if (pt && pt.accountUserId) core.notify('PUSH', pt.accountUserId, 'document.ready', { title: 'Prescription' });
    return [201, { ...r, qr: `/verify.html?id=${r.id}&c=${r.verifyCode}` }];
  });
  core.route('POST', '/api/prescriptions/:id/cancel', { roles: ['DOCTOR'] }, ({ user, params }) => { const r = core.find(db.prescriptions, params.id, 'Prescription'); const prov = db.providers.find(p => p.userId === user.id); if (!prov || r.providerId !== prov.id) throw httpErr(403, 'Only the issuing doctor can cancel it'); r.status = 'CANCELLED'; core.audit(user, 'rx.cancel', r.id); return { status: r.status }; });
  core.route('GET', '/api/me/prescriptions', { roles: ['PATIENT'] }, ({ user }) => { const ids = new Set(db.patients.filter(p => p.accountUserId === user.id).map(p => p.id)); return { prescriptions: db.prescriptions.filter(r => ids.has(r.patientId) || db.appointments.some(a => a.id === r.appointmentId && a.userId === user.id)) }; });
  core.route('GET', '/api/public/rx/verify', {}, ({ query }) => { const r = db.prescriptions.find(x => x.id === query.id); if (!r || !query.c || query.c.toUpperCase() !== r.verifyCode) return { valid: false }; const prov = db.providers.find(p => p.id === r.providerId);
    return { valid: r.status === 'ACTIVE', status: r.status, issuedAt: r.issuedAt, doctor: prov.name, prcNo: r.prcNo, ptrNo: r.ptrNo, patientInitials: r.patientName.split(/\s+/).map(w => w[0]).join('.').toUpperCase() + '.', items: r.items.map(i => ({ drug: i.drug, dose: i.dose })) }; });
};
