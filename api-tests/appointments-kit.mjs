// Helpers shared by the appointments and online tests (not a test file itself).
// The API runs on the real clock, so time-dependent rules are tested by booking a slot on a future day and then moving that appointment in the
// database ("shift"), the same way the dev server tests moved its fake clock.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { get, post, put, call, ok, admin, makeUser, makePatient, world, sql as rawSql, uniq } from './lib.mjs';
/** Test-side SQL as the platform (row-level security would otherwise hide every tenant row from a plain login). */
export const sql = q => rawSql("EXEC sp_set_session_context N'IsPlatform', 1; " + q);

export const TZ = 'Singapore Standard Time';
const prc = () => String(Math.floor(10000000 + Math.random() * 89999999)).slice(0, 8);
export const mainTenant = () => Number(sql('SELECT TOP 1 TenantId FROM org.Tenant ORDER BY TenantId'));

/** Local (Singapore, UTC+8, no daylight saving) date n days from today as YYYY-MM-DD, and its weekday 0=Sunday. */
export function futureDay(n) {
  const d = new Date(Date.now() + 8 * 3600e3 + n * 86400e3); return { date: d.toISOString().slice(0, 10), weekday: d.getUTCDay() };
}

/**
 * A clinic with a new doctor (with a login and PTR number), a secretary assigned to that doctor, a room and a service, and a weekly schedule 09:00-10:00 (15 minute slots)
 * on the weekday of `day` days from today. Every call creates new rows so tests never share a doctor.
 */
export async function clinicWorld({ capacity = 1, mode = 'BOTH', day = 5, start = '09:00', end = '10:00', slot = 15, onlineFee = 500, inPersonFee = 300, ptrNo = '7654321' } = {}) {
  const a = await admin(); const w = await world({ rooms: 1 });
  const branch = ok(await get('/api/org/branches', a)).branches[0];
  const clinic = ok(await post('/api/org/clinics', { name: 'Clinic ' + uniq(), branchId: branch.id }, a), 201);
  const doc = await makeUser('DOCTOR', 'Dr Rey Reyes ' + uniq());
  const prefix = ('D' + Math.random().toString(36).slice(2, 5)).toUpperCase();
  const p = ok(await post('/api/providers', { name: doc.name, prcNo: prc(), ...(ptrNo ? { ptrNo } : {}), userId: doc.id, clinicIds: [clinic.id], queuePrefix: prefix, onlineFee, inPersonFee }, a), 201);
  const { date, weekday } = futureDay(day);
  ok(await post(`/api/providers/${p.id}/schedules`, { clinicId: clinic.id, weekday, start, end, slotMinutes: slot, capacity, mode, roomId: w.room.id, serviceId: w.svc.id }, a), 201);
  const sec = await makeUser('SECRETARY'); ok(await post('/api/assignments', { secretaryUserId: sec.id, providerId: p.id }, a), 201);
  return { a, w, clinic, doc, p, prefix, sec, date, weekday, room: w.room, svc: w.svc,
    slots: async (token = a, d = date) => ok(await get(`/api/providers/${p.id}/slots?clinicId=${clinic.id}&date=${d}`, token)).slots,
    book: (token, time = '09:00', extra = {}, d = date) => post('/api/appointments', { providerId: p.id, clinicId: clinic.id, date: d, time, ...extra }, token),
    /** The doctor's session for the local date of an appointment, opened (created the first time; afterwards moved to that appointment's date, so a test that shifts several appointments around midnight still works). */
    sessionFor: async (apptId) => {
      const d = sql(`SELECT CONVERT(VARCHAR(10), SlotDate, 23) FROM appt.Appointment WHERE AppointmentId = ${Number(apptId)}`);
      if (!w._sess) { const s = ok(await post('/api/sessions', { providerId: p.id, clinicId: clinic.id, date: d, roomId: w.room.id, serviceId: w.svc.id }, doc.token), 201); ok(await post(`/api/sessions/${s.id}/open`, {}, doc.token)); w._sess = s; }
      else sql(`UPDATE clinic.ProviderSession SET SessionDate = '${d}' WHERE SessionId = ${w._sess.id}`);
      return w._sess;
    } };
}

/** A patient (OTP login) who has booked nothing yet. */
export const patient = async (name) => { const p = await makePatient(name ? { name } : {}); return { ...p, id: Number(p.user.id) }; };

/** Move an appointment to "now + minutes" (the slot, its local date and time), so the time rules can be tested on the real clock. Returns the local date. */
export function shift(apptId, minutes) {
  sql(`DECLARE @s DATETIME2(0) = DATEADD(MINUTE, ${Number(minutes)}, CAST(SYSUTCDATETIME() AS DATETIME2(0))); DECLARE @l DATETIME2(0) = CAST(@s AT TIME ZONE 'UTC' AT TIME ZONE '${TZ}' AS DATETIME2(0));
    UPDATE appt.Appointment SET SlotStart = @s, SlotDate = CAST(@l AS DATE), SlotTime = CONVERT(CHAR(5), @l, 108) WHERE AppointmentId = ${Number(apptId)}`);
  return sql(`SELECT CONVERT(VARCHAR(10), SlotDate, 23) FROM appt.Appointment WHERE AppointmentId = ${Number(apptId)}`);
}
export const apptRow = (id, cols = '*') => sql(`SELECT ${cols} FROM appt.Appointment WHERE AppointmentId = ${Number(id)}`);
export const apptStatus = id => apptRow(id, 'Status');
export const count = q => Number(sql(`SELECT COUNT(*) FROM ${q}`));
export const audit = (action, entityId) => count(`sec.AuditLog WHERE Action = '${action}'${entityId !== undefined ? ` AND EntityId = '${entityId}'` : ''}`);
export const notes = (template, to) => count(`sys2.Notification WHERE Template = '${template}' AND ToAddress = '${to}'`);

/** Add a pat.Patient record linked to a patient login. Returns its id. */
export function linkedRecord(userId, first = 'Ana', last = 'Cruz', mobile = null) {
  return Number(sql(`INSERT pat.Patient (TenantId, UserId, FirstName, LastName, Mobile) OUTPUT INSERTED.PatientId VALUES (${mainTenant()}, ${Number(userId)}, N'${first}', N'${last}', ${mobile ? `'${mobile}'` : 'NULL'})`));
}
export const record = (first = 'Walk', last = 'In') => Number(sql(`INSERT pat.Patient (TenantId, FirstName, LastName) OUTPUT INSERTED.PatientId VALUES (${mainTenant()}, N'${first}', N'${last}')`));

/** Change booking settings for a test and put the defaults back afterwards. */
export async function withSettings(change, fn) {
  const a = await admin(); const before = ok(await get('/api/settings/booking', a));
  ok(await put('/api/settings/booking', change, a));
  try { return await fn(); } finally { ok(await put('/api/settings/booking', before, a)); }
}

export const DEFAULTS = { cancelHoursFree: 2, minLeadMinutes: 30, maxDaysAhead: 60, checkInBeforeMin: 60, checkInAfterMin: 15, noShowStrikes: 3, noShowWindowDays: 90, noShowAction: 'DESK_ONLY', holdMinutes: 15, offerMinutes: 15 };

// ---- webhook helpers ----
import { createHmac } from 'node:crypto';
export const signWith = (secret, raw, t = Math.floor(Date.now() / 1000)) => `t=${t},te=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')},li=`;
export const webhook = (base, raw, sig) => fetch(base + '/api/webhooks/paymongo', { method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'paymongo-signature': sig } : {}) }, body: raw }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
export const paidEvent = (appointmentId, amount, evId = 'evt_' + uniq(), payId = 'pay_' + uniq()) => JSON.stringify({ data: { id: evId, attributes: { type: 'checkout_session.payment.paid', data: { attributes: { reference_number: String(appointmentId), payments: [{ id: payId, attributes: { amount } }] } } } } });

/** An online appointment (pending payment) booked by `pt` on world `w`. */
export async function onlineAppt(w, pt, time = '09:00') { return ok(await w.book(pt.token, time, { mode: 'ONLINE' }), 201); }
/** Pay it through the mock page and the webhook, exactly like the front-end does. Returns the webhook result. */
export async function payMock(base, a, pt) {
  const cs = ok(await post('/api/online/checkout', { appointmentId: a.id }, pt.token)); const m = ok(await post(`/api/online/mock-pay/${cs.checkoutId}`));
  return { cs, m, res: await webhook(base, m.raw, m.signature) };
}

// ---- a second API process (other settings, same database) and a fake HTTP server ----
export const fakeServer = (handler) => new Promise(res => { const seen = []; const s = http.createServer((req, rsp) => { let d = ''; req.on('data', c => d += c); req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body: d }); handler(req, rsp, d, seen); }); }); s.listen(0, '127.0.0.1', () => res({ s, seen, url: `http://127.0.0.1:${s.address().port}` })); });

export async function startApi(port, extraEnv) {
  const bin = path.resolve(import.meta.dirname, '..', 'api', 'bin', 'Debug', 'net10.0');
  const child = spawn('dotnet', [path.join(bin, 'ClinicQ.Api.dll')], { env: { ...process.env, ASPNETCORE_URLS: `http://127.0.0.1:${port}`, ...extraEnv }, cwd: bin, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => (log += d)); child.stderr.on('data', d => (log += d));
  const base = `http://127.0.0.1:${port}`; let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(base + '/api/config')).ok; } catch { await new Promise(r => setTimeout(r, 500)); } }
  if (!up) { child.kill(); throw new Error('second API did not start: ' + log); }
  return { base, stop: () => child.kill(), log: () => log,
    call: async (method, p, body, token) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); const text = await r.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { } return { status: r.status, body: json, text }; } };
}
