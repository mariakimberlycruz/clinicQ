const test = require('node:test'); const assert = require('node:assert'); const { boot } = require('./testkit');
async function world() {
  const k = await boot(); const a = k.api; const cashier = await k.mkUser('CASHIER', 'Cash', 'cash@x.ph'); const sup = await k.mkUser('CLINIC_ADMIN', 'Boss', 'boss@x.ph'); const sup2 = await k.mkUser('CLINIC_ADMIN', 'Boss2', 'boss2@x.ph');
  const price = async (code, p) => (await a.post('/api/billing/prices', { code, name: code, price: p }, sup.token)).b.id; const con = await price('CON', 500); const cbc = await price('CBC', 250.5);
  const bill = async (items = [[con, 1]], extra = {}) => { const b = (await a.post('/api/bills', { patientName: 'Ana', ...extra }, cashier.token)).b; for (const [id, q] of items) await a.post(`/api/bills/${b.id}/items`, { priceId: id, qty: q }, cashier.token); return b.id; };
  const ap = { approverUserId: sup.id, approverPassword: 'Passw0rd!x' };
  return { k, a, cashier, sup, sup2, con, cbc, bill, ap };
}
test('totals in whole centavos; cash change; receipts numbered; partial then full payment', async () => {
  const w = await world(); const id = await w.bill([[w.con, 1], [w.cbc, 1]]); const b = (await w.a.get(`/api/bills/${id}`, w.cashier.token)).b; assert.equal(b.subtotal, 750.5); assert.equal(b.due, 750.5);
  assert.equal((await w.a.post(`/api/bills/${id}/pay`, { method: 'CASH', amount: 1000 }, w.cashier.token)).s, 400);                    // more than balance
  assert.equal((await w.a.post(`/api/bills/${id}/pay`, { method: 'CASH', amount: 300, tendered: 200 }, w.cashier.token)).s, 400);       // not enough cash
  assert.equal((await w.a.post(`/api/bills/${id}/pay`, { method: 'CARD', amount: 300 }, w.cashier.token)).s, 400);                      // reference needed
  const p1 = await w.a.post(`/api/bills/${id}/pay`, { method: 'CASH', amount: 300, tendered: 500 }, w.cashier.token); assert.equal(p1.b.changeGiven, 200); assert.equal(p1.b.bill.status, 'PARTIAL'); assert.match(p1.b.receiptNo, /^OR-2026-000001$/);
  const p2 = await w.a.post(`/api/bills/${id}/pay`, { method: 'EWALLET', reference: 'GC123' }, w.cashier.token); assert.equal(p2.b.bill.status, 'PAID'); assert.equal(p2.b.bill.balance, 0); assert.match(p2.b.receiptNo, /000002$/);
  assert.equal((await w.a.post(`/api/bills/${id}/pay`, { method: 'CASH', amount: 1 }, w.cashier.token)).s, 409);
  assert.equal((await w.a.post(`/api/bills/${id}/items`, { priceId: w.con }, w.cashier.token)).s, 409);                                // closed bill
  assert.equal((await w.a.post('/api/billing/prices', { code: 'X', name: 'X', price: 1.005 }, w.sup.token)).s, 400);                    // 3 decimals refused
  w.k.close();
});
test('discount on standby: manual needs a different supervisor, logged; rule activates it automatically', async () => {
  const w = await world(); let id = await w.bill(); assert.equal((await w.a.get('/api/settings/discount-rule', w.cashier.token)).b.pending, true);
  assert.equal((await w.a.post(`/api/bills/${id}/discount`, { percent: 20, reason: 'Senior', idNumber: 'OSCA-1' }, w.cashier.token)).s, 403);               // no approval
  assert.equal((await w.a.post(`/api/bills/${id}/discount`, { percent: 20, reason: 'Senior', idNumber: 'OSCA-1', approverUserId: w.sup.id, approverPassword: 'wrong' }, w.cashier.token)).s, 403);
  const d = await w.a.post(`/api/bills/${id}/discount`, { percent: 20, reason: 'Senior', idNumber: 'OSCA-1', ...w.ap }, w.cashier.token); assert.equal(d.b.discount.mode, 'MANUAL'); assert.equal(d.b.due, 400);
  assert.equal((await w.a.post(`/api/bills/${id}/discount`, { percent: 20, reason: 'x', idNumber: 'y', ...w.ap }, w.sup.token)).s, 403);       // supervisor cannot approve themselves
  assert.equal((await w.a.get('/api/cashier/z-report', w.cashier.token)).b.manualDiscountsNeedReview, 1);
  assert.equal((await w.a.put('/api/settings/discount-rule', { percent: 20, appliesTo: ['SENIOR', 'PWD'], vatExempt: true }, w.cashier.token)).s, 403);
  assert.equal((await w.a.put('/api/settings/discount-rule', { percent: 20, appliesTo: ['BOGUS'] }, w.sup.token)).s, 400);
  assert.equal((await w.a.put('/api/settings/discount-rule', { percent: 20, appliesTo: ['SENIOR', 'PWD'], vatExempt: true }, w.sup.token)).s, 200);
  const t = w.k.engine.issue({ serviceId: 3, priorityClass: 'SENIOR', patientName: 'Lola' }); id = (await w.a.post('/api/bills', { ticketId: t.id }, w.cashier.token)).b.id; await w.a.post(`/api/bills/${id}/items`, { priceId: w.con }, w.cashier.token);
  assert.equal((await w.a.post(`/api/bills/${id}/discount`, {}, w.cashier.token)).s, 400);                                              // ID number required
  const r = await w.a.post(`/api/bills/${id}/discount`, { idNumber: 'OSCA-9' }, w.cashier.token); assert.equal(r.b.discount.mode, 'RULE'); assert.equal(r.b.due, 400);
  assert.equal((await w.a.post('/api/bills', { ticketId: t.id }, w.cashier.token)).s, 409);                                             // one bill per ticket
  w.k.close();
});
test('HMO/LOA before or after discount, VAT modes, exempt', async () => {
  const w = await world(); const id = await w.bill([[w.con, 2]]);                                                                       // 1000
  assert.equal((await w.a.post(`/api/bills/${id}/hmo`, { company: 'Maxicare', loaNumber: 'L1', validUntil: '2020-01-01', coverage: 300 }, w.cashier.token)).s, 400);   // expired
  const h = await w.a.post(`/api/bills/${id}/hmo`, { company: 'Maxicare', loaNumber: 'L1', validUntil: '2027-01-01', coverage: 300 }, w.cashier.token); assert.equal(h.b.hmo_covered, 300); assert.equal(h.b.due, 700);
  await w.a.post(`/api/bills/${id}/discount`, { percent: 10, reason: 'Senior', idNumber: '1', ...w.ap }, w.cashier.token); assert.equal((await w.a.get(`/api/bills/${id}`, w.cashier.token)).b.due, 630);   // 10% of patient share (AFTER)
  await w.a.put('/api/settings/vat', { mode: 'EXCLUSIVE', rate: 0.12 }, w.sup.token); const e = (await w.a.get(`/api/bills/${id}`, w.cashier.token)).b; assert.equal(e.vat, 75.6); assert.equal(e.due, 705.6);
  await w.a.put('/api/settings/vat', { mode: 'INCLUSIVE', rate: 0.12 }, w.sup.token); const i = (await w.a.get(`/api/bills/${id}`, w.cashier.token)).b; assert.equal(i.due, 630); assert.equal(i.vat_included, 67.5);
  await w.a.put('/api/settings/discount-rule', { percent: 10, appliesTo: ['SENIOR'], combineWithHmo: 'BEFORE', vatExempt: true }, w.sup.token);
  const t = w.k.engine.issue({ serviceId: 3, priorityClass: 'SENIOR' }); const id2 = (await w.a.post('/api/bills', { ticketId: t.id }, w.cashier.token)).b.id; await w.a.post(`/api/bills/${id2}/items`, { priceId: w.con, qty: 2 }, w.cashier.token);
  await w.a.post(`/api/bills/${id2}/hmo`, { company: 'M', loaNumber: 'L2', validUntil: '2027-01-01', coverage: 300 }, w.cashier.token); await w.a.put('/api/settings/vat', { mode: 'EXCLUSIVE' }, w.sup.token);
  const r = (await w.a.post(`/api/bills/${id2}/discount`, { idNumber: '2' }, w.cashier.token)).b; assert.equal(r.discount_amount, 100); assert.equal(r.due, 600); assert.equal(r.vat, 0);        // BEFORE: 1000-100=900, HMO 300 -> 600; exempt from VAT
  assert.equal((await w.a.put('/api/settings/vat', { mode: 'WEIRD' }, w.sup.token)).s, 400); w.k.close();
});
test('refunds and voids need a supervisor; z-report nets them', async () => {
  const w = await world(); const id = await w.bill(); const pay = (await w.a.post(`/api/bills/${id}/pay`, { method: 'CASH', tendered: 500 }, w.cashier.token)).b;
  const pid = (await w.a.get(`/api/bills/${id}`, w.cashier.token)).b.receipts[0].id;
  assert.equal((await w.a.post(`/api/bills/${id}/void`, { reason: 'x', ...w.ap }, w.cashier.token)).s, 409);                             // refund first
  assert.equal((await w.a.post(`/api/payments/${pid}/refund`, { amount: 100, reason: 'overcharge' }, w.cashier.token)).s, 403);
  assert.equal((await w.a.post(`/api/payments/${pid}/refund`, { amount: 600, reason: 'x', ...w.ap }, w.cashier.token)).s, 400);
  assert.equal((await w.a.post(`/api/payments/${pid}/refund`, { amount: 100, reason: 'overcharge', ...w.ap }, w.cashier.token)).b.status, 'PARTIAL_REFUND');
  assert.equal((await w.a.post(`/api/payments/${pid}/refund`, { amount: 400, reason: 'cancelled', approverUserId: w.sup2.id, approverPassword: 'Passw0rd!x' }, w.cashier.token)).b.status, 'REFUNDED');
  const z = (await w.a.get('/api/cashier/z-report', w.cashier.token)).b; assert.equal(z.byMethod.CASH.net, 0); assert.equal(z.byMethod.CASH.amount, 500);
  assert.equal((await w.a.post(`/api/bills/${id}/void`, { reason: 'wrong patient', ...w.ap }, w.cashier.token)).b.status, 'VOID');
  assert.ok(w.k.core.db.audit.some(e => e.action === 'payment.refund' && e.detail.approvedBy)); w.k.close();
});
