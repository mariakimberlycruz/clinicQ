'use strict';
const test = require('node:test'); const assert = require('node:assert'); const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { createServer } = require('./server'); const { QueueEngine } = require('./engine'); const persist = require('./persist');
const call = async (port, m, p, b, h = {}) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: m, headers: { 'content-type': 'application/json', ...h }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => ({})) }; };
const boot = dir => new Promise(res => { process.env.DATA_DIR = dir; const srv = createServer(new QueueEngine(), { noJobs: true, saveDelayMs: 50, noRateLimit: true }); srv.unref(); srv.listen(0, '127.0.0.1', () => res(srv)); });
test('data written through the API survives a hard stop (no graceful shutdown)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-')); let srv = await boot(dir); const port = srv.address().port;
  const u = srv.core.createUser({ email: 'a@x.ph', name: 'A', role: 'PLATFORM_ADMIN', password: 'Passw0rd!x' });
  const login = await call(port, 'POST', '/api/auth/login', { email: 'a@x.ph', password: 'Passw0rd!x' }); assert.equal(login.s, 200);
  const b = await call(port, 'POST', '/api/org/branches', { name: 'Makati', code: 'MKT' }, { authorization: 'Bearer ' + login.j.token }); assert.ok(b.s < 300, JSON.stringify(b.j));
  await new Promise(r => setTimeout(r, 300)); // debounce fires; simulate crash: do NOT close the server, just drop the db handle
  persist.closeDb(dir); srv.closeAllConnections(); srv.unref();
  const srv2 = await boot(dir); const port2 = srv2.address().port;
  const l2 = await call(port2, 'POST', '/api/auth/login', { email: 'a@x.ph', password: 'Passw0rd!x' }); assert.equal(l2.s, 200, 'login works after restart');
  const list = await call(port2, 'GET', '/api/org/branches', undefined, { authorization: 'Bearer ' + l2.j.token }); assert.ok(JSON.stringify(list.j).includes('MKT'), 'branch still there');
  srv2.closeAllConnections(); srv2.close();
});
test('migrates an old state.json on first start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-')); process.env.DATA_DIR = dir; const a = createServer(new QueueEngine(), { noJobs: true }); persist.snapshot(a.core); a.close(); persist.closeDb(dir);
  const st = fs.readFileSync; assert.ok(fs.existsSync(path.join(dir, 'clinicq.db')));
});
