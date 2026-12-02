import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, del, ok, makeUser, makeUserIn, makeTenant, sql, uniq, login, psql } from './billing-kit.mjs';
import { makePatient } from './lib.mjs';

/** The API refuses to create a platform admin (on purpose), so the test promotes an ordinary user in SQL. */
async function platformAdmin() {
  const u = await makeUser('CLINIC_ADMIN'); sql(`UPDATE sec.UserAccount SET Role = 'PLATFORM_ADMIN', TenantId = NULL WHERE UserId = ${u.id}`);
  return { ...u, role: 'PLATFORM_ADMIN', token: await login(u.email, u.password) };
}
const callStatus = (m, p, b, t) => fetch(process.env.API_URL + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }).then(r => r.status);

test('platform: plans have no prices until set; Pilot is free; plan needs a price; pricing rules', async () => {
  const pa = await platformAdmin(); const ca = await makeUser('CLINIC_ADMIN');
  assert.equal((await get('/api/platform/plans', ca.token)).status, 403); assert.equal((await get('/api/platform/plans')).status, 401);
  const pl = ok(await get('/api/platform/plans', pa.token)); assert.deepEqual(pl.pending, ['STARTER', 'PLUS', 'ENTERPRISE']); assert.equal(pl.plans[0].code, 'PILOT'); assert.equal(pl.plans[0].price, 0); assert.equal(pl.plans[0].noCharge, true); assert.equal(pl.plans[0].published, true);
  assert.deepEqual(pl.plans.slice(1).map(p => [p.code, p.price, p.published, p.trialDays]), [['STARTER', null, false, null], ['PLUS', null, false, null], ['ENTERPRISE', null, false, null]]);
  assert.equal((await put('/api/platform/plans/PILOT', { price: 10 }, pa.token)).status, 400); assert.equal((await put('/api/platform/plans/STARTER', { published: true }, pa.token)).status, 400); assert.equal((await put('/api/platform/plans/NOPE', { price: 1 }, pa.token)).status, 404);
  assert.equal((await post('/api/platform/tenants/1/plan', { plan: 'PLUS' }, pa.token)).status, 400, 'a plan without a price cannot be assigned');
  const sub = ok(await get('/api/me/subscription', ca.token)); assert.equal(sub.plan, 'PILOT'); assert.equal(sub.noCharge, true); assert.equal(sub.invoices.length, 0); assert.equal(sub.trialEndsAt, null);
  // validation is all-or-nothing (the dev server changed the price before it noticed a bad trial length)
  assert.equal((await put('/api/platform/plans/STARTER', { price: 1500, trialDays: 91 }, pa.token)).status, 400); assert.equal(ok(await get('/api/platform/plans', pa.token)).plans[1].price, null);
  for (const bad of [{ price: -1 }, { price: 'free' }, { price: null }, { trialDays: -1 }, { trialDays: 1.5 }, { trialDays: '30' }, { published: 'yes' }, { addOns: 'sms' }, { addOns: [1] }, { addOns: Array(21).fill('x') }]) assert.equal((await put('/api/platform/plans/STARTER', bad, pa.token)).status, 400, JSON.stringify(bad));
  const before = Date.now(); const st = ok(await put('/api/platform/plans/STARTER', { price: 1500, trialDays: 30, addOns: ['SMS pack'] }, pa.token));
  assert.equal(st.price, 1500); assert.equal(st.priceCents, 150000); assert.equal(st.trialDays, 30); assert.deepEqual(st.addOns, ['SMS pack']); assert.equal(st.published, false);
  const eff = Date.parse(st.priceEffectiveFrom) - before; assert.ok(eff > 29.9 * 864e5 && eff < 30.1 * 864e5, '30 days\' notice');
  assert.equal(ok(await put('/api/platform/plans/STARTER', { published: true }, pa.token)).published, true); assert.equal(ok(await put('/api/platform/plans/STARTER', { trialDays: 0 }, pa.token)).trialDays, 0);
  assert.equal(ok(await put('/api/platform/plans/STARTER', { price: 0 }, pa.token)).price, 0, 'a price of 0 is a decision, not "unset"');
  assert.deepEqual(ok(await get('/api/platform/plans', pa.token)).pending, ['PLUS', 'ENTERPRISE']);
  ok(await put('/api/platform/plans/STARTER', { price: 1499.5, trialDays: 30, published: false }, pa.token));
  const audit = psql(`SELECT COUNT(*) FROM sec.AuditLog WHERE Action = 'plan.update' AND UserId = ${pa.id}`); assert.ok(Number(audit) >= 5);
});

test('platform: tenant onboarding gives a usable organisation in one transaction; plans and subscriptions', async () => {
  const pa = await platformAdmin(); const email = `owner.${uniq()}@new.ph`;
  for (const bad of [{}, { name: 'N', adminEmail: 'o@x.ph' }, { name: 'N', adminName: 'A' }, { adminEmail: 'o@x.ph', adminName: 'A' }, { name: 'N', adminEmail: 'not-an-email', adminName: 'A' }, { name: 'N'.repeat(121), adminEmail: 'o@x.ph', adminName: 'A' }])
    assert.equal((await post('/api/platform/tenants', bad, pa.token)).status, 400, JSON.stringify(bad).slice(0, 50));
  const n0 = Number(psql('SELECT COUNT(*) FROM org.Tenant'));
  const t = await post('/api/platform/tenants', { name: 'New Org', adminEmail: email, adminName: 'Owner' }, pa.token); assert.equal(t.status, 201, t.text);
  assert.equal(t.body.tenant.plan, 'PILOT'); assert.equal(t.body.tenant.active, true); assert.equal(t.body.tenant.name, 'New Org'); assert.match(t.body.adminUserId, /^\d+$/); assert.ok(!/password|temp/i.test(t.text), 'no temporary password in the response');
  const id = Number(t.body.tenant.id); assert.equal(Number(psql('SELECT COUNT(*) FROM org.Tenant')), n0 + 1);
  assert.equal(psql(`SELECT CONCAT((SELECT COUNT(*) FROM org.Branch WHERE TenantId=${id}), '|', (SELECT COUNT(*) FROM cfg.Service WHERE TenantId=${id}), '|', (SELECT COUNT(*) FROM cfg.NumberingRule WHERE TenantId=${id}), '|', (SELECT COUNT(*) FROM cfg.PriorityClass WHERE TenantId=${id}), '|', (SELECT COUNT(*) FROM cfg.CallOrderRule WHERE TenantId=${id}), '|', (SELECT COUNT(*) FROM cfg.Shift WHERE TenantId=${id}))`), '1|3|3|4|5|3');
  assert.equal(psql(`SELECT Role + '|' + CAST(MustChangePassword AS VARCHAR(1)) + '|' + CAST(IsActive AS VARCHAR(1)) + '|' + Email + '|' + CAST(DATALENGTH(PasswordHash) AS VARCHAR(5)) FROM sec.UserAccount WHERE UserId = ${t.body.adminUserId}`), `ORG_ADMIN|1|1|${email}|32`);
  assert.equal(psql(`SELECT COUNT(*) FROM sys2.Notification WHERE Template = 'invite' AND ToAddress = '${email}' AND TenantId = ${id}`), '1');
  assert.equal((await post('/api/auth/login', { email, password: 'Passw0rd!x' })).status, 401, 'the temporary password is not guessable');
  assert.equal(psql(`SELECT p.Code FROM sys2.TenantPlan tp JOIN sys2.[Plan] p ON p.PlanId = tp.PlanId WHERE tp.TenantId = ${id}`), 'PILOT');
  // usable: an admin of the new organisation can take a priority ticket straight away
  const admin2 = await makeUserIn(id, 'CLINIC_ADMIN'); const svc = Number(psql(`SELECT ServiceId FROM cfg.Service WHERE TenantId = ${id} AND Code = 'CON'`));
  const tk = ok(await post('/api/tickets', { serviceId: svc, priorityClass: 'SENIOR' }, admin2.token), 201); assert.match(tk.ticketNo, /^P/); assert.equal(ok(await get('/api/org/branches', admin2.token)).branches.length, 1);
  const sub = ok(await get('/api/me/subscription', admin2.token)); assert.equal(sub.plan, 'PILOT'); assert.equal(sub.noCharge, true);
  // a duplicate admin email rolls the whole thing back
  const dup = await post('/api/platform/tenants', { name: 'Twin Org', adminEmail: email, adminName: 'Owner' }, pa.token); assert.equal(dup.status, 409); assert.equal(Number(psql('SELECT COUNT(*) FROM org.Tenant')), n0 + 1, 'no half-created tenant'); assert.equal(psql("SELECT COUNT(*) FROM org.Tenant WHERE Name = N'Twin Org'"), '0');
  // listing
  const list = ok(await get('/api/platform/tenants', pa.token)).tenants; const mine = list.find(x => x.id === String(id)); assert.deepEqual([mine.name, mine.plan, mine.active, mine.trialEndsAt], ['New Org', 'PILOT', true, null]); assert.equal(mine.usage.users, 2); assert.equal(mine.usage.tickets, 1); assert.ok(list.find(x => x.id === '1'));
  // plans for a tenant
  assert.equal((await post(`/api/platform/tenants/${id}/plan`, { plan: 'NOPE' }, pa.token)).status, 404); assert.equal((await post(`/api/platform/tenants/${id}/plan`, {}, pa.token)).status, 404); assert.equal((await post('/api/platform/tenants/999999/plan', { plan: 'PILOT' }, pa.token)).status, 404); assert.equal((await post('/api/platform/tenants/abc/plan', { plan: 'PILOT' }, pa.token)).status, 404);
  assert.equal((await post(`/api/platform/tenants/${id}/plan`, { plan: 'ENTERPRISE' }, pa.token)).status, 400);
  ok(await put('/api/platform/plans/PLUS', { price: 2500, trialDays: 14 }, pa.token)); const before = Date.now();
  const moved = ok(await post(`/api/platform/tenants/${id}/plan`, { plan: 'PLUS' }, pa.token)); assert.equal(moved.plan, 'PLUS'); const trial = Date.parse(moved.trialEndsAt) - before; assert.ok(trial > 13.9 * 864e5 && trial < 14.1 * 864e5);
  const s2 = ok(await get('/api/me/subscription', admin2.token)); assert.deepEqual([s2.plan, s2.name, s2.noCharge], ['PLUS', 'Plus', false]); assert.ok(s2.trialEndsAt);
  const back = ok(await post(`/api/platform/tenants/${id}/plan`, { plan: 'PILOT' }, pa.token)); assert.equal(back.plan, 'PILOT'); assert.equal(back.trialEndsAt, null);
  assert.equal(psql(`SELECT COUNT(*) FROM sys2.TenantPlan WHERE TenantId = ${id}`), '1');
  const audit = psql(`SELECT STRING_AGG(Action, ',') WITHIN GROUP (ORDER BY AuditId) FROM sec.AuditLog WHERE TenantId = ${id} AND Action LIKE 'tenant.%'`); assert.equal(audit, 'tenant.create,tenant.plan,tenant.plan');
  ok(await put('/api/platform/plans/PLUS', { price: 2500, published: false }, pa.token));
  // a platform admin without an organisation has no subscription of their own
  assert.equal((await get('/api/me/subscription', pa.token)).status, 404);
});

test('platform: a deactivated organisation cannot sign in or use tokens it already holds; reactivating restores exactly its users', async () => {
  const pa = await platformAdmin(); const id = makeTenant('Closing Org ' + uniq()); const stay = makeTenant('Other Org ' + uniq());
  const boss = await makeUserIn(id, 'CLINIC_ADMIN'), nurse = await makeUserIn(id, 'NURSE'), off = await makeUserIn(id, 'CASHIER'), neighbour = await makeUserIn(stay, 'CLINIC_ADMIN');
  ok(await post(`/api/users/${off.id}/active`, { active: false }, boss.token));                                  // switched off on purpose before the organisation closes
  assert.equal(ok(await get('/api/org/branches', boss.token)).branches.length, 1);
  assert.equal((await post(`/api/platform/tenants/${id}/active`, {}, pa.token)).status, 400); assert.equal((await post(`/api/platform/tenants/${id}/active`, { active: 'no' }, pa.token)).status, 400); assert.equal((await post(`/api/platform/tenants/${id}/active`, { active: false }, boss.token)).status, 403);
  assert.equal((await post('/api/platform/tenants/999999/active', { active: false }, pa.token)).status, 404);
  const r = ok(await post(`/api/platform/tenants/${id}/active`, { active: false }, pa.token)); assert.equal(r.active, false); assert.equal(r.id, String(id));
  assert.equal((await post('/api/auth/login', { email: boss.email, password: boss.password })).status, 401, 'sign-in is refused');
  assert.equal((await get('/api/org/branches', boss.token)).status, 403, 'a token issued earlier stops working'); assert.equal((await get('/api/users', nurse.token)).status, 403);
  assert.equal((await post('/api/bills', {}, nurse.token)).status, 403);
  assert.equal(ok(await get('/api/org/branches', neighbour.token)).branches.length, 1, 'other organisations are untouched'); assert.equal(ok(await get('/api/platform/tenants', pa.token)).tenants.find(t => t.id === String(id)).active, false);
  assert.equal(ok(await post(`/api/platform/tenants/${id}/active`, { active: false }, pa.token)).active, false, 'deactivating twice is harmless');
  ok(await post(`/api/platform/tenants/${id}/active`, { active: true }, pa.token));
  assert.equal(ok(await get('/api/org/branches', boss.token)).branches.length, 1, 'the old token works again'); await login(boss.email, boss.password); await login(nurse.email, nurse.password);
  assert.equal((await post('/api/auth/login', { email: off.email, password: off.password })).status, 401, 'a user an admin had switched off stays off');
  assert.equal(psql(`SELECT COUNT(*) FROM sys2.TenantDeactivatedUser WHERE TenantId = ${id}`), '0');
  const audit = psql(`SELECT STRING_AGG(Action, ',') WITHIN GROUP (ORDER BY AuditId) FROM sec.AuditLog WHERE TenantId = ${id} AND Action = 'tenant.active'`); assert.equal(audit, 'tenant.active,tenant.active,tenant.active');
  // the platform admin is never locked out by deactivating a tenant
  assert.equal(ok(await get('/api/platform/plans', pa.token)).plans.length, 4);
});

test('platform: role gating on every platform route', async () => {
  const pa = await platformAdmin(); const org = await makeUser('ORG_ADMIN'); const clinic = await makeUser('CLINIC_ADMIN'); const cashier = await makeUser('CASHIER'); const pat = await makePatient();
  const routes = [['GET', '/api/platform/plans'], ['PUT', '/api/platform/plans/PLUS', { trialDays: 1 }], ['GET', '/api/platform/tenants'], ['POST', '/api/platform/tenants', { name: 'x', adminEmail: 'a@b.ph', adminName: 'x' }], ['POST', '/api/platform/tenants/1/plan', { plan: 'PILOT' }], ['POST', '/api/platform/tenants/1/active', { active: true }]];
  for (const [m, p, b] of routes) { assert.equal(await callStatus(m, p, b), 401, `${m} ${p}`); for (const x of [org, clinic, cashier, pat]) assert.equal(await callStatus(m, p, b, x.token), 403, `${m} ${p} ${x.role ?? 'patient'}`); }
  assert.equal(await callStatus('GET', '/api/platform/plans', undefined, pa.token), 200);
  assert.equal(await callStatus('GET', '/api/me/subscription'), 401); assert.equal(await callStatus('GET', '/api/me/subscription', undefined, cashier.token), 403); assert.equal(await callStatus('GET', '/api/me/subscription', undefined, pat.token), 403);
  assert.equal(await callStatus('GET', '/api/me/subscription', undefined, clinic.token), 200); assert.equal(await callStatus('GET', '/api/me/subscription', undefined, org.token), 200);
  // the API itself will not mint platform admins
  assert.equal((await post('/api/users', { name: 'Sneaky', email: `s.${uniq()}@x.ph`, role: 'PLATFORM_ADMIN', password: 'Passw0rd!x' }, clinic.token)).status, 403);
});

test('platform: only one of two simultaneous onboardings with the same admin email succeeds, and nothing is left half-made', async () => {
  const pa = await platformAdmin(); const email = `race.${uniq()}@new.ph`; const n0 = Number(psql('SELECT COUNT(*) FROM org.Tenant'));
  const rs = await Promise.all([1, 2, 3].map(i => post('/api/platform/tenants', { name: 'Race Org ' + i, adminEmail: email, adminName: 'Racer' }, pa.token)));
  assert.deepEqual(rs.map(r => r.status).sort(), [201, 409, 409]); assert.equal(Number(psql('SELECT COUNT(*) FROM org.Tenant')), n0 + 1);
  assert.equal(psql(`SELECT COUNT(*) FROM sys2.Notification WHERE ToAddress = '${email}'`), '1');
});
