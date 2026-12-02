const test = require('node:test'); const assert = require('node:assert');
const { QueueEngine } = require('./engine'); const { createServer } = require('./server');
// clock helper: start 2026-12-01 09:00 PH time (01:00 UTC)
const mk = (iso = '2026-12-01T01:00:00Z') => { let t = Date.parse(iso); const e = new QueueEngine(undefined, () => new Date(t)); e.set = i => (t = Date.parse(i)); e.tick = m => (t += m * 60000); return e; };
const no = (e, id = 1, o = {}) => e.issue({ serviceId: id, ...o }).ticketNo;
const done = (e, r = 1) => { e.callNext(r); e.complete(r); };

test('DAILY (default) restarts next day', () => {
  const e = mk(); assert.equal(no(e), 'CON-001'); assert.equal(no(e), 'CON-002'); e.set('2026-12-02T01:00:00Z'); assert.equal(no(e), 'CON-001');
});
test('local midnight uses branch offset (PH = UTC+8)', () => {
  const e = mk('2026-12-01T15:30:00Z'); assert.equal(no(e), 'CON-001');            // 23:30 PH Dec 1
  e.set('2026-12-01T16:30:00Z'); assert.equal(no(e), 'CON-001');                    // 00:30 PH Dec 2 -> new day
});
test('NEVER: continuous across days and months', () => {
  const e = mk(); e.setNumbering(1, { resetPolicy: 'NEVER' }); no(e); no(e); e.set('2027-02-10T01:00:00Z'); assert.equal(no(e), 'CON-003');
});
test('WEEKLY: same ISO week continues, next week restarts', () => {
  const e = mk(); e.setNumbering(1, { resetPolicy: 'WEEKLY' }); no(e); e.set('2026-12-03T01:00:00Z'); assert.equal(no(e), 'CON-002'); e.set('2026-12-08T01:00:00Z'); assert.equal(no(e), 'CON-001');
});
test('MONTHLY and YEARLY', () => {
  const e = mk(); e.setNumbering(1, { resetPolicy: 'MONTHLY' }); no(e); e.set('2026-12-30T01:00:00Z'); assert.equal(no(e), 'CON-002'); e.set('2027-01-02T01:00:00Z'); assert.equal(no(e), 'CON-001');
  const y = mk(); y.setNumbering(1, { resetPolicy: 'YEARLY' }); no(y); y.set('2026-12-31T01:00:00Z'); assert.equal(no(y), 'CON-002'); y.set('2027-01-01T01:00:00Z'); assert.equal(no(y), 'CON-001');
});
test('SHIFT: restarts at each shift, night shift keeps its start date', () => {
  const e = mk('2026-12-01T01:00:00Z'); e.setNumbering(1, { resetPolicy: 'SHIFT', format: '{SHIFT}{NNN}' });   // 09:00 PH morning
  assert.equal(no(e), 'M001'); assert.equal(no(e), 'M002'); e.set('2026-12-01T07:00:00Z'); assert.equal(no(e), 'A001');   // 15:00 afternoon
  e.set('2026-12-01T15:00:00Z'); assert.equal(no(e), 'N001'); e.set('2026-12-01T20:00:00Z'); assert.equal(no(e), 'N002'); // 04:00 PH next day still same night shift
});
test('MANUAL: runs on until staff reset', () => {
  const e = mk(); e.setNumbering(1, { resetPolicy: 'MANUAL' }); no(e); e.set('2027-03-01T01:00:00Z'); assert.equal(no(e), 'CON-002'); e.resetNumbering(1); assert.equal(no(e), 'CON-001');
});
test('manual reset also works on DAILY', () => {
  const e = mk(); no(e); no(e); e.resetNumbering(1); assert.equal(no(e), 'CON-001');
});
test('dynamic format tokens in any order', () => {
  const e = mk(); e.setNumbering(1, { format: '{YY}{MM}{DD}-{SVC}{NNN}{PP}', pad: 4 }); assert.equal(no(e), '261201-CON0001');
  assert.equal(no(e, 1, { priorityClass: 'PWD' }), '261201-CON0001P');
  e.setNumbering(2, { format: '{BR}/{SERIES}{NNN}' }); assert.equal(no(e, 2), '1/R001'); assert.equal(no(e, 2, { priorityClass: 'SENIOR' }), '1/P001');
  e.setNumbering(3, { format: '{NNN}', pad: 2, startAt: 10 }); assert.equal(no(e, 3), '10');
});
test('start number, no pad truncation past the limit', () => {
  const e = mk(); e.setNumbering(1, { startAt: 998, pad: 3, resetPolicy: 'NEVER' });
  assert.deepEqual([no(e), no(e), no(e), no(e)].map(x => x), ['CON-998', 'CON-999', 'CON-1000', 'CON-1001']);
});
test('max wraps to start, skipping numbers still in use', () => {
  const e = mk(); e.setNumbering(1, { max: 3, resetPolicy: 'NEVER' });
  no(e); no(e); no(e);                       // 1,2,3 all waiting
  assert.throws(() => no(e), /No free ticket number/);
  done(e);                                   // CON-001 finished
  assert.equal(no(e), 'CON-001');            // wraps, reuses the freed number
});
test('skipContaining never issues listed digits', () => {
  const e = mk(); e.setNumbering(1, { skipContaining: ['4', '13'], resetPolicy: 'NEVER', startAt: 1 });
  const got = Array.from({ length: 14 }, () => no(e)); assert.ok(!got.some(x => /4|13/.test(x.split('-')[1])), got.join()); assert.equal(got[3], 'CON-005');
});
test('scope BRANCH: one counter shared by all services', () => {
  const e = mk(); for (const id of [1, 2]) e.setNumbering(id, { scope: 'BRANCH', format: '{NNN}' });
  assert.equal(no(e, 1), '001'); assert.equal(no(e, 2), '002'); assert.equal(no(e, 1), '003');
});
test('separatePrioritySeries=false: shared counter, still prefixed', () => {
  const e = mk(); e.setNumbering(1, { separatePrioritySeries: false }); assert.equal(no(e), 'CON-001'); assert.equal(no(e, 1, { priorityClass: 'PWD' }), 'PCON-002');
});
test('preview does not consume numbers', () => {
  const e = mk(); assert.deepEqual(e.previewNumbers(1, 'R', 3), ['CON-001', 'CON-002', 'CON-003']); assert.equal(no(e), 'CON-001');
  assert.deepEqual(e.previewNumbers(1, 'P', 2), ['PCON-001', 'PCON-002']);
});
test('validation rejects bad settings', () => {
  const e = mk();
  for (const bad of [{ format: 'CON' }, { format: '{NNN}{FOO}' }, { pad: 0 }, { pad: 10 }, { resetPolicy: 'HOURLY' }, { scope: 'X' }, { max: 0, startAt: 5 }, { skipContaining: ['a'] }, { format: '{NNN}'.padEnd(50, 'x') }])
    assert.throws(() => e.setNumbering(1, bad), /./, JSON.stringify(bad));
});

test('call order: default unchanged; WAIT_OVER pulls long waiters first when enabled', () => {
  const e = mk(); const old = e.issue({ serviceId: 1 }); e.tick(50); e.issue({ serviceId: 1, priorityClass: 'PWD' });
  e.setCallOrder([{ rule: 'EMERGENCY' }, { rule: 'WAIT_OVER', maxWaitMinutes: 45 }, { rule: 'PRIORITY_RATIO' }, { rule: 'FIFO' }]);
  const r = e.callNext(1); assert.equal(r.ticketNo, old.ticketNo); assert.equal(r.rule, 'BR-122');
});
test('call order: rearranged so FIFO outranks priority', () => {
  const e = mk(); const a = e.issue({ serviceId: 1 }); e.tick(1); e.issue({ serviceId: 1, priorityClass: 'SENIOR' });
  e.setCallOrder([{ rule: 'FIFO' }, { rule: 'PRIORITY_RATIO' }]);
  assert.equal(e.callNext(1).ticketNo, a.ticketNo);
});
test('call order: disabling emergency removes the jump; NEWEST_FIRST tiebreak', () => {
  const e = mk(); const a = e.issue({ serviceId: 1 }); e.tick(1); e.issue({ serviceId: 1, priorityClass: 'EMERGENCY' });
  e.setCallOrder([{ rule: 'EMERGENCY', enabled: false }, { rule: 'FIFO', tiebreak: 'NEWEST_FIRST' }]);
  const r = e.callNext(1); assert.equal(r.rule, 'BR-08'); assert.equal(r.ticketNo, a.ticketNo);   // regular wins over priority in FIFO (no ratio rule)
  e.complete(1); const b = e.issue({ serviceId: 1 }); e.tick(1); const c = e.issue({ serviceId: 1 });
  e.setCallOrder([{ rule: 'FIFO', tiebreak: 'NEWEST_FIRST' }]); e.callNext(1); assert.equal(e.view(e.tickets.get(c.id)).status, 'CALLED'); assert.equal(e.view(e.tickets.get(b.id)).status, 'WAITING');
});
test('call order: appointment lead minutes is tunable; no FIFO rule still never strands tickets', () => {
  const e = mk(); e.issue({ serviceId: 1 }); e.tick(1); const ap = e.issue({ serviceId: 1, appointmentSlot: '2026-12-01T01:20:00Z' });
  e.setCallOrder([{ rule: 'APPOINTMENT_DUE', leadMinutes: 30 }]);          // slot is 19 min away <= 30 -> due
  assert.equal(e.callNext(1).ticketNo, ap.ticketNo);
});
test('call order validation', () => {
  const e = mk(); for (const bad of [[], [{ rule: 'NOPE' }], [{ rule: 'FIFO' }, { rule: 'FIFO' }], [{ rule: 'WAIT_OVER', maxWaitMinutes: 0 }], [{ rule: 'FIFO', tiebreak: 'X' }]])
    assert.throws(() => e.setCallOrder(bad), /./, JSON.stringify(bad));
});

test('HTTP admin endpoints need the token and apply changes', async () => {
  const srv = createServer(new QueueEngine()); await new Promise(r => srv.listen(0, r)); const base = `http://127.0.0.1:${srv.address().port}`;
  const H = { 'content-type': 'application/json', 'x-staff-token': 'dev-staff' };
  assert.equal((await fetch(base + '/api/admin/numbering')).status, 401);
  const put = await fetch(base + '/api/admin/numbering/1', { method: 'PUT', headers: H, body: JSON.stringify({ format: '{PREFIX}{NNN}', resetPolicy: 'NEVER', pad: 4 }) }); assert.equal(put.status, 200);
  const pv = await (await fetch(base + '/api/admin/numbering/1/preview?count=2', { headers: H })).json(); assert.deepEqual(pv.numbers, ['CON0001', 'CON0002']);
  assert.equal((await fetch(base + '/api/admin/numbering/1', { method: 'PUT', headers: H, body: JSON.stringify({ format: 'x' }) })).status, 400);
  const t = await (await fetch(base + '/api/tickets', { method: 'POST', headers: H, body: JSON.stringify({ serviceId: 1 }) })).json(); assert.equal(t.ticketNo, 'CON0001');
  assert.equal((await fetch(base + '/api/admin/numbering/1/reset', { method: 'POST', headers: H })).status, 200);
  const co = await fetch(base + '/api/admin/call-order', { method: 'PUT', headers: H, body: JSON.stringify({ rules: [{ rule: 'FIFO' }] }) }); assert.equal(co.status, 200);
  srv.close();
});
