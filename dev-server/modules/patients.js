'use strict';
// Patient records without the app, documents, release rules, automatic linking on sign-up, claim codes, patient uploads, secure share links.
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
module.exports = function install(core) {
  const { db, httpErr, STAFF, ADMIN } = core;
  Object.assign(db, { patients: [], documents: [], claimCodes: [], shareLinks: [], uploadLinks: [], files: new Map() });
  const CLINICAL = ['SECRETARY', 'NURSE', 'DOCTOR', ...ADMIN];
  const MAX_BYTES = 10 * 1024 * 1024, MAX_FILES = 10; const MIME = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
  const normMobile = m => { const x = String(m || '').replace(/[\s-]/g, ''); return x.replace(/^\+?63/, '0'); };
  const norm = s => String(s || '').trim().toLowerCase();
  core.normMobile = normMobile;

  function storeFile(file) {
    if (!file || !file.name || !file.dataBase64) throw httpErr(400, 'Attach a file');
    if (!MIME[file.mime]) throw httpErr(400, 'Only PDF, JPG and PNG files are accepted');
    const buf = Buffer.from(file.dataBase64, 'base64'); if (!buf.length) throw httpErr(400, 'The file is empty'); if (buf.length > MAX_BYTES) throw httpErr(400, 'File is larger than 10 MB');
    const magic = buf.subarray(0, 4).toString('hex'); const ok = (file.mime === 'application/pdf' && magic === '25504446') || (file.mime === 'image/png' && magic === '89504e47') || (file.mime === 'image/jpeg' && magic.startsWith('ffd8'));
    if (!ok) throw httpErr(400, 'The file content does not match its type');
    const id = crypto.randomUUID(); const rec = { id, name: String(file.name).replace(/[^\w.\- ]/g, '_').slice(0, 80), mime: file.mime, size: buf.length };
    if (core.dataDir) { fs.mkdirSync(path.join(core.dataDir, 'files'), { recursive: true }); fs.writeFileSync(path.join(core.dataDir, 'files', id), buf); } else db.files.set(id, buf);
    return rec;
  }
  const readFile = f => core.dataDir ? fs.readFileSync(path.join(core.dataDir, 'files', f.id)) : db.files.get(f.id);
  const view = d => ({ ...core.pick(d, ['id', 'patientId', 'kind', 'title', 'providerId', 'createdAt', 'source', 'release', 'status', 'note']), file: d.file ? core.pick(d.file, ['name', 'mime', 'size']) : null });

  // ---- Patient records ----
  core.route('POST', '/api/patients', { roles: CLINICAL }, ({ user, body }) => {
    core.need(body, ['lastName', 'firstName', 'birthdate', 'mobile']); if (!/^\d{4}-\d{2}-\d{2}$/.test(body.birthdate) || isNaN(Date.parse(body.birthdate))) throw httpErr(400, 'Birthdate must be YYYY-MM-DD');
    if (Date.parse(body.birthdate) > core.now().getTime()) throw httpErr(400, 'Birthdate is in the future');
    const mobile = normMobile(body.mobile); if (!/^09\d{9}$/.test(mobile)) throw httpErr(400, 'Enter a valid Philippine mobile number');
    const dup = db.patients.find(p => p.tenantId === user.tenantId && p.mobile === mobile && p.birthdate === body.birthdate && norm(p.lastName) === norm(body.lastName) && norm(p.firstName) === norm(body.firstName));
    if (dup && !body.force) return [409, { error: 'This patient may already exist', existingId: dup.id }];
    const p = { id: core.id('P'), tenantId: user.tenantId, lastName: body.lastName.trim(), firstName: body.firstName.trim(), birthdate: body.birthdate, mobile, email: body.email || null, sex: body.sex || null, address: body.address || '', source: 'WALKIN', accountUserId: null, createdAt: core.nowIso(), createdBy: user.id };
    db.patients.push(p); core.audit(user, 'patient.create', p.id); return [201, p];
  });
  core.route('GET', '/api/patients', { roles: CLINICAL }, ({ user, query }) => {
    const q = norm(query.q); if (q.length < 2) throw httpErr(400, 'Type at least 2 letters or digits');
    core.audit(user, 'patient.search', null, { q: q.slice(0, 3) + '…' });
    return { patients: db.patients.filter(p => p.tenantId === user.tenantId && (norm(p.lastName + ' ' + p.firstName).includes(q) || p.mobile.includes(q.replace(/\D/g, '') || '@@'))).slice(0, 25).map(p => core.pick(p, ['id', 'lastName', 'firstName', 'birthdate', 'mobile', 'source', 'accountUserId'])) };
  });
  core.route('GET', '/api/patients/:id', { roles: CLINICAL }, ({ user, params }) => { const p = core.find(db.patients.filter(x => x.tenantId === user.tenantId), params.id, 'Patient'); core.audit(user, 'record.view', p.id); return { ...p, documents: db.documents.filter(d => d.patientId === p.id).map(view) }; });

  core.route('POST', '/api/patients/:id/documents', { roles: CLINICAL }, ({ user, params, body }) => {
    const p = core.find(db.patients.filter(x => x.tenantId === user.tenantId), params.id, 'Patient'); core.need(body, ['title']);
    if (user.role === 'SECRETARY' && (body.providerId ? !core.secretaryCan(user, body.providerId, 'uploads') : !db.assignments.some(a => a.secretaryUserId === user.id && a.permissions.uploads))) throw httpErr(403, 'You are not allowed to add documents for this doctor');
    const release = body.release || 'NORMAL'; if (!['NORMAL', 'DOCTOR_REVIEW', 'SENSITIVE'].includes(release)) throw httpErr(400, 'Release must be NORMAL, DOCTOR_REVIEW or SENSITIVE');
    const file = storeFile(body.file);
    const d = { id: core.id('F'), tenantId: user.tenantId, patientId: p.id, kind: body.kind || 'OTHER', title: body.title, providerId: body.providerId || null, source: 'CLINIC', release, status: release === 'NORMAL' ? 'RELEASED' : 'HELD', file, createdAt: core.nowIso(), createdBy: user.id };
    db.documents.push(d); core.audit(user, 'document.add', d.id, { patientId: p.id, release });
    if (d.status === 'RELEASED' && p.accountUserId) core.notify('PUSH', p.accountUserId, 'document.ready', { title: d.title });
    return [201, view(d)];
  });
  core.route('POST', '/api/documents/:id/release', { roles: ['DOCTOR', ...ADMIN] }, ({ user, params }) => {
    const d = core.find(db.documents.filter(x => x.tenantId === user.tenantId), params.id, 'Document'); if (d.status === 'RELEASED') throw httpErr(409, 'Already released'); if (d.status === 'PENDING_REVIEW') throw httpErr(409, 'A patient upload is released through the review step');
    if (d.status === 'REJECTED') throw httpErr(409, 'This document was rejected');
    if (user.role === 'DOCTOR') { const prov = db.providers.find(x => x.userId === user.id); if (!prov || (d.providerId && d.providerId !== prov.id)) throw httpErr(403, 'Only the doctor this belongs to can release it'); }
    d.status = 'RELEASED'; d.releasedBy = user.id; d.releasedAt = core.nowIso(); core.audit(user, 'document.release', d.id);
    const p = db.patients.find(x => x.id === d.patientId); if (p && p.accountUserId) core.notify('PUSH', p.accountUserId, 'document.ready', { title: d.title }); return view(d);
  });
  core.route('GET', '/api/documents/:id/file', { roles: CLINICAL }, ({ user, params }) => { const d = core.find(db.documents.filter(x => x.tenantId === user.tenantId), params.id, 'Document'); core.audit(user, 'document.open', d.id); return { name: d.file.name, mime: d.file.mime, dataBase64: readFile(d.file).toString('base64') }; });

  // ---- Linking: automatic on sign-up (mobile + birthdate + last name) or by claim code ----
  core.linkPatientAccount = (user, body) => {
    const mobile = normMobile(user.mobile); const cands = db.patients.filter(p => p.mobile === mobile && !p.accountUserId);
    if (!cands.length) return { linked: 0, pending: 0 };
    if (!body.birthdate || !body.lastName) return { linked: 0, pending: cands.length };           // never reveal records without the extra proof
    const hit = cands.filter(p => p.birthdate === body.birthdate && norm(p.lastName) === norm(body.lastName));
    hit.forEach(p => { p.accountUserId = user.id; core.audit(user, 'patient.link', p.id, { how: 'auto' }); });
    return { linked: hit.length, pending: cands.length - hit.length };
  };
  core.route('POST', '/api/auth/link', { roles: ['PATIENT'] }, ({ user, body }) => { const u = core.find(db.users, user.id, 'User'); return core.linkPatientAccount(u, body); });
  core.route('POST', '/api/patients/:id/claim-code', { roles: CLINICAL }, ({ user, params }) => {
    const p = core.find(db.patients.filter(x => x.tenantId === user.tenantId), params.id, 'Patient'); if (p.accountUserId) throw httpErr(409, 'This patient already has an app account');
    const code = crypto.randomBytes(5).toString('hex').toUpperCase(); db.claimCodes.push({ code, patientId: p.id, exp: core.now().getTime() + 14 * 86400000, used: false, tries: 0 }); core.audit(user, 'claimcode.create', p.id); return { code, expiresInDays: 14 };
  });
  core.route('POST', '/api/me/claim', { roles: ['PATIENT'] }, ({ user, body }) => {
    core.need(body, ['code']); const c = db.claimCodes.find(x => x.code === String(body.code).toUpperCase()); if (!c || c.used || c.exp < core.now().getTime()) throw httpErr(400, 'That code is not valid or has expired');
    const p = db.patients.find(x => x.id === c.patientId); if (p.accountUserId) throw httpErr(409, 'Already linked');
    p.accountUserId = user.id; c.used = true; core.audit(user, 'patient.link', p.id, { how: 'claim' }); return { linked: 1 };
  });
  core.route('GET', '/api/me/records', { roles: ['PATIENT'] }, ({ user }) => {
    const mine = db.patients.filter(p => p.accountUserId === user.id); const ids = new Set(mine.map(p => p.id));
    return { patients: mine.map(p => core.pick(p, ['id', 'firstName', 'lastName', 'birthdate'])), documents: db.documents.filter(d => ids.has(d.patientId) && d.status === 'RELEASED').map(view),
      awaitingDoctor: db.documents.filter(d => ids.has(d.patientId) && d.status === 'HELD').length };
  });
  core.route('GET', '/api/me/documents/:id/file', { roles: ['PATIENT'] }, ({ user, params }) => {
    const d = core.find(db.documents, params.id, 'Document'); const p = db.patients.find(x => x.id === d.patientId);
    if (!p || p.accountUserId !== user.id || d.status !== 'RELEASED') throw httpErr(404, 'Document not found'); core.audit(user, 'document.open', d.id); return { name: d.file.name, mime: d.file.mime, dataBase64: readFile(d.file).toString('base64') };
  });

  // ---- Patient uploads to a chosen doctor (in-app, or by link without the app) ----
  const addUpload = ({ patientId, providerId, files, note, byUser, name, mobile }) => {
    if (!Array.isArray(files) || !files.length) throw httpErr(400, 'Attach at least one file'); if (files.length > MAX_FILES) throw httpErr(400, `Up to ${MAX_FILES} files at a time`);
    const prov = core.find(db.providers, providerId, 'Doctor'); const stored = files.map(storeFile);
    return stored.map((f, i) => { const d = { id: core.id('F'), tenantId: prov.tenantId, patientId: patientId || null, kind: 'UPLOAD', title: files[i].title || f.name, providerId: prov.id, source: 'PATIENT_UPLOAD', release: 'DOCTOR_REVIEW', status: 'PENDING_REVIEW', file: f, note: note || '', uploader: { userId: byUser || null, name: name || null, mobile: mobile ? normMobile(mobile) : null }, createdAt: core.nowIso() }; db.documents.push(d); return d; });
  };
  core.route('POST', '/api/me/uploads', { roles: ['PATIENT'] }, ({ user, body }) => {
    core.need(body, ['providerId']); const own = db.patients.find(p => p.accountUserId === user.id);
    const ds = addUpload({ patientId: own ? own.id : null, providerId: body.providerId, files: body.files, note: body.note, byUser: user.id, name: user.name }); const prov = db.providers.find(p => p.id === body.providerId);
    core.notify('PUSH', prov.userId, 'upload.received', { count: ds.length }); return [201, { received: ds.length }];
  });
  core.route('POST', '/api/upload-links', { roles: CLINICAL }, ({ user, body }) => {
    core.need(body, ['providerId']); core.find(db.providers.filter(x => x.tenantId === user.tenantId), body.providerId, 'Doctor'); if (body.patientId) core.find(db.patients.filter(x => x.tenantId === user.tenantId), body.patientId, 'Patient'); if (user.role === 'SECRETARY' && !core.secretaryCan(user, body.providerId, 'uploads')) throw httpErr(403, 'You are not allowed to add documents for this doctor'); const token = crypto.randomBytes(18).toString('base64url');
    db.uploadLinks.push({ token, providerId: body.providerId, patientId: body.patientId || null, exp: core.now().getTime() + 7 * 86400000, uses: 0 }); core.audit(user, 'uploadlink.create', body.providerId); return [201, { token, url: `/upload.html?t=${token}` }];
  });
  core.route('POST', '/api/public/upload/:token', {}, ({ params, body }) => {
    const l = db.uploadLinks.find(x => x.token === params.token); if (!l || l.exp < core.now().getTime()) throw httpErr(410, 'This upload link has expired'); if (l.uses >= 5) throw httpErr(429, 'This link has been used too many times');
    core.need(body, ['name', 'mobile']); l.uses++; const ds = addUpload({ patientId: l.patientId, providerId: l.providerId, files: body.files, note: body.note, name: body.name, mobile: body.mobile });
    const prov = db.providers.find(p => p.id === l.providerId); core.notify('PUSH', prov.userId, 'upload.received', { count: ds.length }); return [201, { received: ds.length }];
  });
  core.route('GET', '/api/uploads/pending', { roles: ['DOCTOR', 'SECRETARY', ...ADMIN] }, ({ user }) => {
    const prov = db.providers.find(p => p.userId === user.id); const ok = d => d.status === 'PENDING_REVIEW' && d.tenantId === user.tenantId && (user.role === 'DOCTOR' ? prov && d.providerId === prov.id : user.role !== 'SECRETARY' || core.secretaryCan(user, d.providerId, 'uploads'));
    return { uploads: db.documents.filter(ok).map(d => ({ ...view(d), uploader: d.uploader })) };
  });
  core.route('POST', '/api/uploads/:id/review', { roles: ['DOCTOR', ...ADMIN] }, ({ user, params, body }) => {
    const d = core.find(db.documents.filter(x => x.tenantId === user.tenantId), params.id, 'Upload'); if (d.status !== 'PENDING_REVIEW') throw httpErr(409, 'Already reviewed');
    if (user.role === 'DOCTOR') { const prov = db.providers.find(p => p.userId === user.id); if (!prov || prov.id !== d.providerId) throw httpErr(403, 'This upload was sent to another doctor'); }
    if (body.accept) { let pid = body.patientId || d.patientId; if (!pid) throw httpErr(400, 'Choose which patient record to add it to'); core.find(db.patients.filter(x => x.tenantId === user.tenantId), pid, 'Patient'); d.patientId = pid; d.status = 'RELEASED'; } else d.status = 'REJECTED';
    d.reviewedBy = user.id; d.reviewNote = body.note || ''; core.audit(user, d.status === 'RELEASED' ? 'upload.accept' : 'upload.reject', d.id); return view(d);
  });

  // ---- Secure links: OTP to the patient's mobile + birthdate; 7 days; locks after 5 misses ----
  core.route('POST', '/api/documents/:id/share', { roles: CLINICAL }, ({ user, params }) => {
    const d = core.find(db.documents.filter(x => x.tenantId === user.tenantId), params.id, 'Document'); if (d.status !== 'RELEASED') throw httpErr(409, 'Only released documents can be shared'); if (d.release === 'SENSITIVE') throw httpErr(403, 'Sensitive documents are only released in person or in the app');
    const p = db.patients.find(x => x.id === d.patientId); const token = crypto.randomBytes(18).toString('base64url');
    db.shareLinks.push({ token, documentId: d.id, patientId: p.id, exp: core.now().getTime() + 7 * 86400000, tries: 0, locked: false }); core.notify('SMS', p.mobile, 'document.link', { url: `/doc.html?t=${token}` }); core.audit(user, 'document.share', d.id); return [201, { token, sentTo: p.mobile.slice(0, 4) + '****' + p.mobile.slice(-2) }];
  });
  core.route('POST', '/api/public/doc/:token/otp', {}, ({ params }) => { const l = db.shareLinks.find(x => x.token === params.token); if (!l || l.exp < core.now().getTime()) throw httpErr(410, 'This link has expired'); const p = db.patients.find(x => x.id === l.patientId); if (l.locked) throw httpErr(423, 'Too many wrong tries. Ask the clinic for a new link.'); if (l.otpSentAt && l.otpSentAt > core.now().getTime() - 30000) throw httpErr(429, 'Please wait 30 seconds before asking for a new code'); l.otpSentAt = core.now().getTime();
    l.otp = String(Math.floor(100000 + Math.random() * 900000)); l.otpExp = core.now().getTime() + 5 * 60000; core.notify('SMS', p.mobile, 'otp', { code: l.otp }); return core.devOtp ? { sent: true, devCode: l.otp } : { sent: true }; });
  core.route('POST', '/api/public/doc/:token', {}, ({ params, body }) => {
    const l = db.shareLinks.find(x => x.token === params.token); if (!l || l.exp < core.now().getTime()) throw httpErr(410, 'This link has expired'); if (l.locked) throw httpErr(423, 'Too many wrong tries. Ask the clinic for a new link.');
    const p = db.patients.find(x => x.id === l.patientId);
    if (!l.otp || l.otpExp < core.now().getTime() || String(body.otp) !== l.otp || body.birthdate !== p.birthdate) { if (++l.tries >= 5) l.locked = true; throw httpErr(403, 'The code or birthdate is not right'); }
    l.otp = null; const d = db.documents.find(x => x.id === l.documentId); core.audit(null, 'document.open.link', d.id); return { name: d.file.name, mime: d.file.mime, dataBase64: readFile(d.file).toString('base64') };
  });
};
