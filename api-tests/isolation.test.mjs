import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, ok, admin, makeUser, makeUserIn, makeTenant, world, sql } from './lib.mjs';

// Two organisations share one database. Row-level security and the explicit TenantId filters must keep them apart.
test('organisation B cannot see or change organisation A\'s staff, setup, tickets or rooms', async () => {
  const a = await admin(); const w = await world(); const mine = await makeUser('NURSE');
  const t2 = makeTenant(); const b = await makeUserIn(t2, 'CLINIC_ADMIN'); const bSec = await makeUserIn(t2, 'SECRETARY');
  const ticket = ok(await w.issue({ patientName: 'A Patient' }), 201);

  assert.ok(!ok(await get('/api/users', b.token)).users.some(u => u.id === mine.id), 'user list is per organisation');
  assert.equal((await post(`/api/users/${mine.id}/active`, { active: false }, b.token)).status, 404, 'cannot deactivate another organisation\'s user');
  assert.equal((await post(`/api/users/${mine.id}/password`, { password: 'Hijacked!pass1' }, b.token)).status, 404, 'cannot reset another organisation\'s password');
  assert.equal(ok(await get('/api/org/rooms', b.token)).rooms.length, 0, 'no rooms of A are visible'); assert.equal(ok(await get('/api/org/branches', b.token)).branches.length, 1);
  assert.equal(ok(await get('/api/admin/numbering', b.token)).services.length, 0);
  assert.equal((await put(`/api/admin/numbering/${w.svc.id}`, { format: '{NNN}' }, b.token)).status, 404, 'cannot edit A\'s numbering');
  assert.equal((await post(`/api/admin/numbering/${w.svc.id}/reset`, {}, b.token)).status, 404);
  assert.equal((await get(`/api/tickets/${ticket.id}`, b.token)).status, 404, 'cannot read A\'s ticket');
  assert.equal((await post(`/api/tickets/${ticket.id}/cancel`, {}, b.token)).status, 404, 'cannot cancel A\'s ticket');
  assert.equal((await post(`/api/servicepoints/${w.room.id}/call-next`, {}, b.token)).status, 404, 'cannot call from A\'s room');
  assert.equal((await post('/api/tickets', { serviceId: w.svc.id }, b.token)).status, 404, 'cannot issue into A\'s service');
  assert.ok(!ok(await get('/api/audit?limit=500', b.token)).events.some(e => e.target === mine.id), 'audit log is per organisation');
  assert.equal(ok(await get(`/api/tickets/${ticket.id}`, a)).status, 'WAITING', 'A is untouched');

  // B has no call-order rules of its own yet; saving them must not touch A's
  const before = JSON.stringify(ok(await get('/api/admin/call-order', a)).rules);
  ok(await put('/api/admin/call-order', { rules: [{ rule: 'FIFO' }] }, b.token)); assert.equal(JSON.stringify(ok(await get('/api/admin/call-order', a)).rules), before, 'A\'s call order is unchanged');
  assert.equal((await post('/api/assignments', { secretaryUserId: bSec.id, providerId: 1 }, b.token)).status, 404, 'cannot assign B\'s secretary to a doctor of A');
});

test('the database itself refuses cross-organisation rows (row-level security), not just the API', async () => {
  const w = await world(); const t2 = makeTenant(); ok(await w.issue(), 201);
  const seen = sql(`EXEC sp_set_session_context N'TenantId', ${t2}; SELECT COUNT(*) FROM q.Ticket; SELECT COUNT(*) FROM cfg.Service;`).split(/\s+/).map(Number);
  assert.deepEqual(seen, [0, 0], 'a session set to organisation B sees none of A\'s tickets or services');
  const blocked = (() => { try { sql(`EXEC sp_set_session_context N'TenantId', ${t2}; INSERT q.Ticket (TenantId, BranchId, ServiceId, TicketNo, ServiceDate, Series, CounterBase) SELECT 1, 1, 1, 'HACK-1', GETDATE(), 'R', 'x'`); return false; } catch { return true; } })();
  assert.ok(blocked, 'B cannot insert a row that belongs to A');
});
