import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, ok, admin, makeUser, makePatient, world, uniq, sleep, URL_ } from './lib.mjs';

test('config: the shape the kiosk, TV and app read (priorityClasses is an object keyed by code, with NONE)', async () => {
  const c = ok(await get('/api/config'));
  assert.ok(c.branch.name); assert.ok(c.services.length >= 3); assert.ok(c.services[0].prefix && c.services[0].pad);
  assert.equal(Array.isArray(c.priorityClasses), false); assert.equal(c.priorityClasses.NONE.label, 'Regular');
  assert.equal(c.priorityClasses.SENIOR.ratioEvery, 2); assert.equal(c.priorityClasses.EMERGENCY.rank, 0);
  assert.ok(c.rooms.every(r => Array.isArray(r.serves) && r.name));
});

test('issue a ticket without logging in: 201, number, position, wait estimate; no patient details in the public view', async () => {
  const w = await world();
  const r = ok(await w.issue({ patientName: 'Secret Name', mobile: '09171234567' }), 201);
  assert.match(r.ticketNo, new RegExp(`^${w.code}-001$`)); assert.equal(r.status, 'WAITING'); assert.equal(r.position, 1); assert.ok(r.etaMinutes >= 1);
  assert.equal(r.patientName, undefined, 'the public view must not carry the name'); assert.equal(r.patientId, undefined);
  const r2 = ok(await w.issue(), 201); assert.equal(r2.ticketNo, `${w.code}-002`); assert.equal(r2.position, 2);
  const pub = ok(await get(`/api/tickets/${r.id}`)); assert.equal(pub.patientName, undefined);
  const staff = ok(await get(`/api/tickets/${r.id}`, w.a)); assert.equal(staff.patientName, 'Secret Name');
  const board = JSON.stringify(ok(await get('/api/board'))); assert.ok(!board.includes('Secret Name'), 'the public TV board never shows names');
  assert.equal((await get('/api/tickets/99999999')).status, 404);
});

test('issue: validation (service required, unknown service, unknown priority class, bad channel)', async () => {
  assert.equal((await post('/api/tickets', {})).status, 400);
  assert.equal((await post('/api/tickets', { serviceId: 99999 })).status, 404);
  const w = await world(); assert.equal((await w.issue({ priorityClass: 'WIZARD' })).status, 400);
  assert.equal((await w.issue({ channel: 'x; DROP TABLE' })).status, 400);
  assert.equal((await w.issue({ patientName: 'x'.repeat(200) })).status, 400);
});

test('priority numbering: separate series with the priority prefix (PCON-001 style)', async () => {
  const w = await world(); ok(await w.issue(), 201);
  const p = ok(await w.issue({ priorityClass: 'SENIOR' }), 201); assert.equal(p.ticketNo, `P${w.code}-001`);
});

test('call order: emergency first (BR-05), then regular vs priority ratio (BR-07), then first come first served (BR-08)', async () => {
  const w = await world();
  const r1 = ok(await w.issue(), 201), r2 = ok(await w.issue(), 201), s1 = ok(await w.issue({ priorityClass: 'SENIOR' }), 201), e1 = ok(await w.issue({ priorityClass: 'EMERGENCY' }), 201);
  const order = [];
  for (let i = 0; i < 4; i++) { const n = ok(await w.next()); order.push([n.ticketNo, n.rule]); ok(await w.act('start')); ok(await w.act('complete')); }
  assert.deepEqual(order, [[e1.ticketNo, 'BR-05'], [r1.ticketNo, 'BR-08'], [r2.ticketNo, 'BR-08'], [s1.ticketNo, 'BR-07']]);
  assert.equal((await w.next()).status, 204, 'nobody waiting gives 204');
});

test('a priority patient is served at once when no regular patient is waiting (BR-07)', async () => {
  const w = await world(); const s = ok(await w.issue({ priorityClass: 'PWD' }), 201); const n = ok(await w.next()); assert.equal(n.ticketNo, s.ticketNo); assert.equal(n.rule, 'BR-07'); ok(await w.act('complete'));
});

test('appointment time: only staff can set it. A kiosk user cannot jump the queue with a fake appointment slot (BR-06)', async () => {
  const w = await world(); const now = new Date().toISOString();
  const r1 = ok(await w.issue(), 201); const sneaky = ok(await w.issue({ appointmentSlot: now }), 201);
  const first = ok(await w.next()); assert.equal(first.ticketNo, r1.ticketNo, 'the anonymous appointmentSlot is ignored'); ok(await w.act('complete'));
  const real = ok(await w.issue({ appointmentSlot: now }, w.a), 201);   // staff sets it
  const second = ok(await w.next()); assert.equal(second.ticketNo, real.ticketNo); assert.equal(second.rule, 'BR-06'); ok(await w.act('complete'));
  assert.equal(ok(await w.next()).ticketNo, sneaky.ticketNo); ok(await w.act('complete'));
});

test('room actions need staff; the state machine rejects wrong order', async () => {
  const w = await world(); ok(await w.issue(), 201);
  assert.equal((await post(`/api/servicepoints/${w.room.id}/call-next`, {})).status, 401);
  const p = await makePatient(); assert.equal((await post(`/api/servicepoints/${w.room.id}/call-next`, {}, p.token)).status, 403);
  assert.equal((await w.act('start')).status, 409, 'nothing called yet'); assert.equal((await w.act('complete')).status, 409);
  const n = ok(await w.next()); assert.equal(n.status, 'CALLED'); assert.equal(n.servicePoint, w.room.name);
  assert.equal((await w.next()).status, 409, 'finish the current ticket first');
  ok(await w.act('recall')); assert.equal((await w.act('recall')).status, 200);
  const s = ok(await w.act('start')); assert.equal(s.status, 'SERVING'); assert.equal((await w.act('start')).status, 409); assert.equal((await w.act('no-show')).status, 409, 'only a called ticket can be a no-show');
  assert.equal(ok(await w.act('complete')).status, 'DONE'); assert.equal((await w.act('complete')).status, 409);
  assert.equal((await post(`/api/servicepoints/${w.room.id}/dance`, {}, w.a)).status, 404); assert.equal((await post('/api/servicepoints/99999/call-next', {}, w.a)).status, 404);
});

test('no-show frees the room; the dev staff token works in Development', async () => {
  const w = await world(); const t = ok(await w.issue(), 201); ok(await w.next());
  const r = await post(`/api/servicepoints/${w.room.id}/no-show`, {}, undefined, w.staff); assert.equal(r.body.status, 'NO_SHOW'); assert.equal(r.body.ticketNo, t.ticketNo);
  assert.equal(ok(await get('/api/board')).rooms.find(x => x.id === w.room.id).current, null);
});

test('cancel a waiting ticket: staff only; not twice; not once called', async () => {
  const w = await world(); const a = ok(await w.issue(), 201), b = ok(await w.issue(), 201);
  assert.equal((await post(`/api/tickets/${a.id}/cancel`, {})).status, 401, 'anonymous cancel is refused: ids are guessable');
  assert.equal(ok(await post(`/api/tickets/${a.id}/cancel`, {}, w.a)).status, 'CANCELLED'); assert.equal((await post(`/api/tickets/${a.id}/cancel`, {}, w.a)).status, 409);
  assert.equal(ok(await w.next()).ticketNo, b.ticketNo, 'the cancelled ticket is skipped'); assert.equal((await post(`/api/tickets/${b.id}/cancel`, {}, w.a)).status, 409);
  ok(await w.act('complete')); assert.equal((await post('/api/tickets/99999999/cancel', {}, w.a)).status, 404);
});

test('room status: pause and close stop calls; cannot change while serving; bad status is 400', async () => {
  const w = await world(); ok(await w.issue(), 201);
  assert.equal((await w.act('status', w.room, { status: 'WIZARD' })).status, 400);
  ok(await w.act('status', w.room, { status: 'PAUSED' })); assert.equal((await w.next()).status, 409);
  ok(await w.act('status', w.room, { status: 'CLOSED' })); assert.equal((await w.next()).status, 409);
  ok(await w.act('status', w.room, { status: 'OPEN' })); ok(await w.next());
  assert.equal((await w.act('status', w.room, { status: 'CLOSED' })).status, 409, 'finish the current ticket first');
  ok(await w.act('complete'));
});

test('two rooms calling at the same moment never get the same ticket; one room double-clicking gets one ticket', async () => {
  const w = await world({ rooms: 3 }); for (let i = 0; i < 6; i++) ok(await w.issue(), 201);
  const rs = await Promise.all(w.rooms.map(r => w.next(r))); assert.ok(rs.every(r => r.status === 200), JSON.stringify(rs.map(r => r.status)));
  assert.equal(new Set(rs.map(r => r.body.id)).size, 3, 'three different tickets');
  const dbl = await Promise.all([w.next(w.rooms[0]), w.next(w.rooms[0]), w.next(w.rooms[0])]);
  assert.equal(dbl.filter(r => r.status === 409).length, 3, 'the room is already busy, so every extra call is refused');
});

test('many rooms and many tickets at once: no ticket is ever called twice', async () => {
  const w = await world({ rooms: 4 }); for (let i = 0; i < 12; i++) ok(await w.issue(), 201);
  const called = [];
  for (let round = 0; round < 3; round++) {
    const rs = await Promise.all(w.rooms.map(r => w.next(r))); for (const r of rs) { assert.equal(r.status, 200, r.text); called.push(r.body.id); }
    for (const room of w.rooms) ok(await w.act('complete', room));
  }
  assert.equal(called.length, 12); assert.equal(new Set(called).size, 12, 'every ticket was called exactly once');
});

test('30 people taking a number at once all get different numbers', async () => {
  const w = await world(); const rs = await Promise.all(Array.from({ length: 30 }, () => w.issue()));
  assert.ok(rs.every(r => r.status === 201), JSON.stringify(rs.filter(r => r.status !== 201).map(r => r.text)));
  const nos = rs.map(r => r.body.ticketNo); assert.equal(new Set(nos).size, 30);
  assert.deepEqual([...nos].sort(), Array.from({ length: 30 }, (_, i) => `${w.code}-${String(i + 1).padStart(3, '0')}`), 'no gaps, no duplicates');
});

test('offline replay: the same clientRef never creates a second ticket', async () => {
  const w = await world(); const ref = 'offline-' + uniq();
  const a = ok(await w.issue({ clientRef: ref, issuedOfflineAt: new Date().toISOString() }, w.a), 201);
  const rs = await Promise.all([w.issue({ clientRef: ref }, w.a), w.issue({ clientRef: ref }, w.a), w.issue({ clientRef: ref }, w.a)]);
  assert.ok(rs.every(r => r.status === 201 && r.body.id === a.id), JSON.stringify(rs.map(r => r.text))); assert.equal((await w.issue({}, w.a)).body.ticketNo, `${w.code}-002`);
});

test('numbering admin: read, validate, save, preview unsaved settings, restart', async () => {
  const w = await world(); const sec = await makeUser('SECRETARY');
  const n = ok(await get('/api/admin/numbering', w.a)); const me = n.services.find(s => s.code === w.code); assert.equal(me.numbering.format, '{PP}{PREFIX}-{NNN}'); assert.ok(n.tokens.includes('NNN')); assert.ok(n.shifts.length >= 3);
  const bad = async (b, re) => { const r = await put(`/api/admin/numbering/${w.svc.id}`, b, w.a); assert.equal(r.status, 400, JSON.stringify(b)); assert.match(r.body.error, re); };
  await bad({ format: 'ABC' }, /\{NNN\}/); await bad({ format: '{NNN}{WIZ}' }, /Unknown token/); await bad({ format: '{NNN}', pad: 0 }, /Digits/); await bad({ format: '{NNN}', resetPolicy: 'HOURLY' }, /reset policy/);
  await bad({ format: '{NNN}', scope: 'GALAXY' }, /scope/); await bad({ format: '{NNN}', startAt: 10, max: 5 }, /Max/); await bad({ format: '{NNN}', skipContaining: ['x'] }, /Skip/); await bad({ format: '{NNN}'.repeat(10) }, /too long/);
  assert.equal((await put(`/api/admin/numbering/${w.svc.id}`, { format: '{NNN}' }, sec.token)).status, 403, 'only admins change numbering');
  assert.equal((await put('/api/admin/numbering/99999', { format: '{NNN}' }, w.a)).status, 404); assert.equal((await put(`/api/admin/numbering/${w.svc.id}`, { format: '{NNN}' })).status, 401);
  const pv = ok(await post(`/api/admin/numbering/${w.svc.id}/preview`, { format: '{PP}{YY}-{NNN}', pad: 4, startAt: 100, skipContaining: ['1'] }, w.a)); assert.match(pv.regular[0], /^\d\d-0200$/); assert.equal(pv.regular.length, 4); assert.equal(pv.priority.length, 2); assert.match(pv.priority[0], /^P\d\d-0200$/);
  assert.equal(ok(await get(`/api/admin/numbering/${w.svc.id}/preview?count=2`, w.a)).numbers.length, 2);
  assert.equal(ok(await w.issue(), 201).ticketNo, `${w.code}-001`, 'a preview consumes nothing');
  ok(await put(`/api/admin/numbering/${w.svc.id}`, { format: '{SVC}/{NNN}', pad: 4, startAt: 5, skipContaining: ['7'] }, w.a));
  assert.equal(ok(await w.issue(), 201).ticketNo, `${w.code}/0002`, 'counter continues; new layout');
  for (const x of [3, 4, 5, 6]) ok(await w.issue(), 201);
  assert.equal(ok(await w.issue(), 201).ticketNo, `${w.code}/0008`, '7 is skipped');
  ok(await post(`/api/admin/numbering/${w.svc.id}/reset`, {}, w.a)); assert.equal(ok(await w.issue(), 201).ticketNo, `${w.code}/0005`, 'restart goes back to the start number');
  assert.equal((await post(`/api/admin/numbering/${w.svc.id}/reset`, {}, sec.token)).status, 403);
});

test('numbering: max wraps to the start and never reuses a number that is still waiting', async () => {
  const w = await world(); ok(await put(`/api/admin/numbering/${w.svc.id}`, { format: '{PREFIX}{NNN}', pad: 2, startAt: 1, max: 3 }, w.a));
  const nos = []; for (let i = 0; i < 3; i++) nos.push(ok(await w.issue(), 201).ticketNo);
  assert.deepEqual(nos, [`${w.code}01`, `${w.code}02`, `${w.code}03`]);
  const r = await w.issue(); assert.equal(r.status, 409, 'all 3 numbers are still waiting'); assert.match(r.body.error, /No free ticket number/);
  ok(await w.next()); ok(await w.act('complete')); assert.equal(ok(await w.issue(), 201).ticketNo, `${w.code}01`, 'wrapped around to the freed number');
});

test('call-order admin: validate and save; a reordered rule list changes who is called (restored afterwards)', async () => {
  const a = await admin(); const orig = ok(await get('/api/admin/call-order', a)); assert.ok(orig.available.includes('FIFO')); assert.deepEqual(orig.rules.map(r => r.rule), ['EMERGENCY', 'APPOINTMENT_DUE', 'WAIT_OVER', 'PRIORITY_RATIO', 'FIFO']);
  const bad = async (rules, re) => { const r = await put('/api/admin/call-order', { rules }, a); assert.equal(r.status, 400, JSON.stringify(rules)); assert.match(r.body.error, re); };
  await bad([], /at least one/); await bad([{ rule: 'MAGIC' }], /Unknown rule/); await bad([{ rule: 'FIFO' }, { rule: 'FIFO' }], /twice/); await bad([{ rule: 'APPOINTMENT_DUE', leadMinutes: 999 }], /Lead/); await bad([{ rule: 'WAIT_OVER', maxWaitMinutes: 0 }], /Max wait/); await bad([{ rule: 'FIFO', tiebreak: 'RANDOM' }], /tiebreak/);
  const sec = await makeUser('SECRETARY'); assert.equal((await put('/api/admin/call-order', { rules: [{ rule: 'FIFO' }] }, sec.token)).status, 403);
  try {
    ok(await put('/api/admin/call-order', { rules: [{ rule: 'FIFO', tiebreak: 'NEWEST_FIRST' }] }, a));
    const w = await world(); ok(await w.issue(), 201); const last = ok(await w.issue(), 201); ok(await w.issue({ priorityClass: 'EMERGENCY' }), 201);
    const n = ok(await w.next()); assert.equal(n.ticketNo, last.ticketNo, 'newest regular ticket first; emergency no longer jumps the queue because that rule is gone'); assert.equal(n.rule, 'BR-08'); ok(await w.act('complete'));
  } finally { ok(await put('/api/admin/call-order', { rules: orig.rules }, a)); }
  assert.deepEqual(ok(await get('/api/admin/call-order', a)).rules.map(r => r.rule), orig.rules.map(r => r.rule));
});

test('live events: a new ticket reaches an open /events stream', async () => {
  const w = await world(); const ctl = new AbortController(); const res = await fetch(URL_ + '/events', { signal: ctl.signal }); assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /event-stream/);
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ''; await sleep(300);
  let ev = null, t;
  try {
  t = ok(await w.issue(), 201); const until = Date.now() + 6000;
  while (!ev && Date.now() < until) {
    const { value } = await Promise.race([reader.read(), sleep(1000).then(() => ({}))]); if (value) buf += dec.decode(value);
    for (const line of buf.match(/data: (\{.*\})\n\n/g) || []) { const j = JSON.parse(line.slice(6)); if (j.type === 'ticket.issued' && j.ticket.ticketNo === t.ticketNo) ev = j; }
  }
  } finally { ctl.abort(); }
  assert.ok(ev, 'got ticket.issued for ' + t.ticketNo);
});
