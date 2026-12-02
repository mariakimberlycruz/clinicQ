// Helpers shared by the billing / admin / platform tests (not a test file itself).
import { get, post, put, del, ok, admin, makeUser, makeUserIn, makeTenant, sql, uniq, login } from './lib.mjs';

/** Run SQL as the platform (row-level security would hide every row from a plain sqlcmd session). */
export const psql = q => sql(`EXEC sp_set_session_context N'IsPlatform', 1; ${q}`);

/** A brand-new organisation with its own settings (VAT, discount rule), priority classes, a service, three staff and two price items. */
export async function billingWorld({ prices = true } = {}) {
  const tenant = makeTenant();
  sql(`INSERT cfg.PriorityClass (PriorityClassCode, TenantId, Label, Rank, RatioEvery) VALUES ('EMERGENCY',${tenant},N'Emergency',0,NULL),('PWD',${tenant},N'PWD',1,2),('SENIOR',${tenant},N'Senior',1,2)`);
  const boss = await makeUserIn(tenant, 'CLINIC_ADMIN'), cashier = await makeUserIn(tenant, 'CASHIER');
  const svc = ok(await post('/api/org/services', { code: 'S' + uniq().toUpperCase().slice(-5), name: 'Svc' }, boss.token), 201);
  const ap = { approverUserId: boss.id, approverPassword: boss.password };
  const price = async (code, p) => ok(await post('/api/billing/prices', { code, name: code, price: p }, boss.token), 201).id;
  const w = { tenant, boss, cashier, svc, ap, price,
    /** a second supervisor, created on demand (each staff login costs a slow password hash) */
    second: async () => { if (!w.boss2) { w.boss2 = await makeUserIn(tenant, 'CLINIC_ADMIN'); w.ap2 = { approverUserId: w.boss2.id, approverPassword: w.boss2.password }; } return w; },
    ticket: async (priorityClass = 'NONE', patientName) => ok(await post('/api/tickets', { serviceId: svc.id, priorityClass, patientName }, boss.token), 201).id,
    bill: async (items = null, extra = {}, tok = cashier.token) => {
      items ??= [[w.con, 1]];
      const b = ok(await post('/api/bills', { patientName: 'Ana', ...extra }, tok), 201);
      for (const [id, q] of items) ok(await post(`/api/bills/${b.id}/items`, { priceId: id, qty: q }, tok));
      return b.id;
    },
    get: async (id, tok = cashier.token) => ok(await get(`/api/bills/${id}`, tok)),
    pay: (id, body, tok = cashier.token) => post(`/api/bills/${id}/pay`, body, tok) };
  if (prices) { w.con = await price('CON', 500); w.cbc = await price('CBC', 250.5); }
  return w;
}

/** The dev server's money function, copied as the oracle (all values in centavos). */
export function nodeTotals({ items, rule, hmoCap = 0, vat = { mode: 'NONE', rate: 0.12 }, paid = 0 }) {
  const sub = items.reduce((s, i) => s + i.cents * i.qty, 0); const pct = rule ? rule.percent / 100 : 0; let disc, hmo, net;
  if (rule && rule.combineWithHmo === 'BEFORE') { disc = Math.round(sub * pct); const after = sub - disc; hmo = Math.min(hmoCap, after); net = after - hmo; }
  else { hmo = Math.min(hmoCap, sub); const share = sub - hmo; disc = Math.round(share * pct); net = share - disc; }
  const exempt = !!(rule && rule.vatExempt); let v = 0, inc = 0;
  if (vat.mode === 'EXCLUSIVE' && !exempt) v = Math.round(net * vat.rate); if (vat.mode === 'INCLUSIVE' && !exempt) inc = net - Math.round(net / (1 + vat.rate));
  const due = net + v; return { sub, disc, hmo, vat: v, inc, due, balance: Math.max(due - paid, 0) };
}
export { get, post, put, del, ok, admin, makeUser, makeUserIn, makeTenant, sql, uniq, login };
