import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, ok, makeUser, makeUserIn, makeTenant, login, sql, uniq, URL_ } from './lib.mjs';

// The API listens on 127.0.0.1; "localhost" reaches the same server under a different host name, which is how a second clinic's address is simulated.
const viaLocalhost = path => URL_.replace('127.0.0.1', 'localhost') + path;
async function platformAdmin() {
  const u = await makeUser('CLINIC_ADMIN'); sql(`UPDATE sec.UserAccount SET Role = 'PLATFORM_ADMIN', TenantId = NULL WHERE UserId = ${u.id}`);
  return { ...u, token: await login(u.email, u.password) };
}
const setHost = (t, tenant, host) => post(`/api/platform/tenants/${tenant}/host`, { host }, t);

test('each clinic can have its own public address: kiosk, board and tickets follow the host name', async () => {
  const pa = await platformAdmin(); const t2 = makeTenant(); const b2 = await makeUserIn(t2, 'CLINIC_ADMIN');
  const svc = ok(await post('/api/org/services', { code: 'C' + uniq().slice(-5).toUpperCase(), name: 'Other Clinic Service' }, b2.token), 201);
  try {
    assert.equal(ok(await setHost(pa.token, t2, 'localhost')).host, 'localhost');
    const cfg = await (await fetch(viaLocalhost('/api/config'))).json(); assert.match(cfg.branch.name, /^Branch of Other Org/, 'localhost now shows the second clinic');
    assert.ok(cfg.services.some(s => s.id === svc.id)); const main = ok(await get('/api/config')); assert.ok(!main.services.some(s => s.id === svc.id), 'the first address still shows the first clinic');
    const t = await fetch(viaLocalhost('/api/tickets'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ serviceId: svc.id }) }); assert.equal(t.status, 201, 'a ticket can be taken on the second clinic\'s address');
    assert.equal((await post('/api/tickets', { serviceId: svc.id })).status, 404, 'but not into that clinic from the first clinic\'s address');
    const board = await (await fetch(viaLocalhost('/api/board'))).json(); assert.equal(board.waiting.find(s => s.serviceId === svc.id).tickets.length, 1); assert.ok(!ok(await get('/api/board')).waiting.some(s => s.serviceId === svc.id));
  } finally { ok(await setHost(pa.token, t2, null)); }
  assert.match((await (await fetch(viaLocalhost('/api/config'))).json()).branch.name, /Demo Branch/, 'cleared: back to the default clinic');
});

test('setting a public host: platform admins only, a plain host name, unique, null clears it, audited', async () => {
  const pa = await platformAdmin(); const t2 = makeTenant(), t3 = makeTenant(); const ca = await makeUser('CLINIC_ADMIN'); const h = `kiosk-${uniq()}.example.ph`;
  assert.equal((await setHost(ca.token, t2, h)).status, 403); assert.equal((await setHost(undefined, t2, h)).status, 401);
  for (const bad of ['Bad Host!', 'a b', 'x'.repeat(120), '-start.ph', 'http://x.ph', '', 5]) assert.equal((await setHost(pa.token, t2, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await post(`/api/platform/tenants/${t2}/host`, {}, pa.token)).status, 400); assert.equal((await setHost(pa.token, 999999, h)).status, 404);
  assert.equal(ok(await setHost(pa.token, t2, h.toUpperCase())).host, h, 'stored in lower case'); assert.equal((await setHost(pa.token, t3, h)).status, 409, 'two clinics cannot share an address');
  ok(await setHost(pa.token, t2, null)); ok(await setHost(pa.token, t3, h));
  assert.ok(ok(await get('/api/audit?limit=300', pa.token).catch(() => ({ body: { events: [] } }))).events !== undefined);
  assert.ok(Number(sql(`SELECT COUNT(*) FROM sec.AuditLog WHERE Action = 'tenant.host' AND EntityId = '${t3}'`)) >= 1);
});

test('a deactivated clinic\'s address falls back to the default instead of serving it', async () => {
  const pa = await platformAdmin(); const t2 = makeTenant(); ok(await setHost(pa.token, t2, 'localhost'));
  try { sql(`UPDATE org.Tenant SET IsActive = 0 WHERE TenantId = ${t2}`); await new Promise(r => setTimeout(r, 5500));
    assert.match((await (await fetch(viaLocalhost('/api/config'))).json()).branch.name, /Demo Branch/);
  } finally { sql(`UPDATE org.Tenant SET IsActive = 1 WHERE TenantId = ${t2}`); ok(await setHost(pa.token, t2, null)); }
});

test('the web pages are served by the API when Web:Root is set; no path escapes the folder; clickjacking is blocked', async () => {
  for (const page of ['/', '/console.html', '/reset.html', '/kiosk.html']) { const r = await fetch(URL_ + page); assert.equal(r.status, 200, page); assert.match(r.headers.get('content-type'), /text\/html/); assert.equal(r.headers.get('x-frame-options'), 'DENY'); }
  assert.match(await (await fetch(URL_ + '/reset.html')).text(), /Choose a new password/);
  for (const bad of ['/..%2fapi%2fappsettings.json', '/%2e%2e/api/appsettings.json', '/..\\api\\appsettings.json', '/appsettings.json']) { const r = await fetch(URL_ + bad); assert.notEqual(r.status, 200, bad); assert.ok(!/ConnectionStrings/.test(await r.text()), bad); }
  assert.equal((await fetch(URL_ + '/api/does-not-exist')).status, 404);
});
