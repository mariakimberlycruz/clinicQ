// The production first start: an EMPTY database (no demo data), a fresh API process, the BOOTSTRAP_* settings. Uses its own scratch database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { startApi } from './appointments-kit.mjs';

const root = path.resolve(import.meta.dirname, '..'); const SERVER = process.env.CQ_SERVER, DB = process.env.CQ_DB + '_boot', PORT = Number(process.env.CQ_PORT || 5099) + 30;
const auth = process.env.CQ_SQL_USER ? ['-U', process.env.CQ_SQL_USER, '-P', process.env.CQ_SQL_PASSWORD || ''] : ['-E'];
const run = (...a) => { const r = spawnSync('sqlcmd', ['-S', SERVER, '-C', '-b', '-I', ...auth, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout.trim(); };
const q = s => run('-d', DB, '-h', '-1', '-W', '-Q', 'SET NOCOUNT ON; EXEC sp_set_session_context N\'IsPlatform\', 1; ' + s).split('\n').pop();
const conn = process.env.CQ_SQL_USER ? `Server=${SERVER};Database=${DB};User Id=${process.env.CQ_SQL_USER};Password=${process.env.CQ_SQL_PASSWORD};TrustServerCertificate=True` : `Server=${SERVER};Database=${DB};Integrated Security=true;TrustServerCertificate=True`;
const BOOT = { ConnectionStrings__Default: conn, BOOTSTRAP_ADMIN_EMAIL: 'first@clinic.ph', BOOTSTRAP_ADMIN_PASSWORD: 'First!Admin1234', BOOTSTRAP_ORG_NAME: 'Fresh Clinic', BOOTSTRAP_PLATFORM_EMAIL: 'plat@clinic.ph', BOOTSTRAP_PLATFORM_PASSWORD: 'Plat!Admin12345', Dev__StaffToken: '', Jobs__Enabled: 'false' };
const login = async (api, email, password) => { const r = await api.call('POST', '/api/auth/login', { email, password }); assert.equal(r.status, 200, r.text); return r.body.token; };

test('an empty database starts up: first organisation, first admin and platform admin are created once; a restart changes nothing', async () => {
  run('-Q', `IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}]; END; CREATE DATABASE [${DB}];`);
  let api;
  try {
    for (const f of readdirSync(path.join(root, 'db')).filter(f => /^\d+_.*\.sql$/.test(f) && !f.startsWith('003_')).sort()) run('-d', DB, '-i', path.join(root, 'db', f));   // no demo data
    assert.equal(q('SELECT COUNT(*) FROM org.Tenant'), '0');
    api = await startApi(PORT, BOOT);
    assert.equal(q('SELECT COUNT(*) FROM org.Tenant'), '1'); assert.equal(q('SELECT Name FROM org.Tenant'), 'Fresh Clinic');
    const cfg = await (await fetch(api.base + '/api/config')).json(); assert.equal(cfg.branch.name, 'Main Branch'); assert.deepEqual(cfg.services.map(s => s.code), ['CON', 'LAB', 'CSH']); assert.ok(cfg.priorityClasses.SENIOR && cfg.priorityClasses.NONE);
    const admin = await login(api, 'first@clinic.ph', 'First!Admin1234'); const me = (await api.call('GET', '/api/me', undefined, admin)).body; assert.equal(me.role, 'CLINIC_ADMIN'); assert.equal(me.tenantId, 1);
    assert.equal((await api.call('GET', '/api/admin/call-order', undefined, admin)).body.rules.length, 5, 'call-order rules were created');
    assert.equal((await api.call('POST', '/api/auth/login', { email: 'first@clinic.ph', password: 'wrong' })).status, 401);
    // the platform admin can run the product: create another clinic, give it an address
    const plat = await login(api, 'plat@clinic.ph', 'Plat!Admin12345'); assert.equal((await api.call('GET', '/api/me', undefined, plat)).body.role, 'PLATFORM_ADMIN');
    assert.equal((await api.call('GET', '/api/platform/tenants', undefined, admin)).status, 403, 'a clinic admin is not a platform admin');
    const t2 = await api.call('POST', '/api/platform/tenants', { name: 'Second Clinic', adminEmail: 'owner2@clinic.ph', adminName: 'Owner Two' }, plat); assert.equal(t2.status, 201, t2.text);
    assert.equal((await api.call('POST', `/api/platform/tenants/${t2.body.tenant.id}/host`, { host: 'second.clinic.ph' }, plat)).status, 200);
    assert.equal(q('SELECT COUNT(*) FROM org.Tenant'), '2');
    api.stop(); await new Promise(r => setTimeout(r, 500));
    // restart with the same settings: nothing is created twice
    api = await startApi(PORT, BOOT);
    assert.equal(q('SELECT COUNT(*) FROM org.Tenant'), '2'); assert.equal(q("SELECT COUNT(*) FROM sec.UserAccount WHERE Email IN ('first@clinic.ph', 'plat@clinic.ph')"), '2'); assert.equal(q("SELECT COUNT(*) FROM sec.UserAccount WHERE Role = 'PLATFORM_ADMIN'"), '1');
    await login(api, 'first@clinic.ph', 'First!Admin1234');
  } finally { api?.stop(); await new Promise(r => setTimeout(r, 300)); try { run('-Q', `IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}]; END`); } catch { /* left behind: harmless */ } }
});
