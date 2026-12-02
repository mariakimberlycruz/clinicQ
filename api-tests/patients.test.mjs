import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { get, post, ok, admin, makeUser, makeTenant, makeUserIn, sql as rawSql, uniq } from './lib.mjs';
/** Test setup / inspection as the platform (row-level security would hide tenant rows from a bare login). */
const sql = q => rawSql("EXEC sp_set_session_context N'IsPlatform', 1; " + q);

const root = path.resolve(import.meta.dirname, '..');
const filesDir = path.join(root, 'api', 'bin', 'Debug', 'net10.0', 'data', 'files');
const pdf = Buffer.from('%PDF-1.4\n%test\n').toString('base64');
const png = Buffer.concat([Buffer.from('89504e47', 'hex'), Buffer.from('0d0a1a0a', 'hex')]).toString('base64');
const F = (name = 'lab.pdf', mime = 'application/pdf', data = pdf, extra = {}) => ({ name, mime, dataBase64: data, ...extra });
const prc = () => String(Math.floor(10000000 + Math.random() * 89999999)).slice(0, 8);
const mob = () => '09' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const audits = (action, id) => Number(sql(`SELECT COUNT(*) FROM sec.AuditLog WHERE Action = '${action}'${id !== undefined ? ` AND EntityId = '${id}'` : ''}`));

/** A signed-up patient (OTP flow), optionally with the proof needed for automatic linking. */
async function signup(mobile = mob(), extra = {}) {
  const r = ok(await post('/api/auth/otp/request', { mobile }));
  const v = ok(await post('/api/auth/otp/verify', { mobile, code: r.devCode, name: 'Pat ' + mobile.slice(-4), ...extra }));
  return { mobile, token: v.token, user: v.user, linked: v.linked };
}
async function newDoctor(token, name = 'Dr ' + uniq()) {
  const du = await makeUser('DOCTOR', name);
  const d = ok(await post('/api/providers', { name, prcNo: prc(), userId: du.id }, token || await admin()), 201);
  return { du, d };
}
/** Two doctors, a secretary who may upload only for the first, an admin token. */
async function world() {
  const a = await admin(); const r1 = await newDoctor(a), r2 = await newDoctor(a);
  const sec = await makeUser('SECRETARY'); ok(await post('/api/assignments', { secretaryUserId: sec.id, providerId: r1.d.id, permissions: { uploads: true } }, a), 201);
  return { a, du: r1.du, d: r1.d, du2: r2.du, d2: r2.d, sec };
}
const ln = () => 'Zq' + uniq();
const newPt = (tk, over = {}) => post('/api/patients', { lastName: 'Cruz', firstName: 'Ana', birthdate: '1990-05-17', mobile: '0917 123 4567', ...over }, tk);
/** A fresh person nobody else can collide with. */
const uniquePt = (tk, over = {}) => newPt(tk, { lastName: ln(), mobile: mob(), ...over });

test('walk-in record, duplicate guard, validation, search, audit', async () => {
  const { sec } = await world(); const last = ln(), m = mob();
  const p = await newPt(sec.token, { lastName: last, mobile: m }); assert.equal(p.status, 201); assert.equal(p.body.mobile, m); assert.equal(p.body.source, 'WALKIN'); assert.equal(p.body.accountUserId, null);
  assert.equal((await newPt(sec.token, { lastName: last, mobile: m.replace(/^09/, '+639') })).body.existingId, p.body.id, 'a different spelling of the same mobile is still a duplicate');
  const dup = await newPt(sec.token, { lastName: ' ' + last.toUpperCase() + ' ', mobile: m }); assert.equal(dup.status, 409); assert.equal(dup.body.existingId, p.body.id); assert.match(dup.body.error, /may already exist/);
  assert.equal((await newPt(sec.token, { lastName: last, mobile: m, force: true })).status, 201);
  const bad = async (over, msg) => { const r = await newPt(sec.token, { lastName: ln(), mobile: mob(), ...over }); assert.equal(r.status, 400, JSON.stringify(over)); if (msg) assert.match(r.body.error, msg); };
  await bad({ birthdate: '2999-01-01' }, /future/); await bad({ birthdate: '1990-5-1' }, /YYYY-MM-DD/); await bad({ birthdate: '1990-02-31' }, /YYYY-MM-DD/); await bad({ mobile: '123' }, /valid Philippine/);
  await bad({ lastName: '' }, /lastName is required/); await bad({ firstName: undefined }, /firstName is required/); await bad({ lastName: 'x'.repeat(81) }); await bad({ address: 'x'.repeat(201) });
  assert.equal((await get(`/api/patients?q=${encodeURIComponent(last.toLowerCase())}`, sec.token)).body.patients.length, 2);
  const hit = ok(await get(`/api/patients?q=${m.slice(3)}`, sec.token)).patients; assert.ok(hit.length >= 1 && hit.every(x => x.mobile.includes(m.slice(3))));
  assert.deepEqual(Object.keys(hit[0]).sort(), ['accountUserId', 'birthdate', 'firstName', 'id', 'lastName', 'mobile', 'source']);
  assert.equal((await get('/api/patients?q=c', sec.token)).status, 400); assert.equal((await get('/api/patients?q=%25%25', sec.token)).body.patients.length, 0, 'wildcards are not wildcards');
  // audit: create + record view + search (search keeps only the first 3 characters)
  assert.ok(audits('patient.create', p.body.id) === 1);
  await get(`/api/patients/${p.body.id}`, sec.token); assert.equal(audits('record.view', p.body.id), 1);
  const det = sql("SELECT TOP 1 Detail FROM sec.AuditLog WHERE Action = 'patient.search' AND Detail LIKE '%" + last.slice(0, 3).toLowerCase() + "%' ORDER BY AuditId DESC");
  assert.ok(det.includes(last.slice(0, 3).toLowerCase()) && !det.includes(last.slice(0, 6).toLowerCase()), det);
  const rec = ok(await get(`/api/patients/${p.body.id}`, sec.token)); assert.deepEqual(rec.documents, []); assert.equal(rec.lastName, last); assert.equal(rec.address, '');
  assert.equal((await get('/api/patients/abc', sec.token)).status, 404); assert.equal((await get('/api/patients/999999999', sec.token)).status, 404);
});

test('duplicate guard holds under parallel requests', async () => {
  const { sec } = await world(); const body = { lastName: ln(), mobile: mob() };
  const rs = await Promise.all(Array.from({ length: 8 }, () => newPt(sec.token, body)));
  assert.equal(rs.filter(r => r.status === 201).length, 1); assert.equal(rs.filter(r => r.status === 409).length, 7);
});

test('every route is gated: 401 anonymous, 403 wrong role', async () => {
  const { a, sec, d } = await world(); const pat = await signup(); const cashier = await makeUser('CASHIER'); const nurse = await makeUser('NURSE');
  const p = ok(await uniquePt(sec.token), 201); const doc = ok(await post(`/api/patients/${p.id}/documents`, { title: 'x', file: F() }, a), 201);
  const staffRoutes = [['POST', '/api/patients', { lastName: 'A', firstName: 'B', birthdate: '1990-01-01', mobile: mob() }], ['GET', '/api/patients?q=abc'], ['GET', `/api/patients/${p.id}`], ['POST', `/api/patients/${p.id}/documents`, { title: 'x', file: F() }],
    ['GET', `/api/documents/${doc.id}/file`], ['POST', `/api/patients/${p.id}/claim-code`, {}], ['POST', '/api/upload-links', { providerId: d.id }], ['POST', `/api/documents/${doc.id}/share`, {}]];
  for (const [m, url, body] of staffRoutes) {
    assert.equal((await (m === 'GET' ? get(url) : post(url, body))).status, 401, `${m} ${url} anonymous`);
    assert.equal((await (m === 'GET' ? get(url, pat.token) : post(url, body, pat.token))).status, 403, `${m} ${url} patient`);
    assert.equal((await (m === 'GET' ? get(url, cashier.token) : post(url, body, cashier.token))).status, 403, `${m} ${url} cashier`);
  }
  for (const [m, url, body] of [['POST', `/api/documents/${doc.id}/release`, {}], ['POST', `/api/uploads/${doc.id}/review`, { accept: false }]]) {
    assert.equal((await post(url, body)).status, 401, url); assert.equal((await post(url, body, pat.token)).status, 403, url); assert.equal((await post(url, body, nurse.token)).status, 403, url + ' nurse'); assert.equal((await post(url, body, sec.token)).status, 403, url + ' secretary');
  }
  assert.equal((await get('/api/uploads/pending')).status, 401); assert.equal((await get('/api/uploads/pending', pat.token)).status, 403); assert.equal((await get('/api/uploads/pending', nurse.token)).status, 403);
  const staffTok = [cashier.token, nurse.token, sec.token];
  for (const [m, url, body] of [['POST', '/api/auth/link', {}], ['POST', '/api/me/claim', { code: 'X' }], ['GET', '/api/me/records'], ['GET', `/api/me/documents/${doc.id}/file`], ['POST', '/api/me/uploads', { providerId: d.id, files: [F()] }]]) {
    assert.equal((await (m === 'GET' ? get(url) : post(url, body))).status, 401, `${url} anonymous`);
    for (const t of staffTok) assert.equal((await (m === 'GET' ? get(url, t) : post(url, body, t))).status, 403, `${url} staff`);
  }
  // nurse and doctor are clinical staff
  assert.equal((await get(`/api/patients/${p.id}`, nurse.token)).status, 200);
});

test('documents: release rules, file validation, secretary permission, doctor ownership', async () => {
  const { a, du, du2, d, d2, sec } = await world(); const p = ok(await uniquePt(sec.token), 201);
  const ok1 = await post(`/api/patients/${p.id}/documents`, { title: 'CBC', kind: 'LAB', providerId: d.id, file: F() }, sec.token); assert.equal(ok1.status, 201);
  assert.equal(ok1.body.status, 'RELEASED'); assert.equal(ok1.body.release, 'NORMAL'); assert.equal(ok1.body.kind, 'LAB'); assert.equal(ok1.body.providerId, d.id); assert.equal(ok1.body.source, 'CLINIC'); assert.deepEqual(ok1.body.file, { name: 'lab.pdf', mime: 'application/pdf', size: 15 });
  const held = ok(await post(`/api/patients/${p.id}/documents`, { title: 'Biopsy', release: 'DOCTOR_REVIEW', providerId: d.id, file: F() }, sec.token), 201); assert.equal(held.status, 'HELD');
  const sens = ok(await post(`/api/patients/${p.id}/documents`, { title: 'HIV', release: 'SENSITIVE', providerId: d.id, file: F() }, sec.token), 201); assert.equal(sens.status, 'HELD');
  assert.equal(ok(await post(`/api/patients/${p.id}/documents`, { title: 'Other', file: F() }, a), 201).kind, 'OTHER');
  const add = (b, t = sec.token) => post(`/api/patients/${p.id}/documents`, b, t);
  assert.equal((await add({ title: 'x', providerId: d2.id, file: F() })).status, 403, 'secretary is not assigned to the second doctor');
  assert.equal((await add({ title: 'x', providerId: d2.id, file: F() }, a)).status, 201, 'an admin is not restricted');
  assert.equal((await add({ title: 'x', providerId: 999999, file: F() }, a)).status, 404);
  assert.equal((await add({ title: 'x', file: F('a.exe', 'application/x-msdownload') })).status, 400);
  assert.equal((await add({ title: 'x', file: F('fake.pdf', 'application/pdf', Buffer.from('hello').toString('base64')) })).status, 400, 'not really a PDF');
  assert.match((await add({ title: 'x', file: F('fake.png', 'image/png', pdf) })).body.error, /does not match its type/);
  assert.equal((await add({ file: F() })).body.error, 'title is required'); assert.equal((await add({ title: 'x' })).body.error, 'Attach a file');
  assert.equal((await add({ title: 'x', release: 'SECRET', file: F() })).status, 400); assert.equal((await add({ title: 'x'.repeat(201), file: F() })).status, 400); assert.equal((await add({ title: 'x', file: F('a.pdf', 'application/pdf', '!!!not base64!!!') })).status, 400);
  assert.equal((await post('/api/patients/999999/documents', { title: 'x', file: F() }, sec.token)).status, 404);
  // a secretary with no upload permission anywhere cannot add documents at all
  const bare = await makeUser('SECRETARY'); assert.equal((await add({ title: 'x', file: F() }, bare.token)).status, 403); assert.equal((await add({ title: 'x', providerId: d.id, file: F() }, bare.token)).status, 403);
  // release: only the owning doctor or an admin; only once; held documents only
  assert.equal((await post(`/api/documents/${held.id}/release`, {}, du2.token)).status, 403, 'wrong doctor');
  assert.equal(ok(await post(`/api/documents/${held.id}/release`, {}, du.token)).status, 'RELEASED');
  assert.equal((await post(`/api/documents/${held.id}/release`, {}, du.token)).status, 409);
  assert.equal(ok(await post(`/api/documents/${sens.id}/release`, {}, a)).status, 'RELEASED');
  assert.equal((await post('/api/documents/999999/release', {}, a)).status, 404);
  const f = ok(await get(`/api/documents/${ok1.body.id}/file`, du.token)); assert.equal(f.mime, 'application/pdf'); assert.ok(Buffer.from(f.dataBase64, 'base64').toString().startsWith('%PDF')); assert.equal(f.name, 'lab.pdf');
  assert.equal(audits('document.open', ok1.body.id), 1); assert.equal(audits('document.add', ok1.body.id), 1); assert.equal(audits('document.release', held.id), 1);
  assert.equal(ok(await get(`/api/patients/${p.id}`, sec.token)).documents.length, 5);
  assert.equal((await get('/api/documents/abc/file', a)).status, 404);
  // parallel release: exactly one wins
  const h2 = ok(await post(`/api/patients/${p.id}/documents`, { title: 'H2', release: 'DOCTOR_REVIEW', providerId: d.id, file: F() }, a), 201);
  const rs = await Promise.all(Array.from({ length: 8 }, () => post(`/api/documents/${h2.id}/release`, {}, du.token)));
  assert.equal(rs.filter(r => r.status === 200).length, 1); assert.equal(rs.filter(r => r.status === 409).length, 7); assert.equal(audits('document.release', h2.id), 1);
});

test('files: stored on disk under a random GUID, hashed, limits, path traversal is harmless', async () => {
  const { a, sec } = await world(); const p = ok(await uniquePt(sec.token), 201);
  const evil = '../../../../windows/evil\\..\\x.pdf'; const body = Buffer.concat([Buffer.from('%PDF-1.4\n'), crypto.randomBytes(200)]);
  const d = ok(await post(`/api/patients/${p.id}/documents`, { title: 'T', file: F(evil, 'application/pdf', body.toString('base64')) }, sec.token), 201);
  assert.ok(!/[\\/]/.test(d.file.name), d.file.name); assert.ok(d.file.name.length <= 80);
  const row = sql(`SELECT StoragePath + '|' + CONVERT(VARCHAR(64), Sha256, 2) + '|' + FileName FROM pat.Document WHERE DocumentId = ${d.id}`).split('|');
  assert.match(row[0], /^[0-9a-f]{32}$/, 'the stored name is a random GUID, nothing the user typed'); assert.equal(row[1].toLowerCase(), crypto.createHash('sha256').update(body).digest('hex')); assert.ok(!row[2].includes('/') && !row[2].includes('\\'));
  assert.ok(fs.existsSync(path.join(filesDir, row[0])), 'file is on disk'); assert.deepEqual(fs.readFileSync(path.join(filesDir, row[0])), body);
  assert.ok(fs.readdirSync(filesDir).every(n => /^[0-9a-f]{32}$/.test(n)), 'nothing but GUID names in the storage folder');
  assert.ok(!fs.existsSync(path.join(root, 'api', 'bin', 'Debug', 'windows')) && !fs.existsSync(path.join(filesDir, '..', 'evil')));
  const back = ok(await get(`/api/documents/${d.id}/file`, a)); assert.deepEqual(Buffer.from(back.dataBase64, 'base64'), body); assert.equal(back.name, d.file.name);
  // the database holds no file content
  assert.ok(Number(sql(`SELECT DATALENGTH(StoragePath) FROM pat.Document WHERE DocumentId = ${d.id}`)) < 100);
  // limits
  const big = Buffer.alloc(10 * 1024 * 1024 + 1); Buffer.from('%PDF').copy(big);
  const r = await post(`/api/patients/${p.id}/documents`, { title: 'big', file: F('b.pdf', 'application/pdf', big.toString('base64')) }, sec.token); assert.equal(r.status, 400); assert.equal(r.body.error, 'File is larger than 10 MB');
  const edge = Buffer.alloc(10 * 1024 * 1024); Buffer.from('%PDF').copy(edge); assert.equal((await post(`/api/patients/${p.id}/documents`, { title: 'edge', file: F('e.pdf', 'application/pdf', edge.toString('base64')) }, sec.token)).status, 201, 'exactly 10 MB is accepted');
  const jpg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(20)]).toString('base64'); assert.equal((await post(`/api/patients/${p.id}/documents`, { title: 'j', file: F('p.jpg', 'image/jpeg', jpg) }, sec.token)).status, 201);
  assert.equal((await post(`/api/patients/${p.id}/documents`, { title: 'j', file: F('p.jpg', 'image/jpeg', png) }, sec.token)).status, 400);
  assert.equal((await post(`/api/patients/${p.id}/documents`, { title: 'j', file: F('p.pdf', 'application/pdf', '') }, sec.token)).status, 400);
  assert.equal((await post(`/api/patients/${p.id}/documents`, { title: 'j', file: { name: 'x.pdf', mime: 'text/html', dataBase64: pdf } }, sec.token)).status, 400);
  // a rejected upload leaves no file behind
  const before = fs.readdirSync(filesDir).length;
  assert.equal((await post(`/api/patients/${p.id}/documents`, { title: 'x'.repeat(300), file: F() }, sec.token)).status, 400); assert.equal(fs.readdirSync(filesDir).length, before);
});

test('automatic linking on sign-up: needs mobile + birthdate + last name; records appear in the app', async () => {
  const { sec, d } = await world(); const last = ln(), m = mob(); const p = ok(await newPt(sec.token, { lastName: last, mobile: m }), 201);
  const cbc = ok(await post(`/api/patients/${p.id}/documents`, { title: 'CBC', providerId: d.id, file: F() }, sec.token), 201);
  ok(await post(`/api/patients/${p.id}/documents`, { title: 'Sensitive', release: 'SENSITIVE', providerId: d.id, file: F() }, sec.token), 201);
  // wrong proof: nothing is revealed
  const wrong = await signup(m, { birthdate: '1990-05-17', lastName: 'Santos' }); assert.deepEqual(wrong.linked, { linked: 0, pending: 1 });
  assert.equal(ok(await get('/api/me/records', wrong.token)).documents.length, 0); assert.deepEqual(ok(await get('/api/me/records', wrong.token)).patients, []);
  assert.equal((await get(`/api/me/documents/${cbc.id}/file`, wrong.token)).status, 404);
  assert.equal(ok(await post('/api/auth/link', { birthdate: '1999-01-01', lastName: last }, wrong.token)).linked, 0);
  assert.deepEqual(ok(await post('/api/auth/link', {}, wrong.token)), { linked: 0, pending: 1 }, 'no proof: only a count');
  const right = ok(await post('/api/auth/link', { birthdate: '1990-05-17', lastName: last.toUpperCase() }, wrong.token)); assert.deepEqual(right, { linked: 1, pending: 0 });
  const rec = ok(await get('/api/me/records', wrong.token)); assert.equal(rec.documents.length, 1); assert.equal(rec.awaitingDoctor, 1); assert.equal(rec.patients.length, 1); assert.deepEqual(Object.keys(rec.patients[0]).sort(), ['birthdate', 'firstName', 'id', 'lastName']);
  assert.equal(ok(await get(`/api/me/documents/${rec.documents[0].id}/file`, wrong.token)).mime, 'application/pdf');
  assert.equal(audits('patient.link', p.id), 1); assert.equal(audits('document.open', rec.documents[0].id), 1);
  assert.equal(ok(await get(`/api/patients/${p.id}`, sec.token)).accountUserId, wrong.user.id);
  assert.deepEqual(ok(await post('/api/auth/link', { birthdate: '1990-05-17', lastName: last }, wrong.token)), { linked: 0, pending: 0 }, 'already linked: nothing left');
  // the sign-up itself can carry the proof
  const last2 = ln(), m2 = mob(); const p2 = ok(await newPt(sec.token, { lastName: last2, mobile: m2, birthdate: '1985-03-02' }), 201);
  const auto = await signup(m2, { birthdate: '1985-03-02', lastName: last2 }); assert.deepEqual(auto.linked, { linked: 1, pending: 0 });
  assert.equal(ok(await get('/api/me/records', auto.token)).patients[0].id, p2.id);
  // nobody to link: zero and zero
  assert.deepEqual((await signup(mob(), { birthdate: '1990-05-17', lastName: 'Nobody' })).linked, { linked: 0, pending: 0 });
});

test('automatic linking is atomic: a record is taken by one account only', async () => {
  const { sec } = await world(); const last = ln(), m = mob(); ok(await newPt(sec.token, { lastName: last, mobile: m }), 201);
  const u = await signup(m);
  const rs = await Promise.all(Array.from({ length: 6 }, () => post('/api/auth/link', { birthdate: '1990-05-17', lastName: last }, u.token)));
  assert.equal(rs.reduce((n, r) => n + r.body.linked, 0), 1); assert.equal(Number(sql(`SELECT COUNT(*) FROM pat.Patient WHERE Mobile = '${m}' AND UserId IS NOT NULL`)), 1);
});

test('claim code links a record; single use; expires; stored hashed', async () => {
  const { sec } = await world(); const p = ok(await uniquePt(sec.token), 201);
  const c1 = ok(await post(`/api/patients/${p.id}/claim-code`, {}, sec.token)); assert.match(c1.code, /^[0-9A-F]{10}$/); assert.equal(c1.expiresInDays, 14);
  assert.equal(Number(sql(`SELECT COUNT(*) FROM pat.ClaimCode WHERE Code LIKE '%${c1.code.slice(0, 6)}%'`)), 0, 'the code itself is not in the database');
  const me = await signup(); assert.equal((await post('/api/me/claim', { code: 'NOPE' }, me.token)).status, 400); assert.equal((await post('/api/me/claim', {}, me.token)).status, 400);
  assert.equal(ok(await post('/api/me/claim', { code: c1.code.toLowerCase() }, me.token)).linked, 1);
  assert.equal(audits('patient.link', p.id), 1);
  assert.equal(ok(await get('/api/me/records', me.token)).patients[0].id, p.id);
  const other = await signup(); assert.equal((await post('/api/me/claim', { code: c1.code }, other.token)).status, 400, 'single use');
  assert.equal((await post(`/api/patients/${p.id}/claim-code`, {}, sec.token)).status, 409, 'already has an app account');
  const p2 = ok(await uniquePt(sec.token), 201); const c2 = ok(await post(`/api/patients/${p2.id}/claim-code`, {}, sec.token)).code;
  sql(`UPDATE pat.ClaimCode SET ExpiresAt = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE PatientId = ${p2.id}`);
  assert.equal((await post('/api/me/claim', { code: c2 }, (await signup()).token)).status, 400, 'expired');
  assert.equal((await post('/api/patients/999999/claim-code', {}, sec.token)).status, 404);
  // parallel: one code, 8 patients, exactly one wins
  const p3 = ok(await uniquePt(sec.token), 201); const c3 = ok(await post(`/api/patients/${p3.id}/claim-code`, {}, sec.token)).code; const pts = await Promise.all(Array.from({ length: 8 }, () => signup()));
  const rs = await Promise.all(pts.map(x => post('/api/me/claim', { code: c3 }, x.token))); assert.equal(rs.filter(r => r.status === 200).length, 1); assert.equal(rs.filter(r => r.status === 400).length, 7);
  assert.equal(Number(sql(`SELECT COUNT(*) FROM pat.Patient WHERE PatientId = ${p3.id} AND UserId IS NOT NULL`)), 1);
});

test('patient uploads to a chosen doctor, with and without the app', async () => {
  const { a, du, du2, d, d2, sec } = await world(); const me = await signup(mob(), { name: 'Ben' });
  const up = await post('/api/me/uploads', { providerId: d.id, note: 'Old x-ray', files: [F('xray.png', 'image/png', png, { title: 'Chest X-ray' })] }, me.token); assert.equal(up.status, 201); assert.equal(up.body.received, 1);
  assert.equal((await post('/api/me/uploads', { providerId: d.id, files: Array.from({ length: 11 }, () => F()) }, me.token)).status, 400);
  assert.equal(ok(await post('/api/me/uploads', { providerId: d.id, files: Array.from({ length: 10 }, () => F()) }, me.token), 201).received, 10);
  assert.equal((await post('/api/me/uploads', { providerId: d.id, files: [] }, me.token)).status, 400); assert.equal((await post('/api/me/uploads', { files: [F()] }, me.token)).status, 400); assert.equal((await post('/api/me/uploads', { providerId: 999999, files: [F()] }, me.token)).status, 404);
  assert.equal((await post('/api/me/uploads', { providerId: d.id, files: [F('x.pdf', 'application/pdf', Buffer.from('nope').toString('base64'))] }, me.token)).status, 400);
  const link = ok(await post('/api/upload-links', { providerId: d2.id }, a), 201); assert.match(link.url, /^\/upload\.html\?t=/);
  assert.equal(Number(sql(`SELECT COUNT(*) FROM pat.UploadLink WHERE Token = '${link.token}'`)), 0, 'the token itself is not stored'); assert.equal(Number(sql(`SELECT COUNT(*) FROM pat.UploadLink WHERE Token = '${sha(link.token)}'`)), 1);
  const pubMobile = mob(); const pub = await post(`/api/public/upload/${link.token}`, { name: 'Walk In', mobile: pubMobile, files: [F()] }); assert.equal(pub.status, 201);
  assert.equal((await post(`/api/public/upload/${link.token}`, { mobile: pubMobile, files: [F()] })).status, 400, 'name required'); assert.equal((await post(`/api/public/upload/${link.token}`, { name: 'x', files: [F()] })).status, 400, 'mobile required');
  assert.equal((await post(`/api/public/upload/${link.token}`, { name: 'x', mobile: '12', files: [F()] })).status, 400); assert.equal((await post(`/api/public/upload/${link.token}`, { name: 'x', mobile: pubMobile })).status, 400);
  assert.equal((await post('/api/public/upload/bogus', { name: 'x', mobile: '0917', files: [F()] })).status, 410);
  // each doctor sees only their own; the patient-less upload shows who sent it
  const mine = ok(await get('/api/uploads/pending', du.token)).uploads; assert.equal(mine.length, 11); const theirs = ok(await get('/api/uploads/pending', du2.token)).uploads; assert.equal(theirs.length, 1);
  assert.equal(theirs[0].uploader.name, 'Walk In'); assert.equal(theirs[0].uploader.mobile, pubMobile); assert.equal(theirs[0].status, 'PENDING_REVIEW'); assert.equal(theirs[0].source, 'PATIENT_UPLOAD'); assert.equal(theirs[0].release, 'DOCTOR_REVIEW'); assert.equal(theirs[0].patientId, null);
  const xr = mine.find(u => u.title === 'Chest X-ray'); assert.equal(xr.note, 'Old x-ray'); assert.equal(xr.uploader.name, me.user.name); assert.equal(xr.uploader.userId, me.user.id);
  assert.ok(ok(await get('/api/uploads/pending', sec.token)).uploads.length >= 11, 'the secretary assigned to d with uploads sees d\'s'); assert.ok(ok(await get('/api/uploads/pending', sec.token)).uploads.every(u => u.providerId === d.id));
  const other = await makeUser('SECRETARY'); assert.equal(ok(await get('/api/uploads/pending', other.token)).uploads.length, 0, 'a secretary without the permission sees nothing');
  assert.ok(ok(await get('/api/uploads/pending', a)).uploads.length >= 12);
  // review
  const one = theirs[0];
  assert.equal((await post(`/api/uploads/${one.id}/review`, { accept: true }, du.token)).status, 403, 'sent to another doctor');
  assert.equal((await post(`/api/uploads/${one.id}/review`, { accept: true }, du2.token)).status, 400, 'must choose a patient record');
  assert.equal((await post(`/api/uploads/${one.id}/review`, { accept: true, patientId: 999999 }, du2.token)).status, 404);
  assert.equal((await post(`/api/documents/${one.id}/release`, {}, du2.token)).status, 409, 'release would skip choosing a record');
  const pt = ok(await post('/api/patients', { lastName: ln(), firstName: 'Ben', birthdate: '1980-01-01', mobile: mob() }, du2.token), 201);
  const acc = ok(await post(`/api/uploads/${one.id}/review`, { accept: true, patientId: pt.id, note: 'ok' }, du2.token)); assert.equal(acc.status, 'RELEASED'); assert.equal(acc.patientId, pt.id);
  assert.equal(ok(await get(`/api/patients/${pt.id}`, du2.token)).documents.length, 1); assert.equal((await post(`/api/uploads/${one.id}/review`, { accept: false }, du2.token)).status, 409);
  const rej = mine[0]; assert.equal(ok(await post(`/api/uploads/${rej.id}/review`, { accept: false }, du.token)).status, 'REJECTED');
  assert.equal(ok(await get('/api/uploads/pending', du2.token)).uploads.length, 0); assert.equal(audits('upload.accept', one.id), 1); assert.equal(audits('upload.reject', rej.id), 1); assert.equal(audits('upload.receive', one.id), 1);
  assert.equal(Number(sql("SELECT COUNT(*) FROM sys2.Notification WHERE Template = 'upload.received'")) >= 3, true);
  assert.equal((await post('/api/uploads/999999/review', { accept: true }, a)).status, 404);
  // a document that is not an upload cannot be "reviewed"
  const p = ok(await uniquePt(sec.token), 201); const cd = ok(await post(`/api/patients/${p.id}/documents`, { title: 'c', file: F() }, a), 201); assert.equal((await post(`/api/uploads/${cd.id}/review`, { accept: false }, a)).status, 409);
});

test('upload by link: 5 uses at most (parallel), expiry, upload link rules', async () => {
  const { a, d, sec } = await world(); const link = ok(await post('/api/upload-links', { providerId: d.id }, a), 201);
  const go = i => post(`/api/public/upload/${link.token}`, { name: 'P' + i, mobile: mob(), files: [F('f' + i + '.pdf')] });
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => go(i)));
  assert.equal(rs.filter(r => r.status === 201).length, 5); assert.equal(rs.filter(r => r.status === 429).length, 5);
  assert.equal(Number(sql(`SELECT Uses FROM pat.UploadLink WHERE Token = '${sha(link.token)}'`)), 5);
  assert.equal(Number(sql(`SELECT COUNT(*) FROM pat.Document WHERE DoctorId = ${d.id} AND UploaderName LIKE 'P%' AND Source = 'PATIENT_UPLOAD'`)), 5, 'only the five that got through are stored');
  assert.equal((await go(99)).status, 429);
  const l2 = ok(await post('/api/upload-links', { providerId: d.id }, a), 201); sql(`UPDATE pat.UploadLink SET ExpiresAt = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE Token = '${sha(l2.token)}'`);
  assert.equal((await post(`/api/public/upload/${l2.token}`, { name: 'x', mobile: mob(), files: [F()] })).status, 410);
  // a rejected body does not burn a use
  const l3 = ok(await post('/api/upload-links', { providerId: d.id }, a), 201); for (let i = 0; i < 6; i++) await post(`/api/public/upload/${l3.token}`, { name: 'x', mobile: mob(), files: [F('a.exe', 'application/x-msdownload')] });
  assert.equal(Number(sql(`SELECT Uses FROM pat.UploadLink WHERE Token = '${sha(l3.token)}'`)), 0); assert.equal((await post(`/api/public/upload/${l3.token}`, { name: 'x', mobile: mob(), files: [F()] })).status, 201);
  // creation rules
  assert.equal((await post('/api/upload-links', {}, sec.token)).status, 400); assert.equal((await post('/api/upload-links', { providerId: 999999 }, a)).status, 404);
  const d2 = (await newDoctor(a)).d; assert.equal((await post('/api/upload-links', { providerId: d2.id }, sec.token)).status, 403, 'secretary needs the uploads permission for that doctor'); assert.equal((await post('/api/upload-links', { providerId: d.id }, sec.token)).status, 201);
  assert.equal((await post('/api/upload-links', { providerId: d.id, patientId: 999999 }, a)).status, 404);
  // a link tied to a patient files the upload under that patient (still pending review)
  const p = ok(await uniquePt(sec.token), 201); const l4 = ok(await post('/api/upload-links', { providerId: d.id, patientId: p.id }, a), 201);
  ok(await post(`/api/public/upload/${l4.token}`, { name: 'Rel', mobile: mob(), files: [F()] }), 201); assert.equal(ok(await get('/api/uploads/pending', a)).uploads.find(u => u.patientId === p.id).status, 'PENDING_REVIEW');
  assert.equal(audits('uploadlink.create', d.id) >= 4, true);
});

test('secure share link: OTP + birthdate, single-use code, lockout, sensitive blocked, expiry', async () => {
  const { a, d, sec } = await world(); const m = mob(); const p = ok(await newPt(sec.token, { lastName: ln(), mobile: m }), 201);
  const doc = ok(await post(`/api/patients/${p.id}/documents`, { title: 'CBC', providerId: d.id, file: F() }, sec.token), 201);
  const sens = ok(await post(`/api/patients/${p.id}/documents`, { title: 'HIV', release: 'SENSITIVE', providerId: d.id, file: F() }, a), 201); const held = ok(await post(`/api/patients/${p.id}/documents`, { title: 'H', release: 'DOCTOR_REVIEW', file: F() }, a), 201);
  assert.equal((await post(`/api/documents/${sens.id}/share`, {}, sec.token)).status, 409, 'held first'); ok(await post(`/api/documents/${sens.id}/release`, {}, a));
  assert.equal((await post(`/api/documents/${sens.id}/share`, {}, sec.token)).status, 403, 'sensitive can never be shared'); assert.equal((await post(`/api/documents/${held.id}/share`, {}, sec.token)).status, 409);
  assert.equal((await post('/api/documents/999999/share', {}, sec.token)).status, 404);
  const l = ok(await post(`/api/documents/${doc.id}/share`, {}, sec.token), 201); assert.equal(l.sentTo, m.slice(0, 4) + '****' + m.slice(-2));
  assert.equal(Number(sql(`SELECT COUNT(*) FROM pat.ShareLink WHERE Token = '${l.token}'`)), 0, 'token not stored'); assert.equal(audits('document.share', doc.id), 1);
  assert.ok(Number(sql(`SELECT COUNT(*) FROM sys2.Notification WHERE Template = 'document.link' AND ToAddress = '${m}' AND TextEn LIKE '%${l.token}%'`)) === 1, 'the SMS carries the link');
  const otp = ok(await post(`/api/public/doc/${l.token}/otp`)).devCode; assert.match(otp, /^\d{6}$/);
  assert.equal(Number(sql(`SELECT COUNT(*) FROM pat.ShareLink WHERE Token = '${sha(l.token)}' AND OtpHash IS NOT NULL`)), 1, 'only a hash of the code is stored');
  assert.equal((await post(`/api/public/doc/${l.token}/otp`)).status, 429, 'cooldown between codes');
  assert.equal((await post(`/api/public/doc/${l.token}`, { otp, birthdate: '1999-01-01' })).status, 403);
  assert.equal((await post(`/api/public/doc/${l.token}`, { otp: '000000', birthdate: '1990-05-17' })).status, 403); assert.equal((await post(`/api/public/doc/${l.token}`, {})).status, 403);
  const good = await post(`/api/public/doc/${l.token}`, { otp, birthdate: '1990-05-17' }); assert.equal(good.status, 200); assert.equal(good.body.mime, 'application/pdf'); assert.ok(Buffer.from(good.body.dataBase64, 'base64').toString().startsWith('%PDF')); assert.equal(good.body.name, 'lab.pdf');
  assert.equal(audits('document.open.link', doc.id), 1); assert.equal(sql(`SELECT TOP 1 CAST(UserId AS VARCHAR(10)) FROM sec.AuditLog WHERE Action = 'document.open.link' AND EntityId = '${doc.id}'`), 'NULL');
  assert.equal(sql(`SELECT TOP 1 CAST(TenantId AS VARCHAR(10)) FROM sec.AuditLog WHERE Action = 'document.open.link' AND EntityId = '${doc.id}'`), sql(`SELECT CAST(TenantId AS VARCHAR(10)) FROM pat.Document WHERE DocumentId = ${doc.id}`));
  assert.equal((await post(`/api/public/doc/${l.token}`, { otp, birthdate: '1990-05-17' })).status, 403, 'the code is single-use');
  // the 403 above counted as a wrong try; the page reload after a good open does not lock anyone out
  sql(`UPDATE pat.ShareLink SET OtpSentAt = NULL, Tries = 0 WHERE Token = '${sha(l.token)}'`); const otp2 = ok(await post(`/api/public/doc/${l.token}/otp`)).devCode;
  assert.equal(ok(await post(`/api/public/doc/${l.token}`, { otp: otp2, birthdate: '1990-05-17' })).mime, 'application/pdf');
  for (let i = 0; i < 5; i++) assert.equal((await post(`/api/public/doc/${l.token}`, { otp: '000000', birthdate: '1990-05-17' })).status, 403);
  assert.equal((await post(`/api/public/doc/${l.token}`, { otp: otp2, birthdate: '1990-05-17' })).status, 423, 'locked'); sql(`UPDATE pat.ShareLink SET OtpSentAt = NULL WHERE Token = '${sha(l.token)}'`); assert.equal((await post(`/api/public/doc/${l.token}/otp`)).status, 423, 'no more codes sent to a locked link');
  const l2 = ok(await post(`/api/documents/${doc.id}/share`, {}, sec.token), 201); sql(`UPDATE pat.ShareLink SET ExpiresAt = DATEADD(DAY, -1, SYSUTCDATETIME()) WHERE Token = '${sha(l2.token)}'`);
  assert.equal((await post(`/api/public/doc/${l2.token}/otp`)).status, 410); assert.equal((await post(`/api/public/doc/${l2.token}`, { otp: '123456', birthdate: '1990-05-17' })).status, 410); assert.equal((await post('/api/public/doc/bogus/otp')).status, 410); assert.equal((await post('/api/public/doc/bogus', { otp: '1' })).status, 410);
  // seven days
  const l3 = ok(await post(`/api/documents/${doc.id}/share`, {}, sec.token), 201); const hrs = Number(sql(`SELECT DATEDIFF(HOUR, CreatedAt, ExpiresAt) FROM pat.ShareLink WHERE Token = '${sha(l3.token)}'`)); assert.equal(hrs, 168);
  // an OTP that has expired does not work
  const otp3 = ok(await post(`/api/public/doc/${l3.token}/otp`)).devCode; sql(`UPDATE pat.ShareLink SET OtpExpiresAt = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE Token = '${sha(l3.token)}'`);
  assert.equal((await post(`/api/public/doc/${l3.token}`, { otp: otp3, birthdate: '1990-05-17' })).status, 403);
});

test('share link: parallel wrong guesses get at most 5 tries; a correct code opens once', async () => {
  const { a, d, sec } = await world(); const p = ok(await uniquePt(sec.token), 201); const doc = ok(await post(`/api/patients/${p.id}/documents`, { title: 'CBC', providerId: d.id, file: F() }, sec.token), 201);
  const l = ok(await post(`/api/documents/${doc.id}/share`, {}, sec.token), 201); const otp = ok(await post(`/api/public/doc/${l.token}/otp`)).devCode;
  const rs = await Promise.all(Array.from({ length: 24 }, (_, i) => post(`/api/public/doc/${l.token}`, { otp: String(100000 + i).replace(otp, '999999'), birthdate: p.birthdate })));
  assert.equal(rs.filter(r => r.status === 403).length, 5, 'exactly five tries'); assert.equal(rs.filter(r => r.status === 423).length, 19);
  assert.equal(sql(`SELECT CAST(Tries AS VARCHAR(3)) + '/' + CAST(IsLocked AS VARCHAR(3)) FROM pat.ShareLink WHERE Token = '${sha(l.token)}'`), '5/1');
  // a fresh link: five parallel requests with the right code, only one opens
  const l2 = ok(await post(`/api/documents/${doc.id}/share`, {}, sec.token), 201); const otp2 = ok(await post(`/api/public/doc/${l2.token}/otp`)).devCode;
  const rs2 = await Promise.all(Array.from({ length: 5 }, () => post(`/api/public/doc/${l2.token}`, { otp: otp2, birthdate: p.birthdate })));
  assert.equal(rs2.filter(r => r.status === 200).length, 1); assert.equal(audits('document.open.link', doc.id), 1);
  // parallel code requests: the cooldown lets one through
  const l3 = ok(await post(`/api/documents/${doc.id}/share`, {}, sec.token), 201); const rs3 = await Promise.all(Array.from({ length: 6 }, () => post(`/api/public/doc/${l3.token}/otp`)));
  assert.equal(rs3.filter(r => r.status === 200).length, 1); assert.equal(rs3.filter(r => r.status === 429).length, 5);
});

test('patients reach only their own records (IDOR)', async () => {
  const { a, d, sec } = await world(); const lastA = ln(), mA = mob(), lastB = ln(), mB = mob();
  const pA = ok(await newPt(sec.token, { lastName: lastA, mobile: mA }), 201), pB = ok(await newPt(sec.token, { lastName: lastB, mobile: mB }), 201);
  const docA = ok(await post(`/api/patients/${pA.id}/documents`, { title: 'A', providerId: d.id, file: F() }, sec.token), 201), docB = ok(await post(`/api/patients/${pB.id}/documents`, { title: 'B', providerId: d.id, file: F() }, sec.token), 201);
  const heldA = ok(await post(`/api/patients/${pA.id}/documents`, { title: 'Held', release: 'DOCTOR_REVIEW', providerId: d.id, file: F() }, sec.token), 201);
  const A = await signup(mA, { birthdate: '1990-05-17', lastName: lastA }), B = await signup(mB, { birthdate: '1990-05-17', lastName: lastB });
  assert.equal(ok(await get(`/api/me/documents/${docA.id}/file`, A.token)).mime, 'application/pdf');
  assert.equal((await get(`/api/me/documents/${docB.id}/file`, A.token)).status, 404, 'patient A cannot open patient B\'s document'); assert.equal((await get(`/api/me/documents/${docA.id}/file`, B.token)).status, 404);
  assert.equal((await get(`/api/me/documents/${heldA.id}/file`, A.token)).status, 404, 'not even their own, until released'); assert.equal((await get('/api/me/documents/abc/file', A.token)).status, 404);
  const recA = ok(await get('/api/me/records', A.token)); assert.deepEqual(recA.documents.map(x => x.id), [docA.id]); assert.deepEqual(recA.patients.map(x => x.id), [pA.id]); assert.equal(recA.awaitingDoctor, 1);
  assert.equal((await get(`/api/patients/${pA.id}`, A.token)).status, 403, 'patients have no staff record view'); assert.equal((await post(`/api/documents/${docA.id}/share`, {}, A.token)).status, 403);
  // one account cannot claim a code made for a record that already belongs to someone else, nor take someone else's record by linking
  assert.deepEqual(ok(await post('/api/auth/link', { birthdate: '1990-05-17', lastName: lastA }, B.token)), { linked: 0, pending: 0 });
  const C = await signup(mob()); assert.deepEqual(ok(await get('/api/me/records', C.token)), { patients: [], documents: [], awaitingDoctor: 0 });
  // an upload by a patient never lands in another patient's record
  ok(await post('/api/me/uploads', { providerId: d.id, files: [F()] }, A.token), 201); ok(await post('/api/me/uploads', { providerId: d.id, files: [F()] }, C.token), 201);
  const pend = ok(await get('/api/uploads/pending', a)).uploads; assert.ok(pend.find(u => u.uploader.userId === A.user.id).patientId === pA.id); assert.equal(pend.find(u => u.uploader.userId === C.user.id).patientId, null);
  assert.deepEqual(ok(await get('/api/me/records', A.token)).documents.map(x => x.id), [docA.id], 'pending uploads are not shown');
});

test('tenant isolation: another organisation\'s staff reach nothing', async () => {
  const { a, d, du, sec } = await world(); const t2 = makeTenant(); const x = await makeUserIn(t2, 'SECRETARY'), xd = await makeUserIn(t2, 'DOCTOR'), xa = await makeUserIn(t2, 'CLINIC_ADMIN');
  const last = ln(), m = mob(); const p = ok(await newPt(sec.token, { lastName: last, mobile: m }), 201);
  const doc = ok(await post(`/api/patients/${p.id}/documents`, { title: 'CBC', providerId: d.id, file: F() }, sec.token), 201); const held = ok(await post(`/api/patients/${p.id}/documents`, { title: 'H', release: 'DOCTOR_REVIEW', providerId: d.id, file: F() }, sec.token), 201);
  assert.equal((await get(`/api/patients/${p.id}`, x.token)).status, 404); assert.equal((await get(`/api/patients?q=${last}`, x.token)).body.patients.length, 0); assert.equal((await get(`/api/patients?q=${m}`, xa.token)).body.patients.length, 0);
  assert.equal((await post(`/api/patients/${p.id}/documents`, { title: 'x', file: F() }, x.token)).status, 404); assert.equal((await post(`/api/patients/${p.id}/claim-code`, {}, x.token)).status, 404);
  assert.equal((await get(`/api/documents/${doc.id}/file`, x.token)).status, 404); assert.equal((await post(`/api/documents/${doc.id}/share`, {}, x.token)).status, 404);
  assert.equal((await post(`/api/documents/${held.id}/release`, {}, xd.token)).status, 404); assert.equal((await post(`/api/documents/${held.id}/release`, {}, xa.token)).status, 404);
  assert.equal((await post('/api/upload-links', { providerId: d.id }, xa.token)).status, 404, 'another organisation\'s doctor'); assert.equal((await post('/api/upload-links', { providerId: d.id, patientId: p.id }, a)).status, 201);
  const mine = ok(await post('/api/patients', { lastName: last, firstName: 'Ana', birthdate: '1990-05-17', mobile: m }, x.token), 201); assert.notEqual(mine.id, p.id, 'the same person can exist in two organisations without a duplicate warning');
  // uploads: a patient in the first organisation cannot send to the second organisation's doctor, and the second organisation never sees the first's queue
  const xdoc = ok(await post('/api/providers', { name: 'Dr X', prcNo: prc(), userId: xd.id }, xa.token), 201); const pt = await signup();
  assert.equal((await post('/api/me/uploads', { providerId: xdoc.id, files: [F()] }, pt.token)).status, 404);
  ok(await post('/api/me/uploads', { providerId: d.id, files: [F()] }, pt.token), 201); assert.equal(ok(await get('/api/uploads/pending', xa.token)).uploads.length, 0); assert.equal(ok(await get('/api/uploads/pending', xd.token)).uploads.length, 0);
  const up = ok(await get('/api/uploads/pending', du.token)).uploads[0]; assert.equal((await post(`/api/uploads/${up.id}/review`, { accept: true, patientId: p.id }, xa.token)).status, 404);
  const mineT2 = ok(await post('/api/patients', { lastName: ln(), firstName: 'Z', birthdate: '1990-05-17', mobile: mob() }, x.token), 201); assert.equal((await post(`/api/uploads/${up.id}/review`, { accept: true, patientId: mineT2.id }, du.token)).status, 404, 'cannot file it under another organisation\'s patient');
  // public links belong to the organisation of the row: the second organisation's admin cannot list or touch them, and uploads land in the right tenant
  const link = ok(await post('/api/upload-links', { providerId: d.id }, a), 201); ok(await post(`/api/public/upload/${link.token}`, { name: 'Pub', mobile: mob(), files: [F()] }), 201);
  assert.equal(sql(`SELECT CAST(TenantId AS VARCHAR(10)) FROM pat.Document WHERE UploaderName = 'Pub'`), sql(`SELECT CAST(TenantId AS VARCHAR(10)) FROM clinic.Doctor WHERE DoctorId = ${d.id}`));
  // linking works across organisations (same person, extra proof) and records stay readable only by that account
  const person = await signup(mob()); const rec2 = ok(await post('/api/patients', { lastName: 'Linkable' + uniq(), firstName: 'L', birthdate: '1970-01-01', mobile: person.mobile }, x.token), 201);
  assert.deepEqual(ok(await post('/api/auth/link', { birthdate: '1970-01-01', lastName: rec2.lastName }, person.token)), { linked: 1, pending: 0 });
  const xdoc2 = ok(await post(`/api/patients/${rec2.id}/documents`, { title: 'Other org doc', file: F() }, xa.token), 201); assert.equal(ok(await get('/api/me/records', person.token)).documents[0].id, xdoc2.id);
  assert.equal(ok(await get(`/api/me/documents/${xdoc2.id}/file`, person.token)).mime, 'application/pdf'); assert.equal((await get(`/api/me/documents/${xdoc2.id}/file`, pt.token)).status, 404);
  assert.equal(sql(`SELECT CAST(TenantId AS VARCHAR(10)) FROM sec.AuditLog WHERE Action = 'document.open' AND EntityId = '${xdoc2.id}'`), String(t2), 'audit row carries the record\'s organisation');
});
