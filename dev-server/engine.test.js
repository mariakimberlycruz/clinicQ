const test = require('node:test'); const assert = require('node:assert');
const { QueueEngine } = require('./engine'); const { createServer } = require('./server');

const mk = () => { let t = Date.parse('2026-12-01T09:00:00Z'); const e = new QueueEngine(undefined, () => new Date(t)); e.tick = m => (t += m * 60000); return e; };

test('numbers are sequential and formatted, priority series prefixed', () => {
  const e = mk();
  assert.equal(e.issue({ serviceId: 1 }).ticketNo, 'CON-001');
  assert.equal(e.issue({ serviceId: 1 }).ticketNo, 'CON-002');
  assert.equal(e.issue({ serviceId: 1, priorityClass: 'PWD' }).ticketNo, 'PCON-001');
  assert.equal(e.issue({ serviceId: 2 }).ticketNo, 'LAB-001');
});
test('BR-08 FIFO', () => {
  const e = mk(); const a = e.issue({ serviceId: 1 }); e.tick(1); e.issue({ serviceId: 1 });
  assert.equal(e.callNext(1).ticketNo, a.ticketNo);
});
test('BR-05 emergency jumps everything', () => {
  const e = mk(); e.issue({ serviceId: 1 }); e.tick(1); e.issue({ serviceId: 1, priorityClass: 'PWD' }); e.tick(1);
  const em = e.issue({ serviceId: 1, priorityClass: 'EMERGENCY' });
  const r = e.callNext(1); assert.equal(r.ticketNo, em.ticketNo); assert.equal(r.rule, 'BR-05');
});
test('BR-07 priority after 2 regular calls', () => {
  const e = mk(); const order = [];
  for (let i = 0; i < 4; i++) { e.issue({ serviceId: 1 }); e.tick(1); }
  e.issue({ serviceId: 1, priorityClass: 'SENIOR' });
  for (let i = 0; i < 5; i++) { const r = e.callNext(1); order.push(r.ticketNo + ':' + r.rule); e.start(1); e.complete(1); }
  assert.deepEqual(order.map(x => x.split(':')[1]), ['BR-08', 'BR-08', 'BR-07', 'BR-08', 'BR-08']);
  assert.equal(order[2].split(':')[0], 'PCON-001');
});
test('priority served when no regular waiting', () => {
  const e = mk(); e.issue({ serviceId: 1, priorityClass: 'PWD' }); assert.equal(e.callNext(1).rule, 'BR-07');
});
test('BR-06 due appointment beats earlier walk-in', () => {
  const e = mk(); e.issue({ serviceId: 1 }); e.tick(1);
  const ap = e.issue({ serviceId: 1, appointmentSlot: '2026-12-01T09:03:00Z', channel: 'APP' });
  const r = e.callNext(1); assert.equal(r.ticketNo, ap.ticketNo); assert.equal(r.rule, 'BR-06');
});
test('future appointment does not jump the queue', () => {
  const e = mk(); const w = e.issue({ serviceId: 1 }); e.tick(1);
  e.issue({ serviceId: 1, appointmentSlot: '2026-12-01T11:00:00Z' });
  assert.equal(e.callNext(1).ticketNo, w.ticketNo);
});
test('two rooms never get the same ticket', () => {
  const e = mk(); e.issue({ serviceId: 1 }); e.issue({ serviceId: 1 });
  const a = e.callNext(1), b = e.callNext(2); assert.notEqual(a.ticketNo, b.ticketNo);
  assert.throws(() => e.callNext(2), /Finish/);
});
test('rooms only draw from services they serve', () => {
  const e = mk(); e.issue({ serviceId: 2 }); assert.equal(e.callNext(1), null); assert.equal(e.callNext(3).ticketNo, 'LAB-001');
});
test('state machine guards', () => {
  const e = mk(); e.issue({ serviceId: 1 }); e.callNext(1);
  assert.throws(() => e.callNext(1), /Finish/); assert.throws(() => e.complete(2), /No active/);
  e.start(1); assert.throws(() => e.noShow(1), /called ticket/); e.complete(1);
  e.issue({ serviceId: 1 }); e.callNext(1); const ns = e.noShow(1); assert.equal(ns.status, 'NO_SHOW');
});
test('closed room cannot call; cancel only waiting', () => {
  const e = mk(); const t = e.issue({ serviceId: 1 }); e.setPointStatus(1, 'CLOSED');
  assert.throws(() => e.callNext(1), /closed/); e.cancel(t.id); assert.throws(() => e.cancel(t.id), /Only waiting/);
});
test('ETA uses open rooms and rolling average', () => {
  const e = mk(); e.issue({ serviceId: 1 }); e.issue({ serviceId: 1 }); const t3 = e.issue({ serviceId: 1 });
  assert.equal(e.view(e.tickets.get(t3.id)).etaMinutes, Math.round(3 * 8 / 2));
});
test('events emitted with rule for audit', () => {
  const e = mk(); const seen = []; e.on('event', x => seen.push(x)); e.issue({ serviceId: 1 }); e.callNext(1);
  assert.equal(seen[1].type, 'ticket.called'); assert.equal(seen[1].rule, 'BR-08'); assert.equal(seen[1].servicePoint, 'Room 1');
});

test('HTTP: issue, call-next requires token, board, SSE', async () => {
  const srv = createServer(new QueueEngine()); await new Promise(r => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, o); return { s: r.status, b: r.status === 204 ? null : await r.json() }; };
  const post = (p, b, h = {}) => j(p, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(b || {}) });
  const t = await post('/api/tickets', { serviceId: 1, priorityClass: 'PWD', channel: 'KIOSK' }); assert.equal(t.s, 201); assert.equal(t.b.ticketNo, 'PCON-001');
  assert.equal((await post('/api/servicepoints/1/call-next')).s, 401);
  const c = await post('/api/servicepoints/1/call-next', {}, { 'x-staff-token': 'dev-staff' }); assert.equal(c.s, 200); assert.equal(c.b.status, 'CALLED');
  assert.equal((await post('/api/servicepoints/1/call-next', {}, { 'x-staff-token': 'dev-staff' })).s, 409);
  const b = await j('/api/board'); assert.equal(b.b.rooms[0].current.ticketNo, 'PCON-001');
  assert.equal((await post('/api/tickets', { serviceId: 99 })).s, 404);
  const ctl = new AbortController(); const r = await fetch(base + '/events', { signal: ctl.signal }); const rd = r.body.getReader();
  await post('/api/tickets', { serviceId: 2 }); let txt = ''; for (let i = 0; i < 5 && !txt.includes('ticket.issued'); i++) txt += new TextDecoder().decode((await rd.read()).value);
  assert.ok(txt.includes('LAB-001')); ctl.abort(); srv.close();
});
