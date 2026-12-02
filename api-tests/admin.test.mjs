import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, del, ok, makeUser, makeUserIn, makeTenant, sql, uniq, login, admin, psql } from './billing-kit.mjs';
import { makePatient } from './lib.mjs';

const csv = rows => rows.map(r => r.map(x => /[,"\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x).join(',')).join('\n');
const mobile = () => '09' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
const prc = () => String(Math.floor(10000000 + Math.random() * 89999999)).slice(0, 8);
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

/** A fresh organisation: admin, priority classes, one branch with a code, services CON and LAB. */
async function orgWorld() {
  const tenant = makeTenant(); sql(`INSERT cfg.PriorityClass (PriorityClassCode, TenantId, Label, Rank, RatioEvery) VALUES ('PWD',${tenant},N'PWD',1,2),('SENIOR',${tenant},N'Senior',1,2)`);
  const boss = await makeUserIn(tenant, 'CLINIC_ADMIN'); const code = 'M' + uniq().toUpperCase().slice(-4);
  const branch = ok(await post('/api/org/branches', { name: 'Makati', code }, boss.token), 201);
  const con = ok(await post('/api/org/services', { code: 'CON', name: 'Consultation' }, boss.token), 201), lab = ok(await post('/api/org/services', { code: 'LAB', name: 'Lab' }, boss.token), 201);
  const clinic = ok(await post('/api/org/clinics', { name: 'Cardio', branchId: branch.id, code: 'CARD' }, boss.token), 201);
  return { tenant, boss, branch, code, con, lab, clinic, imp: (type, body, tok = boss.token) => post(`/api/import/${type}`, body, tok), count: q => Number(psql(`SELECT COUNT(*) FROM ${q}`)) };
}

// ---- ports of dev-server/r3-admin.test.js ----
test('patients import: dry run reports every problem; commit skips errors on request; undo', async () => {
  const w = await orgWorld(); const H = ['external_mrn', 'first_name', 'last_name', 'birthdate', 'sex', 'mobile', 'priority_class', 'senior_or_pwd_id'];
  const base = mobile(); const m = n => base.slice(0, 8) + String(n).padStart(3, '0');
  const file = csv([H, ['M1', 'Rosa', 'Dela Cruz', '1948-03-12', 'F', m(142).replace(/^(\d{4})(\d{3})(\d{4})$/, '$1 $2 $3'), 'SENIOR', 'SC-1'], ['M2', 'Jun', 'Reyes', '1990-13-45', 'M', m(143), '', ''], ['M3', 'Liza', 'Moreno', '1985-02-02', 'F', m(144), 'SENIOR', ''],
    ['M4', 'Rosa', 'Dela Cruz', '1948-03-12', 'F', m(142), '', ''], ['M5', 'Ben', 'Lim', '2001-01-01', 'M', m(145), 'NONE', '']]);
  const dry = ok(await w.imp('patients', { csv: file })); assert.equal(dry.dryRun, true); assert.deepEqual([dry.summary.ok, dry.summary.errors, dry.summary.duplicates], [2, 2, 1]); assert.equal(dry.summary.total, 5);
  assert.match(dry.rows.find(r => r.row === 3).messages.join(), /birthdate/); assert.match(dry.rows.find(r => r.row === 4).messages.join(), /senior_or_pwd_id/); assert.match(dry.rows.find(r => r.row === 5).messages.join(), /duplicate patient in this file/);
  assert.equal(dry.rows.length, 3, 'only problem rows are listed'); assert.equal(w.count(`pat.Patient WHERE TenantId = ${w.tenant}`), 0, 'a dry run writes nothing');
  assert.equal((await w.imp('patients', { csv: file, dryRun: false })).status, 422); assert.equal(w.count(`pat.Patient WHERE TenantId = ${w.tenant}`), 0, 'nothing imported until errors are dealt with');
  const done = ok(await w.imp('patients', { csv: file, dryRun: false, skipErrors: true })); assert.equal(done.created, 2); assert.equal(w.count(`pat.Patient WHERE TenantId = ${w.tenant}`), 2); assert.match(done.batchId, /^\d+$/);
  const p = psql(`SELECT Source + '|' + Mobile + '|' + PriorityClass + '|' + ISNULL(IdNumber,'-') + '|' + ExternalMrn + '|' + CONVERT(VARCHAR(10), Birthdate, 23) FROM pat.Patient WHERE TenantId = ${w.tenant} AND LastName = N'Dela Cruz'`); assert.equal(p, `IMPORT|${m(142)}|SENIOR|SC-1|M1|1948-03-12`, 'mobile normalised, source marked');
  assert.equal(ok(await w.imp('patients', { csv: file, dryRun: false, skipErrors: true })).created, 0, 're-import = all duplicates');
  assert.equal((await w.imp('patients', { csv: 'a,b\n1,2' })).status, 400); assert.equal((await w.imp('widgets', { csv: 'x' })).status, 404); assert.equal((await w.imp('patients', { csv: '   ' })).status, 400); assert.equal((await w.imp('patients', {})).status, 400);
  const undo = ok(await post(`/api/import/batches/${done.batchId}/undo`, {}, w.boss.token)); assert.equal(undo.removed, 2); assert.equal(undo.keptBecauseInUse, 0); assert.equal(w.count(`pat.Patient WHERE TenantId = ${w.tenant}`), 0);
  assert.equal((await post(`/api/import/batches/${done.batchId}/undo`, {}, w.boss.token)).status, 409);
  const audit = ok(await get('/api/audit?limit=500', w.boss.token)).events.map(e => e.action); assert.ok(audit.includes('import.commit')); assert.ok(audit.includes('import.patient')); assert.ok(audit.includes('import.undo'));
});

test('CSV parsing: quotes, commas and line breaks inside cells, BOM, CRLF, blank lines; error messages never repeat what was typed', async () => {
  const w = await orgWorld(); const m = mobile();
  const text = '﻿' + 'first_name,last_name,birthdate,mobile,address,sex\r\n' + `"Ana, Maria","Cruz ""Jr""",1990-05-17,${m},"12 Rizal St,\nMakati",F\r\n\r\n` + `Bad,Row,1990-05-17,${mobile()},,MARKER-TOOLONG-VALUE\r\n`;
  const dry = ok(await w.imp('patients', { csv: text })); assert.deepEqual([dry.summary.total, dry.summary.ok, dry.summary.errors], [2, 1, 1]);
  assert.ok(!JSON.stringify(dry).includes('MARKER'), 'no raw cell value in the response'); assert.match(dry.rows[0].messages[0], /sex/);
  ok(await w.imp('patients', { csv: text, dryRun: false, skipErrors: true }));
  assert.equal(psql(`SELECT FirstName + '|' + LastName + '|' + REPLACE(Address, CHAR(10), '/') FROM pat.Patient WHERE TenantId = ${w.tenant}`), 'Ana, Maria|Cruz "Jr"|12 Rizal St,/Makati');
  const bad = ok(await w.imp('users', { csv: 'username,first_name,last_name,email,mobile,role\na,b,c,SECRETVALUE,0000,WIZARDMARK' }));
  assert.ok(!JSON.stringify(bad).includes('SECRETVALUE') && !JSON.stringify(bad).includes('WIZARDMARK') && !JSON.stringify(bad).includes('0000'));
  const room = ok(await w.imp('rooms', { csv: 'branch_code,room_code,display_name,services\nNOBRANCHMARK,R1,Room,SERVICEMARK' })); assert.ok(!JSON.stringify(room).includes('MARK'));
});

test('users and rooms import map codes; doctors need PRC; undo keeps rooms already used', async () => {
  const w = await orgWorld(); const e = n => `${n}.${uniq()}@x.ph`, [ea, eb, ec] = [e('ana'), e('bo'), e('cy')], p1 = prc();
  const u = csv([['username', 'first_name', 'last_name', 'email', 'mobile', 'role', 'doctor_prc_no'], ['a', 'Ana', 'Reyes', ea, mobile(), 'DOCTOR', p1], ['b', 'Bo', 'Lee', eb, '', 'DOCTOR', ''], ['c', 'Cy', 'Tan', ec, '', 'FRONT_DESK', ''], ['d', 'Di', 'Uy', 'bad-email', '', 'WIZARD', ''],
    ['e', 'Ed', 'Po', e('ed'), '', 'DOCTOR', p1]]);
  const r = ok(await w.imp('users', { csv: u, dryRun: false, skipErrors: true })); assert.equal(r.created, 2); assert.equal(r.rows.length, 3);
  assert.match(r.rows.find(x => x.row === 3).messages.join(), /doctor_prc_no \(5 to 8 digits\)/); assert.match(r.rows.find(x => x.row === 6).messages.join(), /doctor_prc_no is repeated in this file/);
  assert.equal(psql(`SELECT Role FROM sec.UserAccount WHERE Email = '${ec}'`), 'SECRETARY'); assert.equal(psql(`SELECT Role + '|' + CAST(MustChangePassword AS VARCHAR(1)) + '|' + CAST(IsActive AS VARCHAR(1)) + '|' + CAST(TenantId AS VARCHAR(12)) FROM sec.UserAccount WHERE Email = '${ea}'`), `DOCTOR|1|1|${w.tenant}`);
  assert.equal(w.count(`clinic.Doctor WHERE TenantId = ${w.tenant}`), 1); assert.equal(psql(`SELECT PrcNo + '|' + QueuePrefix + '|' + Name FROM clinic.Doctor WHERE TenantId = ${w.tenant}`), `${p1}|REY|Ana Reyes`);
  assert.ok(!/password|temporary/i.test(JSON.stringify(r)), 'temp passwords are never returned: ' + JSON.stringify(r)); assert.equal(psql(`SELECT COUNT(*) FROM sys2.Notification WHERE Template = 'invite' AND ToAddress IN ('${ea}','${ec}')`), '2');
  assert.equal(psql(`SELECT COUNT(*) FROM sec.UserAccount WHERE Email IN ('${ea}','${ec}') AND PasswordHash IS NOT NULL AND DATALENGTH(PasswordHash) = 32`), '2');
  const again = ok(await w.imp('users', { csv: u })); assert.equal(again.summary.duplicates, 2, 'existing emails are duplicates');
  assert.equal((await w.imp('users', { csv: csv([['username', 'first_name', 'last_name', 'email', 'mobile', 'role', 'doctor_prc_no'], ['z', 'Zed', 'Zee', e('z'), '', 'DOCTOR', p1]]) })).body.summary.errors, 1, 'a PRC number already in use is an error, not a database failure');
  const rm = csv([['branch_code', 'clinic_code', 'room_code', 'display_name', 'spoken_name_en', 'services'], [w.code.toLowerCase(), 'CARD', 'RM1', 'Rm 1', 'Room one', 'CON;LAB'], ['XXX', '', 'RM2', 'Rm 2', '', 'CON'], [w.code, 'NOPE', 'RM3', 'Rm 3', '', 'CON'], [w.code, '', 'RM4', 'Rm 4', '', 'ZZZ']]);
  const dry = ok(await w.imp('rooms', { csv: rm })); assert.equal(dry.summary.ok, 1); assert.equal(dry.summary.errors, 3);
  const c = ok(await w.imp('rooms', { csv: rm, dryRun: false, skipErrors: true })); assert.equal(c.created, 1);
  const rooms = ok(await get('/api/org/rooms', w.boss.token)).rooms; assert.equal(rooms.length, 1); const room = rooms[0]; assert.equal(room.name, 'Rm 1'); assert.deepEqual([...room.serves].sort(), [w.con.id, w.lab.id].sort()); assert.equal(room.clinicId, w.clinic.id);
  assert.equal(psql(`SELECT Code FROM cfg.ServicePoint WHERE ServicePointId = ${room.id}`), 'RM1'); assert.equal(ok(await w.imp('rooms', { csv: rm })).summary.duplicates, 1);
  ok(await post('/api/tickets', { serviceId: w.con.id }, w.boss.token), 201); assert.equal(ok(await post(`/api/servicepoints/${room.id}/call-next`, {}, w.boss.token)).status, 'CALLED');
  const undo = ok(await post(`/api/import/batches/${c.batchId}/undo`, {}, w.boss.token)); assert.equal(undo.keptBecauseInUse, 1); assert.equal(undo.removed, 0);
  // an unused room goes away with its service links
  const rm2 = csv([['branch_code', 'room_code', 'display_name', 'services', 'spoken_name_fil'], [w.code, 'RX', 'Rm X', 'LAB', 'Silid']]); const c2 = ok(await w.imp('rooms', { csv: rm2, dryRun: false }));
  assert.equal(ok(await post(`/api/import/batches/${c2.batchId}/undo`, {}, w.boss.token)).removed, 1); assert.equal(ok(await get('/api/org/rooms', w.boss.token)).rooms.length, 1);
  assert.equal(psql(`SELECT COUNT(*) FROM cfg.Setting WHERE TenantId = ${w.tenant} AND ScopeType = 'ROOM'`), '1', 'the used room keeps its spoken name; the removed room took its own with it');
});

test('a commit is one transaction: a failure on any row leaves nothing behind', async () => {
  const w = await orgWorld(); const e1 = `ok.${uniq()}@x.ph`, e2 = `boom.${uniq()}@x.ph`;
  psql(`EXEC(N'CREATE TRIGGER trg_import_boom ON clinic.Doctor AFTER INSERT AS IF EXISTS (SELECT 1 FROM inserted WHERE PrcNo = ''9999999'') THROW 51000, ''boom'', 1;')`);
  try {
    const f = csv([['username', 'first_name', 'last_name', 'email', 'mobile', 'role', 'doctor_prc_no'], ['a', 'One', 'Fine', e1, '', 'CASHIER', ''], ['b', 'Two', 'Bad', e2, '', 'DOCTOR', '9999999']]);
    const r = await w.imp('users', { csv: f, dryRun: false }); assert.notEqual(r.status, 200);
    assert.equal(psql(`SELECT COUNT(*) FROM sec.UserAccount WHERE Email IN ('${e1}','${e2}')`), '0'); assert.equal(psql(`SELECT COUNT(*) FROM sys2.Notification WHERE ToAddress IN ('${e1}','${e2}')`), '0'); assert.equal(w.count(`sys2.ImportBatch WHERE TenantId = ${w.tenant}`), 0);
  } finally { psql('DROP TRIGGER clinic.trg_import_boom'); }
});

test('undo: only within 24 hours, never what has been used since, never another organisation\'s batch', async () => {
  const w = await orgWorld(); const e1 = `used.${uniq()}@x.ph`, e2 = `idle.${uniq()}@x.ph`;
  const f = csv([['username', 'first_name', 'last_name', 'email', 'mobile', 'role'], ['a', 'Used', 'One', e1, '', 'CASHIER'], ['b', 'Idle', 'Two', e2, '', 'NURSE']]); const b = ok(await w.imp('users', { csv: f, dryRun: false }));
  const used = Number(psql(`SELECT UserId FROM sec.UserAccount WHERE Email = '${e1}'`)); ok(await post(`/api/users/${used}/password`, { password: 'Temp!pass1234' }, w.boss.token)); await login(e1, 'Temp!pass1234');   // the user logged in: they have acted in the system
  const other = await makeUserIn(makeTenant(), 'CLINIC_ADMIN'); assert.equal((await post(`/api/import/batches/${b.batchId}/undo`, {}, other.token)).status, 404);
  assert.equal((await post('/api/import/batches/999999/undo', {}, w.boss.token)).status, 404); assert.equal((await post('/api/import/batches/abc/undo', {}, w.boss.token)).status, 404);
  psql(`UPDATE sys2.ImportBatch SET CreatedAt = DATEADD(HOUR, -25, SYSUTCDATETIME()) WHERE BatchId = ${b.batchId}`);
  const late = await post(`/api/import/batches/${b.batchId}/undo`, {}, w.boss.token); assert.equal(late.status, 409); assert.match(late.body.error, /24 hours/);
  psql(`UPDATE sys2.ImportBatch SET CreatedAt = DATEADD(HOUR, -23, SYSUTCDATETIME()) WHERE BatchId = ${b.batchId}`);
  const u = ok(await post(`/api/import/batches/${b.batchId}/undo`, {}, w.boss.token)); assert.deepEqual([u.removed, u.keptBecauseInUse], [1, 1]);
  assert.equal(psql(`SELECT COUNT(*) FROM sec.UserAccount WHERE Email IN ('${e1}','${e2}')`), '1');
  // patients with a bill are kept
  const pf = csv([['first_name', 'last_name', 'birthdate', 'mobile'], ['Kept', 'Patient', '1980-01-01', mobile()], ['Gone', 'Patient', '1980-01-02', mobile()]]); const pb = ok(await w.imp('patients', { csv: pf, dryRun: false }));
  const pid = psql(`SELECT PatientId FROM pat.Patient WHERE TenantId = ${w.tenant} AND FirstName = N'Kept'`); ok(await post('/api/bills', { patientId: pid }, w.boss.token), 201);
  const pu = ok(await post(`/api/import/batches/${pb.batchId}/undo`, {}, w.boss.token)); assert.deepEqual([pu.removed, pu.keptBecauseInUse], [1, 1]);
});

test('parallel commits of one file never create a person twice', async () => {
  const w = await orgWorld(); const rows = [['first_name', 'last_name', 'birthdate', 'mobile']]; for (let i = 0; i < 25; i++) rows.push([`P${i}`, 'Parallel', '1990-01-01', mobile()]);
  const rs = await Promise.all([1, 2, 3, 4].map(() => w.imp('patients', { csv: csv(rows), dryRun: false })));
  for (const r of rs) assert.equal(r.status, 200, r.text); assert.equal(rs.map(r => r.body.created).sort((a, b) => a - b).join(), '0,0,0,25'); assert.equal(w.count(`pat.Patient WHERE TenantId = ${w.tenant}`), 25);
});

test('limits: 5000 rows, 5 MB, missing columns; a 5000-row file imports in one go', async () => {
  const w = await orgWorld(); const head = 'first_name,last_name,birthdate,mobile'; const mk = n => head + '\n' + Array.from({ length: n }, (_, i) => `F${i},L${i},1990-01-01,09${String(100000000 + i)}`).join('\n');
  const big = ok(await w.imp('patients', { csv: mk(5000) })); assert.equal(big.summary.ok, 5000); const t0 = Date.now();
  const done = ok(await w.imp('patients', { csv: mk(5000), dryRun: false })); assert.equal(done.created, 5000); assert.ok(Date.now() - t0 < 120000); assert.equal(w.count(`pat.Patient WHERE TenantId = ${w.tenant}`), 5000);
  assert.equal((await w.imp('patients', { csv: mk(5001) })).status, 400);
  assert.equal((await w.imp('patients', { csv: 'first_name,last_name\nA,B' })).body.error, 'Missing columns: birthdate, mobile');
  assert.equal((await w.imp('patients', { csv: 'first_name,last_name,birthdate,mobile\n' + 'x'.repeat(5_000_001) })).status, 413);
  assert.equal(ok(await post(`/api/import/batches/${done.batchId}/undo`, {}, w.boss.token)).removed, 5000);
});

test('import: role gating and organisation isolation', async () => {
  const w = await orgWorld(); const cashier = await makeUserIn(w.tenant, 'CASHIER'); const nurse = await makeUserIn(w.tenant, 'NURSE'); const pat = await makePatient();
  const body = { csv: 'first_name,last_name,birthdate,mobile\nA,B,1990-01-01,' + mobile() };
  for (const t of ['patients', 'users', 'rooms']) { assert.equal((await post(`/api/import/${t}`, body)).status, 401); for (const x of [cashier, nurse, pat]) assert.equal((await post(`/api/import/${t}`, body, x.token)).status, 403); }
  for (const x of [undefined, cashier.token, nurse.token, pat.token]) assert.equal((await post('/api/import/batches/1/undo', {}, x)).status, x ? 403 : 401);
  // another organisation's admin importing the same person creates a separate record in their own organisation
  const o = await orgWorld(); const same = { csv: 'first_name,last_name,birthdate,mobile\nTwin,Person,1990-01-01,09171112222' };
  assert.equal(ok(await w.imp('patients', { ...same, dryRun: false })).created, 1); assert.equal(ok(await o.imp('patients', { ...same, dryRun: false })).created, 1); assert.equal(o.count(`pat.Patient WHERE TenantId = ${o.tenant}`), 1);
  // rooms resolve branch codes only inside the caller's organisation
  const rooms = ok(await o.imp('rooms', { csv: `branch_code,room_code,display_name\n${w.code},R1,Room` })); assert.equal(rooms.summary.errors, 1);
});

// ---- reports ----
test('reports summarise waits, volumes, services, channels, hours, revenue and appointments (branch-local days, one organisation only)', async () => {
  const w = await orgWorld(); const room = ok(await post('/api/org/rooms', { name: 'R', serves: [w.con.id] }, w.boss.token), 201); const sleep = ms => new Promise(r => setTimeout(r, ms));
  const t1 = ok(await post('/api/tickets', { serviceId: w.con.id, patientName: 'A' }, w.boss.token), 201); await sleep(1200);
  ok(await post('/api/tickets', { serviceId: w.con.id, priorityClass: 'PWD', channel: 'APP' }, w.boss.token), 201); const lab = ok(await post('/api/tickets', { serviceId: w.lab.id }, w.boss.token), 201);
  ok(await post(`/api/servicepoints/${room.id}/call-next`, {}, w.boss.token)); await sleep(1100); ok(await post(`/api/servicepoints/${room.id}/start`, {}, w.boss.token)); await sleep(1100); ok(await post(`/api/servicepoints/${room.id}/complete`, {}, w.boss.token));
  const day = ok(await get('/api/cashier/z-report', w.boss.token)).date; assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  const r = ok(await get(`/api/reports/summary?from=${day}&to=${day}`, w.boss.token));
  assert.deepEqual(r.range, { from: day, to: day }); assert.equal(r.tickets.issued, 3); assert.equal(r.tickets.done, 1); assert.equal(r.tickets.waiting, 2); assert.equal(r.tickets.noShow, 0); assert.equal(r.tickets.cancelled, 0);
  assert.deepEqual(r.tickets.byService, { Consultation: 2, Lab: 1 }); assert.deepEqual(r.tickets.byChannel, { KIOSK: 2, APP: 1 }); assert.deepEqual(r.tickets.byPriority, { NONE: 2, PWD: 1 });
  assert.ok(r.waitMinutes.average >= 0.0 && r.waitMinutes.average < 2, JSON.stringify(r.waitMinutes)); assert.ok(r.waitMinutes.max >= r.waitMinutes.average); assert.equal(r.waitMinutes.over30, 0); assert.equal(typeof r.serviceMinutes.average, 'number'); assert.ok(r.serviceMinutes.average >= 0 && r.serviceMinutes.average < 1);
  assert.equal(Object.values(r.byHour).reduce((a, b) => a + b, 0), 3); assert.ok(Object.keys(r.byHour).every(h => /^\d\d$/.test(h)));
  const none = ok(await get('/api/reports/summary?from=2001-01-01&to=2001-01-02', w.boss.token)); assert.equal(none.tickets.issued, 0); assert.equal(none.waitMinutes.average, null); assert.equal(none.serviceMinutes.average, null); assert.deepEqual(none.revenue, { collected: 0, refunded: 0, net: 0, online: 0 });
  assert.equal(ok(await get('/api/reports/summary', w.boss.token)).tickets.issued, 3); assert.deepEqual(ok(await get('/api/reports/summary', w.boss.token)).range, { from: '0000-00-00', to: '9999-99-99' });
  for (const q of ['from=yesterday', 'to=2026-13-01', 'from=2026-1-1']) assert.equal((await get(`/api/reports/summary?${q}`, w.boss.token)).status, 400);
  const other = await orgWorld(); assert.equal(ok(await get('/api/reports/summary', other.boss.token)).tickets.issued, 0, 'another organisation sees nothing of ours');
  // revenue from the ledger (a refund counts against the payment's day, like the dev server)
  const cash = await makeUserIn(w.tenant, 'CASHIER'), boss2 = await makeUserIn(w.tenant, 'CLINIC_ADMIN'); const pr = ok(await post('/api/billing/prices', { code: 'CON', name: 'Con', price: 500 }, w.boss.token), 201).id;
  const bill = ok(await post('/api/bills', { ticketId: t1.id }, cash.token), 201).id; ok(await post(`/api/bills/${bill}/items`, { priceId: pr }, cash.token)); const paid = ok(await post(`/api/bills/${bill}/pay`, { method: 'CASH' }, cash.token), 201);
  const pid = paid.bill.receipts[0].id; ok(await post(`/api/payments/${pid}/refund`, { amount: 120.5, reason: 'r', approverUserId: boss2.id, approverPassword: boss2.password }, cash.token));
  const rev = ok(await get(`/api/reports/summary?from=${day}&to=${day}`, w.boss.token)).revenue; assert.deepEqual(rev, { collected: 500, refunded: 120.5, net: 379.5, online: 0 });
  // appointments by status (rows written directly: the booking API belongs to another module)
  const doc = ok(await post('/api/providers', { name: 'Dr R', prcNo: prc(), clinicIds: [w.clinic.id], queuePrefix: 'DRR' }, w.boss.token), 201);
  const pt = Number(psql(`INSERT pat.Patient (TenantId, FirstName, LastName) OUTPUT INSERTED.PatientId VALUES (${w.tenant}, N'Ap', N'Pt')`));
  const slot = h => `DATEADD(HOUR, ${h}, CAST(CAST(SYSUTCDATETIME() AS DATE) AS DATETIME2))`;
  psql(`INSERT appt.Appointment (TenantId, PatientId, DoctorId, ClinicId, SlotStart, Mode, Status) VALUES (${w.tenant}, ${pt}, ${doc.id}, ${w.clinic.id}, ${slot(1)}, 'IN_PERSON', 'CHECKED_IN'), (${w.tenant}, ${pt}, ${doc.id}, ${w.clinic.id}, ${slot(2)}, 'ONLINE', 'BOOKED'), (${w.tenant}, ${pt}, ${doc.id}, ${w.clinic.id}, ${slot(3)}, 'ONLINE', 'CANCELLED')`);
  const wide = ok(await get(`/api/reports/summary?from=${new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10)}`, w.boss.token));
  assert.deepEqual(wide.appointments, { CHECKED_IN: 1, BOOKED: 1, CANCELLED: 1 }); assert.equal(wide.onlineConsults, 1);
});

test('doctor report: sessions, patients seen, no-shows', async () => {
  const w = await orgWorld(); const room = ok(await post('/api/org/rooms', { name: 'R', serves: [w.con.id] }, w.boss.token), 201);
  const doc = ok(await post('/api/providers', { name: 'Dr Seen', prcNo: prc(), clinicIds: [w.clinic.id], queuePrefix: 'SEN' }, w.boss.token), 201); const idle = ok(await post('/api/providers', { name: 'Dr Idle', prcNo: prc(), clinicIds: [w.clinic.id] }, w.boss.token), 201);
  const s = ok(await post('/api/sessions', { providerId: doc.id, clinicId: w.clinic.id, date: today(), roomId: room.id, serviceId: w.con.id }, w.boss.token), 201); ok(await post(`/api/sessions/${s.id}/open`, {}, w.boss.token));
  ok(await post(`/api/sessions/${s.id}/tickets`, { patientName: 'One' }, w.boss.token), 201); ok(await post(`/api/sessions/${s.id}/tickets`, { patientName: 'Two' }, w.boss.token), 201);
  ok(await post(`/api/servicepoints/${room.id}/call-next`, {}, w.boss.token)); ok(await post(`/api/servicepoints/${room.id}/start`, {}, w.boss.token)); ok(await post(`/api/servicepoints/${room.id}/complete`, {}, w.boss.token));
  ok(await post(`/api/servicepoints/${room.id}/call-next`, {}, w.boss.token)); ok(await post(`/api/servicepoints/${room.id}/no-show`, {}, w.boss.token));
  const d = ok(await get('/api/reports/doctors', w.boss.token)).doctors; assert.deepEqual(d.map(x => [x.id, x.name, x.sessions, x.patientsSeen, x.noShows]), [[doc.id, 'Dr Seen', 1, 1, 1], [idle.id, 'Dr Idle', 0, 0, 0]]);
  const o = await orgWorld(); assert.deepEqual(ok(await get('/api/reports/doctors', o.boss.token)).doctors, []);
});

test('reports: admins only', async () => {
  const w = await orgWorld(); const cashier = await makeUserIn(w.tenant, 'CASHIER'); const doc = await makeUserIn(w.tenant, 'DOCTOR'); const pat = await makePatient();
  for (const p of ['/api/reports/summary', '/api/reports/doctors']) { assert.equal((await get(p)).status, 401); for (const x of [cashier, doc, pat]) assert.equal((await get(p, x.token)).status, 403, p); }
});

// ---- voice settings ----
test('voice settings inherit org -> scope; validated; TV reads the merged result', async () => {
  const w = await orgWorld(); const scope = 'room:' + Math.floor(Math.random() * 1e6); const dev = await admin();
  const def = ok(await get('/api/public/voice')); assert.equal(def.languages.length, 2); assert.equal(def.speed, 0.95); assert.ok(def.templates.en.includes('{no}'));
  const org = ok(await get('/api/settings/voice', w.boss.token)); assert.deepEqual(Object.keys(org.scopes), ['org']); assert.equal(org.effective.volume, 1);
  ok(await put(`/api/settings/voice/${scope}`, { languages: ['fil'], speed: 0.8, templates: { fil: 'Numero {no}, {room}.' } }, dev));
  const eff = ok(await get(`/api/public/voice?scope=${scope}`)); assert.deepEqual(eff.languages, ['fil']); assert.equal(eff.speed, 0.8); assert.equal(eff.volume, 1); assert.equal(eff.templates.fil, 'Numero {no}, {room}.');
  const chain = ok(await get(`/api/public/voice?scope=${encodeURIComponent('org>branch:1>' + scope)}`)); assert.deepEqual(chain.languages, ['fil']);
  assert.deepEqual(ok(await get('/api/public/voice?scope=nothing%3A1')).languages, ['en', 'fil'], 'an unknown scope falls back to the org defaults');
  for (const bad of [{ speed: 3 }, { speed: 0.5 }, { speed: '0.8' }, { templates: { en: 'Hello' } }, { templates: { en: 'No {no} only' } }, { templates: { jp: 'x {no} {room}' } }, { templates: { en: 'x {no} {room} ' + 'y'.repeat(200) } }, { languages: ['jp'] }, { languages: [] },
    { repeat: 4 }, { repeat: 0 }, { repeat: 1.5 }, { volume: 2 }, { volume: -1 }, { style: 'x' }, { tone: 'x' }, { evil: 'script' }, { speed: null }]) assert.equal((await put('/api/settings/voice/org', bad, w.boss.token)).status, 400, JSON.stringify(bad));
  for (const s of ['bad scope', 'x', 'Room:1', 'room:', 'room:a b', 'room:' + 'x'.repeat(80)]) assert.equal((await put(`/api/settings/voice/${encodeURIComponent(s)}`, {}, w.boss.token)).status, 400, s);
  assert.equal((await put('/api/settings/voice/org', { speed: 1.1, tone: 'bell', style: 'words', repeat: 2, volume: 0.5 }, w.boss.token)).status, 200);
  const mine = ok(await get('/api/settings/voice', w.boss.token)); assert.equal(mine.effective.speed, 1.1); assert.equal(mine.scopes.org.tone, 'bell'); assert.equal(mine.scopes.org.languages.length, 2, 'unchanged keys keep their defaults');
  assert.equal(ok(await get('/api/public/voice')).speed, 0.95, 'another organisation\'s setting does not reach the TV of the default organisation');
  await del(`/api/settings/voice/${scope}`, dev); assert.equal(ok(await get(`/api/public/voice?scope=${scope}`)).languages.length, 2);
  assert.equal((await del('/api/settings/voice/org', w.boss.token)).status, 400); assert.equal(ok(await del('/api/settings/voice/room:777', w.boss.token)).ok, true);
  const audit = ok(await get('/api/audit?limit=500', w.boss.token)).events.map(e => e.action); assert.ok(audit.includes('settings.voice')); assert.ok(audit.includes('settings.voice.reset'));
  const cashier = await makeUserIn(w.tenant, 'CASHIER'); for (const [m, p, b] of [['GET', '/api/settings/voice'], ['PUT', '/api/settings/voice/org', {}], ['DELETE', '/api/settings/voice/room:1']])
    assert.equal((await fetch(process.env.API_URL + p, { method: m, headers: { 'content-type': 'application/json', authorization: `Bearer ${cashier.token}` }, body: b ? JSON.stringify(b) : undefined })).status, 403);
  assert.equal((await put('/api/settings/voice/org', { speed: 1 })).status, 401);
});
