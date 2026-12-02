// Shared helpers for the API tests. The API is already running (run.mjs starts it); these only talk HTTP.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
export const URL_ = process.env.API_URL;
let n = 0; export const uniq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;

export async function call(method, path, body, token, headers = {}) {
  const res = await fetch(URL_ + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, body: json, text, headers: res.headers };
}
export const get = (p, t, h) => call('GET', p, undefined, t, h);
export const post = (p, b, t, h) => call('POST', p, b ?? {}, t, h);
export const put = (p, b, t) => call('PUT', p, b, t);
export const del = (p, t) => call('DELETE', p, undefined, t);

/** Expect a status; on mismatch show the response so the failure explains itself. Returns the parsed body. */
export const ok = (r, status = 200) => { assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.text}`); return r.body; };

export async function login(email, password) { const r = await post('/api/auth/login', { email, password }); ok(r); return r.body.token; }
let adminTok; export async function admin() { return (adminTok ||= await login(process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD)); }

/** Create a staff user through the admin API and log in as them. */
export async function makeUser(role, name = 'Test ' + role) {
  const email = `${role.toLowerCase()}.${uniq()}@test.ph`, password = 'Passw0rd!' + uniq();
  const u = ok(await post('/api/users', { name, email, role, password }, await admin()), 201);
  return { id: u.id, email, password, role, name, token: await login(email, password) };
}
/** Patient through the OTP flow (dev mode returns the code). */
export async function makePatient(extra = {}) {
  const mobile = '09' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
  const r = ok(await post('/api/auth/otp/request', { mobile })); const v = ok(await post('/api/auth/otp/verify', { mobile, code: r.devCode, name: 'Pat ' + mobile.slice(-4), ...extra }));
  return { mobile, token: v.token, user: v.user, verify: v };
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export const shortCode = () => ('T' + (++n).toString(36) + Math.random().toString(36).slice(2, 6)).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
/** An isolated service with its own rooms, so one test's waiting tickets never change another test's call order. */
export async function world({ rooms = 1 } = {}) {
  const a = await admin(); const code = shortCode();
  const svc = ok(await post('/api/org/services', { code, name: 'Svc ' + code }, a), 201); const rs = [];
  for (let i = 0; i < rooms; i++) rs.push(ok(await post('/api/org/rooms', { name: `Room ${code}-${i}`, serves: [svc.id] }, a), 201));
  const staff = { 'x-staff-token': process.env.STAFF_TOKEN };
  return { a, svc, rooms: rs, room: rs[0], code,
    issue: (b = {}, token) => post('/api/tickets', { serviceId: svc.id, ...b }, token), next: (room = rs[0]) => post(`/api/servicepoints/${room.id}/call-next`, {}, a),
    act: (action, room = rs[0], body) => post(`/api/servicepoints/${room.id}/${action}`, body, a), staff };
}

/** Run T-SQL against the test database (same login the API uses). Returns the trimmed text output. For test setup only. */
export function sql(q) {
  const auth = process.env.CQ_SQL_USER ? ['-U', process.env.CQ_SQL_USER, '-P', process.env.CQ_SQL_PASSWORD || ''] : ['-E'];
  const r = spawnSync('sqlcmd', ['-S', process.env.CQ_SERVER, '-C', '-b', '-I', ...auth, '-d', process.env.CQ_DB, '-h', '-1', '-W', '-Q', 'SET NOCOUNT ON; ' + q], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'sql failed: ' + r.stdout + r.stderr); return r.stdout.trim();
}
/** A second organisation (tenant) with one branch, for isolation tests. Returns its tenant id. */
export function makeTenant(name = 'Other Org ' + uniq()) {
  const id = Number(sql(`INSERT org.Tenant (Name) OUTPUT INSERTED.TenantId VALUES (N'${name}')`)); sql(`INSERT org.Branch (TenantId, Name) VALUES (${id}, N'Branch of ${name}')`); return id;
}
/** Create a staff user, then move them into another tenant and log in again (the token carries the new tenant). */
export async function makeUserIn(tenantId, role) {
  const u = await makeUser(role); sql(`UPDATE sec.UserAccount SET TenantId = ${tenantId} WHERE UserId = ${u.id}`); return { ...u, tenantId, token: await login(u.email, u.password) };
}
