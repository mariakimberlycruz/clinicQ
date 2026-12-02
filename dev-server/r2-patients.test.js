const test = require('node:test'); const assert = require('node:assert'); const { boot } = require('./testkit');
const pdf = Buffer.from('%PDF-1.4\n%test\n').toString('base64'); const png = Buffer.concat([Buffer.from('89504e47', 'hex'), Buffer.from('0d0a1a0a', 'hex')]).toString('base64');
const F = (name = 'lab.pdf', mime = 'application/pdf', data = pdf) => ({ name, mime, dataBase64: data });

async function world() {
  const k = await boot(); const a = k.api;
  const br = (await a.post('/api/org/branches', { name: 'M' }, 'dev')).b; const c = (await a.post('/api/org/clinics', { name: 'C', branchId: br.id }, 'dev')).b;
  const du = await k.mkUser('DOCTOR', 'Dr R', 'r@x.ph'); const du2 = await k.mkUser('DOCTOR', 'Dr S', 's@x.ph');
  const d = (await a.post('/api/providers', { name: 'Dr R', prcNo: '111111', userId: du.id, clinicIds: [c.id] }, 'dev')).b; const d2 = (await a.post('/api/providers', { name: 'Dr S', prcNo: '222222', userId: du2.id, clinicIds: [c.id] }, 'dev')).b;
  const sec = await k.mkUser('SECRETARY', 'Sec', 'sec@x.ph'); await a.post('/api/assignments', { secretaryUserId: sec.id, providerId: d.id, permissions: { uploads: true } }, 'dev');
  return { k, a, du, du2, d, d2, sec };
}
const newPt = (a, tk, over = {}) => a.post('/api/patients', { lastName: 'Cruz', firstName: 'Ana', birthdate: '1990-05-17', mobile: '0917 123 4567', ...over }, tk);

test('walk-in record, duplicate guard, validation, search', async () => {
  const { k, a, sec } = await world();
  const p = await newPt(a, sec.token); assert.equal(p.s, 201); assert.equal(p.b.mobile, '09171234567');
  const dup = await newPt(a, sec.token); assert.equal(dup.s, 409); assert.equal(dup.b.existingId, p.b.id);
  assert.equal((await newPt(a, sec.token, { force: true })).s, 201);
  assert.equal((await newPt(a, sec.token, { birthdate: '2999-01-01' })).s, 400); assert.equal((await newPt(a, sec.token, { mobile: '123' })).s, 400);
  assert.equal((await a.get('/api/patients?q=cru', sec.token)).b.patients.length, 2); assert.equal((await a.get('/api/patients?q=c', sec.token)).s, 400);
  assert.equal((await a.get('/api/patients?q=cruz')).s, 401);
  k.close();
});

test('documents: release rules, file validation, secretary permission', async () => {
  const { k, a, du, du2, d, d2, sec } = await world(); const p = (await newPt(a, sec.token)).b;
  const ok = await a.post(`/api/patients/${p.id}/documents`, { title: 'CBC', kind: 'LAB', providerId: d.id, file: F() }, sec.token); assert.equal(ok.s, 201); assert.equal(ok.b.status, 'RELEASED');
  const held = (await a.post(`/api/patients/${p.id}/documents`, { title: 'Biopsy', release: 'DOCTOR_REVIEW', providerId: d.id, file: F() }, sec.token)).b; assert.equal(held.status, 'HELD');
  assert.equal((await a.post(`/api/patients/${p.id}/documents`, { title: 'x', providerId: d2.id, file: F() }, sec.token)).s, 403);       // not assigned to Dr S
  assert.equal((await a.post(`/api/patients/${p.id}/documents`, { title: 'x', file: F('a.exe', 'application/x-msdownload') }, sec.token)).s, 400);
  assert.equal((await a.post(`/api/patients/${p.id}/documents`, { title: 'x', file: F('fake.pdf', 'application/pdf', Buffer.from('hello').toString('base64')) }, sec.token)).s, 400);   // not really a PDF
  assert.equal((await a.post(`/api/documents/${held.id}/release`, {}, du2.token)).s, 403);                                                 // wrong doctor
  assert.equal((await a.post(`/api/documents/${held.id}/release`, {}, du.token)).b.status, 'RELEASED');
  assert.equal((await a.post(`/api/documents/${held.id}/release`, {}, du.token)).s, 409);
  const f = await a.get(`/api/documents/${ok.b.id}/file`, du.token); assert.equal(f.b.mime, 'application/pdf'); assert.ok(Buffer.from(f.b.dataBase64, 'base64').toString().startsWith('%PDF'));
  assert.ok(k.core.db.audit.some(e => e.action === 'document.open'));
  k.close();
});

test('automatic linking on sign-up: needs mobile + birthdate + last name; records appear in the app', async () => {
  const { k, a, d, sec } = await world(); const p = (await newPt(a, sec.token)).b;
  await a.post(`/api/patients/${p.id}/documents`, { title: 'CBC', providerId: d.id, file: F() }, sec.token);
  await a.post(`/api/patients/${p.id}/documents`, { title: 'Sensitive', release: 'SENSITIVE', providerId: d.id, file: F() }, sec.token);
  const wrong = await k.patient('09171234567', { name: 'Ana', birthdate: '1990-05-17', lastName: 'Santos' }); assert.equal(wrong.linked.linked, 0); assert.equal(wrong.linked.pending, 1);
  assert.equal((await a.get('/api/me/records', wrong.token)).b.documents.length, 0);                                    // no leak without proof
  const right = await a.post('/api/auth/link', { birthdate: '1990-05-17', lastName: 'CRUZ' }, wrong.token); assert.equal(right.b.linked, 1);
  const rec = (await a.get('/api/me/records', wrong.token)).b; assert.equal(rec.documents.length, 1); assert.equal(rec.awaitingDoctor, 1);   // sensitive one waits for the doctor
  assert.equal((await a.get(`/api/me/documents/${rec.documents[0].id}/file`, wrong.token)).s, 200);
  const stranger = await k.patient('09180000000', { name: 'Zed' }); assert.equal((await a.get(`/api/me/documents/${rec.documents[0].id}/file`, stranger.token)).s, 404);
  k.close();
});

test('claim code links a record; single use; expires', async () => {
  const { k, a, sec } = await world(); const p = (await newPt(a, sec.token)).b;
  const code = (await a.post(`/api/patients/${p.id}/claim-code`, {}, sec.token)).b.code;
  const me = await k.patient('09190000001', { name: 'Ana' }); assert.equal((await a.post('/api/me/claim', { code: 'NOPE' }, me.token)).s, 400);
  assert.equal((await a.post('/api/me/claim', { code }, me.token)).b.linked, 1);
  const other = await k.patient('09190000002', { name: 'B' }); assert.equal((await a.post('/api/me/claim', { code }, other.token)).s, 400);
  const p2 = (await newPt(a, sec.token, { lastName: 'Lim' })).b; const c2 = (await a.post(`/api/patients/${p2.id}/claim-code`, {}, sec.token)).b.code; k.tick(15 * 24 * 60);
  const late = await k.patient('09190000003', { name: 'C' }); assert.equal((await a.post('/api/me/claim', { code: c2 }, late.token)).s, 400);
  k.close();
});

test('patient uploads to a chosen doctor, with and without the app', async () => {
  const { k, a, du, du2, d, d2 } = await world(); const me = await k.patient('09171230000', { name: 'Ben' });
  const up = await a.post('/api/me/uploads', { providerId: d.id, note: 'Old x-ray', files: [F('xray.png', 'image/png', png)] }, me.token); assert.equal(up.s, 201);
  const tooMany = await a.post('/api/me/uploads', { providerId: d.id, files: Array.from({ length: 11 }, () => F()) }, me.token); assert.equal(tooMany.s, 400);
  const link = (await a.post('/api/upload-links', { providerId: d2.id }, 'dev')).b; const pub = await a.post(`/api/public/upload/${link.token}`, { name: 'Walk In', mobile: '09175550000', files: [F()] }); assert.equal(pub.s, 201);
  assert.equal((await a.post(`/api/public/upload/${link.token}`, { mobile: '09175550000', files: [F()] })).s, 400);          // name required
  assert.equal((await a.post('/api/public/upload/bogus', { name: 'x', mobile: '0917', files: [F()] })).s, 410);
  assert.equal((await a.get('/api/uploads/pending', du.token)).b.uploads.length, 1); assert.equal((await a.get('/api/uploads/pending', du2.token)).b.uploads.length, 1);   // each doctor sees only theirs
  const mine = (await a.get('/api/uploads/pending', du.token)).b.uploads[0];
  assert.equal((await a.post(`/api/uploads/${mine.id}/review`, { accept: true }, du2.token)).s, 403);
  assert.equal((await a.post(`/api/uploads/${mine.id}/review`, { accept: true }, du.token)).s, 400);                          // must choose a patient record
  const pt = (await a.post('/api/patients', { lastName: 'Tan', firstName: 'Ben', birthdate: '1980-01-01', mobile: '09171230000' }, du.token)).b;
  assert.equal((await a.post(`/api/uploads/${mine.id}/review`, { accept: true, patientId: pt.id }, du.token)).b.status, 'RELEASED');
  assert.ok(k.core.db.outbox.some(n => n.template === 'upload.received')); k.close();
});

test('secure share link: OTP + birthdate, lockout, sensitive blocked, expiry', async () => {
  const { k, a, d, sec } = await world(); const p = (await newPt(a, sec.token)).b;
  const doc = (await a.post(`/api/patients/${p.id}/documents`, { title: 'CBC', providerId: d.id, file: F() }, sec.token)).b;
  const sens = (await a.post(`/api/patients/${p.id}/documents`, { title: 'HIV', release: 'SENSITIVE', providerId: d.id, file: F() }, 'dev')).b; await a.post(`/api/documents/${sens.id}/release`, {}, 'dev');
  assert.equal((await a.post(`/api/documents/${sens.id}/share`, {}, sec.token)).s, 403);
  const l = (await a.post(`/api/documents/${doc.id}/share`, {}, sec.token)).b; assert.match(l.sentTo, /^0917\*\*\*\*67$/);
  const otp = (await a.post(`/api/public/doc/${l.token}/otp`)).b.devCode;
  assert.equal((await a.post(`/api/public/doc/${l.token}`, { otp, birthdate: '1999-01-01' })).s, 403);
  const ok = await a.post(`/api/public/doc/${l.token}`, { otp, birthdate: '1990-05-17' }); assert.equal(ok.s, 200); assert.equal(ok.b.mime, 'application/pdf');
  for (let i = 0; i < 5; i++) await a.post(`/api/public/doc/${l.token}`, { otp: '000000', birthdate: '1990-05-17' });
  assert.equal((await a.post(`/api/public/doc/${l.token}`, { otp, birthdate: '1990-05-17' })).s, 423);                         // locked
  const l2 = (await a.post(`/api/documents/${doc.id}/share`, {}, sec.token)).b; k.tick(8 * 24 * 60); assert.equal((await a.post(`/api/public/doc/${l2.token}/otp`)).s, 410);
  k.close();
});
