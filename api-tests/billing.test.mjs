import test from 'node:test';
import assert from 'node:assert/strict';
import { get, post, put, del, ok, makeUser, makeUserIn, makeTenant, sql, uniq, billingWorld, psql, nodeTotals } from './billing-kit.mjs';

// ---- ports of dev-server/r3-billing.test.js ----
test('totals in whole centavos; cash change; receipts numbered; partial then full payment', async () => {
  const w = await billingWorld(); const id = await w.bill([[w.con, 1], [w.cbc, 1]]);
  const b = await w.get(id); assert.equal(b.subtotal, 750.5); assert.equal(b.due, 750.5); assert.equal(b.status, 'OPEN'); assert.equal(b.discountPending, true);
  assert.equal((await w.pay(id, { method: 'CASH', amount: 1000 })).status, 400);                                  // more than the balance
  assert.equal((await w.pay(id, { method: 'CASH', amount: 300, tendered: 200 })).status, 400);                    // not enough cash
  assert.equal((await w.pay(id, { method: 'CARD', amount: 300 })).status, 400);                                  // reference needed
  assert.equal((await w.pay(id, { method: 'CHEQUE', amount: 300 })).status, 400);
  assert.equal((await w.pay(id, { method: 'CASH', amount: 0 })).status, 400);
  assert.equal((await w.pay(id, { method: 'CASH', amount: 10.005 })).status, 400);
  const p1 = ok(await w.pay(id, { method: 'CASH', amount: 300, tendered: 500 }), 201);
  assert.equal(p1.changeGiven, 200); assert.equal(p1.bill.status, 'PARTIAL'); assert.match(p1.receiptNo, /^OR-\d{4}-\d{6}$/);
  const p2 = ok(await w.pay(id, { method: 'EWALLET', reference: 'GC123' }), 201); assert.equal(p2.bill.status, 'PAID'); assert.equal(p2.bill.balance, 0);
  assert.equal(Number(p2.receiptNo.slice(-6)), Number(p1.receiptNo.slice(-6)) + 1, 'receipt numbers are consecutive');
  assert.deepEqual(p2.bill.receipts.map(r => [r.method, r.amount, r.refunded, r.status]), [['CASH', 300, 0, 'SUCCEEDED'], ['EWALLET', 450.5, 0, 'SUCCEEDED']]);
  assert.equal((await w.pay(id, { method: 'CASH', amount: 1 })).status, 409);
  assert.equal((await post(`/api/bills/${id}/items`, { priceId: w.con }, w.cashier.token)).status, 409);          // closed bill
  assert.equal((await post('/api/billing/prices', { code: 'X', name: 'X', price: 1.005 }, w.boss.token)).status, 400); // 3 decimals refused
  const r = ok(await get(`/api/bills/${id}/receipt`, w.cashier.token)); assert.equal(r.receiptNo, `${p1.receiptNo}, ${p2.receiptNo}`); assert.equal(r.vatMode, 'NONE'); assert.ok(r.note);
  assert.equal(ok(await get('/api/bills?status=PAID', w.cashier.token)).bills.length, 1); assert.equal(ok(await get('/api/bills', w.cashier.token)).bills.length, 1);
});

test('discount on standby: manual needs a different supervisor, logged; rule activates it automatically', async () => {
  const w = await billingWorld(); let id = await w.bill();
  assert.equal(ok(await get('/api/settings/discount-rule', w.cashier.token)).pending, true);
  const url = `/api/bills/${id}/discount`, manual = { percent: 20, reason: 'Senior', idNumber: 'OSCA-1' };
  assert.equal((await post(url, manual, w.cashier.token)).status, 403);                                           // no approval
  assert.equal((await post(url, { ...manual, approverUserId: w.boss.id, approverPassword: 'wrong' }, w.cashier.token)).status, 403);
  assert.equal((await post(url, { percent: 0, reason: 'x', idNumber: 'y', ...w.ap }, w.cashier.token)).status, 400);
  assert.equal((await post(url, { reason: 'x', idNumber: 'y', ...w.ap }, w.cashier.token)).status, 400);         // percent required
  const d = ok(await post(url, { ...manual, ...w.ap }, w.cashier.token)); assert.equal(d.discount.mode, 'MANUAL'); assert.equal(d.discount.approvedBy, w.boss.id); assert.equal(d.discount.idNumber, 'OSCA-1'); assert.equal(d.due, 400);
  assert.equal((await post(url, { percent: 20, reason: 'x', idNumber: 'y', ...w.ap }, w.boss.token)).status, 403);  // a supervisor cannot approve themselves
  assert.equal(ok(await get('/api/cashier/z-report', w.cashier.token)).manualDiscountsNeedReview, 1);
  assert.equal((await put('/api/settings/discount-rule', { percent: 20, appliesTo: ['SENIOR', 'PWD'], vatExempt: true }, w.cashier.token)).status, 403);
  assert.equal((await put('/api/settings/discount-rule', { percent: 20, appliesTo: ['BOGUS'] }, w.boss.token)).status, 400);
  assert.equal((await put('/api/settings/discount-rule', { percent: 20, appliesTo: [] }, w.boss.token)).status, 400);
  assert.equal((await put('/api/settings/discount-rule', { percent: 120, appliesTo: ['SENIOR'] }, w.boss.token)).status, 400);
  assert.equal((await put('/api/settings/discount-rule', { percent: 20, appliesTo: ['SENIOR'], combineWithHmo: 'LATER' }, w.boss.token)).status, 400);
  const rule = ok(await put('/api/settings/discount-rule', { percent: 20, appliesTo: ['SENIOR', 'PWD'], vatExempt: true }, w.boss.token)); assert.equal(rule.version, 1); assert.equal(rule.combineWithHmo, 'AFTER');
  assert.equal(ok(await put('/api/settings/discount-rule', { percent: 20, appliesTo: ['SENIOR', 'PWD'], vatExempt: true }, w.boss.token)).version, 2);
  assert.equal(ok(await get('/api/settings/discount-rule', w.cashier.token)).pending, false);
  const t = await w.ticket('SENIOR', 'Lola'); id = ok(await post('/api/bills', { ticketId: t }, w.cashier.token), 201).id; ok(await post(`/api/bills/${id}/items`, { priceId: w.con }, w.cashier.token));
  assert.equal((await post(`/api/bills/${id}/discount`, {}, w.cashier.token)).status, 400);                      // ID number required
  const r = ok(await post(`/api/bills/${id}/discount`, { idNumber: 'OSCA-9' }, w.cashier.token)); assert.equal(r.discount.mode, 'RULE'); assert.equal(r.discount.ruleVersion, 2); assert.equal(r.due, 400); assert.equal(r.discountPending, false);
  assert.equal((await post('/api/bills', { ticketId: t }, w.cashier.token)).status, 409);                         // one bill per ticket
  assert.equal(ok(await del(`/api/bills/${id}/discount`, w.cashier.token)).due, 500);
  const plain = await w.bill(); assert.equal((await post(`/api/bills/${plain}/discount`, { idNumber: '1' }, w.cashier.token)).status, 400);   // regular patient: the rule does not apply
});

test('HMO/LOA before or after discount, VAT modes, exempt', async () => {
  const w = await billingWorld(); const id = await w.bill([[w.con, 2]]);                                          // 1000
  const hmo = c => ({ company: 'Maxicare', loaNumber: 'L1', validUntil: '2027-01-01', coverage: c });
  assert.equal((await post(`/api/bills/${id}/hmo`, { ...hmo(300), validUntil: '2020-01-01' }, w.cashier.token)).status, 400);       // expired
  assert.equal((await post(`/api/bills/${id}/hmo`, { ...hmo(300), validUntil: 'soon' }, w.cashier.token)).status, 400);
  assert.equal((await post(`/api/bills/${id}/hmo`, { ...hmo(300.123) }, w.cashier.token)).status, 400);
  assert.equal((await post(`/api/bills/${id}/hmo`, { company: 'M' }, w.cashier.token)).status, 400);
  const h = ok(await post(`/api/bills/${id}/hmo`, hmo(300), w.cashier.token)); assert.equal(h.hmo_covered, 300); assert.equal(h.due, 700); assert.equal(h.hmo.coverageCents, 30000); assert.equal(h.hmo.loaNumber, 'L1');
  ok(await post(`/api/bills/${id}/discount`, { percent: 10, reason: 'Senior', idNumber: '1', ...w.ap }, w.cashier.token)); assert.equal((await w.get(id)).due, 630);   // 10% of the patient share (AFTER)
  ok(await put('/api/settings/vat', { mode: 'EXCLUSIVE', rate: 0.12 }, w.boss.token)); const e = await w.get(id); assert.equal(e.vat, 75.6); assert.equal(e.due, 705.6);
  ok(await put('/api/settings/vat', { mode: 'INCLUSIVE', rate: 0.12 }, w.boss.token)); const i = await w.get(id); assert.equal(i.due, 630); assert.equal(i.vat_included, 67.5);
  ok(await put('/api/settings/discount-rule', { percent: 10, appliesTo: ['SENIOR'], combineWithHmo: 'BEFORE', vatExempt: true }, w.boss.token));
  const t = await w.ticket('SENIOR'); const id2 = ok(await post('/api/bills', { ticketId: t }, w.cashier.token), 201).id; ok(await post(`/api/bills/${id2}/items`, { priceId: w.con, qty: 2 }, w.cashier.token));
  ok(await post(`/api/bills/${id2}/hmo`, { ...hmo(300), loaNumber: 'L2' }, w.cashier.token)); ok(await put('/api/settings/vat', { mode: 'EXCLUSIVE' }, w.boss.token));
  const r = ok(await post(`/api/bills/${id2}/discount`, { idNumber: '2' }, w.cashier.token)); assert.equal(r.discount_amount, 100); assert.equal(r.due, 600); assert.equal(r.vat, 0);   // BEFORE: 1000-100=900, HMO 300 -> 600; exempt from VAT
  assert.equal((await put('/api/settings/vat', { mode: 'WEIRD' }, w.boss.token)).status, 400); assert.equal((await put('/api/settings/vat', { mode: 'EXCLUSIVE', rate: 1 }, w.boss.token)).status, 400);
  const lastDay = new Date().toISOString().slice(0, 10);
  assert.equal((await post(`/api/bills/${id2}/hmo`, { ...hmo(100), validUntil: lastDay }, w.cashier.token)).status, 200, 'an LOA is valid through the whole of its last day');
});

test('refunds and voids need a supervisor; z-report nets them', async () => {
  const w = await (await billingWorld()).second(); const id = await w.bill(); ok(await w.pay(id, { method: 'CASH', tendered: 500 }), 201);
  const pid = (await w.get(id)).receipts[0].id;
  assert.equal((await post(`/api/bills/${id}/void`, { reason: 'x', ...w.ap }, w.cashier.token)).status, 409);                       // refund first
  assert.equal((await post(`/api/payments/${pid}/refund`, { amount: 100, reason: 'overcharge' }, w.cashier.token)).status, 403);
  assert.equal((await post(`/api/payments/${pid}/refund`, { amount: 600, reason: 'x', ...w.ap }, w.cashier.token)).status, 400);
  assert.equal((await post(`/api/payments/${pid}/refund`, { amount: 100 }, w.cashier.token)).status, 400);                         // reason required
  const r1 = ok(await post(`/api/payments/${pid}/refund`, { amount: 100, reason: 'overcharge', ...w.ap }, w.cashier.token)); assert.equal(r1.status, 'PARTIAL_REFUND'); assert.equal(r1.refunded, 100);
  assert.equal((await w.get(id)).status, 'PARTIAL'); assert.equal((await w.get(id)).paid, 400); assert.equal((await w.get(id)).receipts[0].status, 'PARTIAL_REFUND');
  assert.equal(ok(await post(`/api/payments/${pid}/refund`, { amount: 400, reason: 'cancelled', ...w.ap2 }, w.cashier.token)).status, 'REFUNDED');
  const after = await w.get(id); assert.equal(after.status, 'REFUNDED'); assert.equal(after.paid, 0); assert.equal(after.balance, 500); assert.equal(after.receipts.length, 1, 'refunds are not receipts');
  const z = ok(await get('/api/cashier/z-report', w.cashier.token)); assert.equal(z.byMethod.CASH.net, 0); assert.equal(z.byMethod.CASH.amount, 500); assert.equal(z.byMethod.CASH.refunded, 500); assert.equal(z.byMethod.CASH.count, 1); assert.equal(z.net, 0);
  assert.equal(ok(await post(`/api/bills/${id}/void`, { reason: 'wrong patient', ...w.ap }, w.cashier.token)).status, 'VOID');
  assert.equal((await post(`/api/bills/${id}/void`, { reason: 'again', ...w.ap }, w.cashier.token)).status, 409);
  assert.equal((await w.pay(id, { method: 'CASH' })).status, 409); assert.equal((await w.get(id)).voidReason, 'wrong patient');
  // the ledger is rows: the payment, two refund rows with their approvers
  const rows = psql(`SELECT CASE WHEN RefundOfPaymentId IS NULL THEN 'P' ELSE 'R' END, AmountCentavos, ISNULL(CAST(ApprovedBy AS VARCHAR(12)),'-'), LEFT(ReceiptNo,2) FROM bill.Payment WHERE BillId = ${id} ORDER BY PaymentId`).split(/\r?\n/).map(s => s.trim().split(/\s+/));
  assert.deepEqual(rows, [['P', '50000', '-', 'OR'], ['R', '10000', String(w.boss.id), 'RF'], ['R', '40000', String(w.boss2.id), 'RF']]);
  const audit = ok(await get('/api/audit?limit=500', w.boss.token)).events;
  for (const a of ['price.create', 'bill.create', 'bill.item', 'payment.take', 'payment.refund', 'bill.void']) assert.ok(audit.some(e => e.action === a), `audit has ${a}`);
  assert.ok(audit.some(e => e.action === 'payment.refund' && JSON.parse(e.detail).approvedBy === w.boss.id));
});

test('manual discount is audited with its approver; supervisor errors reveal nothing about the approver id', async () => {
  const w = await billingWorld(); const id = await w.bill(); const url = `/api/bills/${id}/discount`, body = { percent: 10, reason: 'Senior', idNumber: 'A1' };
  const wrongPw = await post(url, { ...body, approverUserId: w.boss.id, approverPassword: 'nope-nope' }, w.cashier.token);
  const noSuchUser = await post(url, { ...body, approverUserId: 99999999, approverPassword: 'nope-nope' }, w.cashier.token);
  const notAdmin = await post(url, { ...body, approverUserId: w.cashier.id, approverPassword: w.cashier.password }, w.cashier.token);
  const otherOrg = await makeUserIn(makeTenant(), 'CLINIC_ADMIN'); const foreign = await post(url, { ...body, approverUserId: otherOrg.id, approverPassword: otherOrg.password }, w.cashier.token);
  for (const r of [wrongPw, noSuchUser, notAdmin, foreign]) { assert.equal(r.status, 403); assert.equal(r.text, wrongPw.text); }
  ok(await post(url, { ...body, ...w.ap }, w.cashier.token));
  const ev = ok(await get('/api/audit?limit=500', w.boss.token)).events.find(e => e.action === 'bill.discount'); assert.equal(JSON.parse(ev.detail).approvedBy, w.boss.id);
});

test('supervisor approval cannot be used to guess a password: 5 failures lock the cashier out for a while', async () => {
  const w = await billingWorld(); const id = await w.bill(); const url = `/api/bills/${id}/discount`, body = { percent: 10, reason: 'x', idNumber: 'A1' };
  for (let i = 0; i < 5; i++) assert.equal((await post(url, { ...body, approverUserId: w.boss.id, approverPassword: 'guess' + i }, w.cashier.token)).status, 403);
  assert.equal((await post(url, { ...body, ...w.ap }, w.cashier.token)).status, 429);
  const other = await makeUserIn(w.tenant, 'CASHIER'); assert.equal((await post(url, { ...body, ...w.ap }, other.token)).status, 200, 'another cashier is not affected');
});

// ---- money: a table of cases against the dev server's own formula ----
test('money matches the dev server to the centavo: discount before/after HMO, VAT none/inclusive/exclusive, exempt, rounding', async () => {
  const manual = await billingWorld({ prices: false });
  const cases = [
    { items: [[500, 2]], pct: 10, hmo: 300 }, { items: [[99.99, 3]], pct: 15, hmo: 0 }, { items: [[0.05, 1]], pct: 50, hmo: 0 }, { items: [[0.15, 1]], pct: 50, hmo: 0 }, { items: [[1234.56, 1], [0.01, 7]], pct: 12.5, hmo: 100.55 },
    { items: [[250.5, 3]], pct: 100, hmo: 0 }, { items: [[80, 1]], pct: 20, hmo: 500 }, { items: [[33.33, 3]], pct: 7.5, hmo: 10 }, { items: [[19.99, 1]], pct: 33.33, hmo: 0 }, { items: [[1000, 1]], pct: 0.01, hmo: 0 },
  ];
  const vats = [{ mode: 'NONE', rate: 0.12 }, { mode: 'EXCLUSIVE', rate: 0.12 }, { mode: 'INCLUSIVE', rate: 0.12 }, { mode: 'EXCLUSIVE', rate: 0.075 }, { mode: 'INCLUSIVE', rate: 0.05 }];
  let n = 0;
  for (const vat of vats) {
    ok(await put('/api/settings/vat', vat, manual.boss.token));
    for (const c of cases) {
      const prices = []; for (const [p] of c.items) prices.push(await manual.price('P' + (++n), p));
      const id = await manual.bill(c.items.map(([, q], i) => [prices[i], q]));
      if (c.hmo) ok(await post(`/api/bills/${id}/hmo`, { company: 'H', loaNumber: 'L', validUntil: '2099-01-01', coverage: c.hmo }, manual.cashier.token));
      ok(await post(`/api/bills/${id}/discount`, { percent: c.pct, reason: 'case', idNumber: 'I', ...manual.ap }, manual.cashier.token));
      const got = await manual.get(id); const exp = nodeTotals({ items: c.items.map(([p, q]) => ({ cents: Math.round(p * 100), qty: q })), rule: { percent: c.pct, combineWithHmo: 'AFTER' }, hmoCap: Math.round(c.hmo * 100), vat });
      assert.deepEqual([got.subtotal, got.discount_amount, got.hmo_covered, got.vat, got.vat_included, got.due, got.balance].map(x => Math.round(x * 100)),
        [exp.sub, exp.disc, exp.hmo, exp.vat, exp.inc, exp.due, exp.balance], `manual ${JSON.stringify(c)} vat ${JSON.stringify(vat)}`);
    }
  }
  // fixed expectations straight from the dev server's tests
  const id = await manual.bill([[await manual.price('K1', 500), 2]]); ok(await put('/api/settings/vat', { mode: 'EXCLUSIVE', rate: 0.12 }, manual.boss.token));
  ok(await post(`/api/bills/${id}/hmo`, { company: 'H', loaNumber: 'L', validUntil: '2099-01-01', coverage: 300 }, manual.cashier.token)); ok(await post(`/api/bills/${id}/discount`, { percent: 10, reason: 'r', idNumber: 'I', ...manual.ap }, manual.cashier.token));
  const k = await manual.get(id); assert.deepEqual([k.vat, k.due, k.discount_amount], [75.6, 705.6, 70]);

  // rule mode: BEFORE / AFTER, VAT exempt or not
  const rw = await billingWorld({ prices: false }); const rp = await rw.price('R1', 1000); const rcases = [];
  for (const combineWithHmo of ['AFTER', 'BEFORE']) for (const vatExempt of [false, true]) for (const hmo of [0, 300, 5000]) for (const vat of [{ mode: 'NONE', rate: 0.12 }, { mode: 'EXCLUSIVE', rate: 0.12 }, { mode: 'INCLUSIVE', rate: 0.12 }]) rcases.push({ combineWithHmo, vatExempt, hmo, vat });
  let lastRule = ''; ok(await put('/api/settings/discount-rule', { percent: 10, appliesTo: ['SENIOR'] }, rw.boss.token));
  for (const c of rcases) {
    const key = c.combineWithHmo + c.vatExempt; if (key !== lastRule) { ok(await put('/api/settings/discount-rule', { percent: 10, appliesTo: ['SENIOR'], combineWithHmo: c.combineWithHmo, vatExempt: c.vatExempt }, rw.boss.token)); lastRule = key; }
    ok(await put('/api/settings/vat', c.vat, rw.boss.token));
    const t = await rw.ticket('SENIOR'); const id = ok(await post('/api/bills', { ticketId: t }, rw.cashier.token), 201).id; ok(await post(`/api/bills/${id}/items`, { priceId: rp, qty: 2 }, rw.cashier.token));
    if (c.hmo) ok(await post(`/api/bills/${id}/hmo`, { company: 'H', loaNumber: 'L', validUntil: '2099-01-01', coverage: c.hmo }, rw.cashier.token));
    ok(await post(`/api/bills/${id}/discount`, { idNumber: 'Z' }, rw.cashier.token));
    const got = await rw.get(id); const exp = nodeTotals({ items: [{ cents: 100000, qty: 2 }], rule: { percent: 10, combineWithHmo: c.combineWithHmo, vatExempt: c.vatExempt }, hmoCap: c.hmo * 100, vat: c.vat });
    assert.deepEqual([got.subtotal, got.discount_amount, got.hmo_covered, got.vat, got.vat_included, got.due].map(x => Math.round(x * 100)), [exp.sub, exp.disc, exp.hmo, exp.vat, exp.inc, exp.due], JSON.stringify(c));
  }
});

test('the VAT in force at the first payment stays with the bill (a later setting change cannot reopen a paid bill)', async () => {
  const w = await billingWorld(); ok(await put('/api/settings/vat', { mode: 'EXCLUSIVE', rate: 0.12 }, w.boss.token));
  const id = await w.bill([[w.con, 1]]); assert.equal((await w.get(id)).due, 560);
  ok(await w.pay(id, { method: 'CASH', amount: 100 }), 201);
  ok(await put('/api/settings/vat', { mode: 'NONE' }, w.boss.token)); const b = await w.get(id); assert.equal(b.due, 560); assert.equal(b.balance, 460);
  const p = ok(await w.pay(id, { method: 'CASH' }), 201); assert.equal(p.bill.status, 'PAID'); assert.equal(p.bill.paid, 560);
  ok(await put('/api/settings/vat', { mode: 'INCLUSIVE', rate: 0.5 }, w.boss.token)); const after = await w.get(id); assert.equal(after.status, 'PAID'); assert.equal(after.balance, 0); assert.equal(ok(await get(`/api/bills/${id}/receipt`, w.cashier.token)).vatMode, 'EXCLUSIVE');
});

// ---- concurrency ----
test('20 simultaneous payments on 20 bills: every receipt number is distinct and none is skipped', async () => {
  const w = await billingWorld(); const ids = []; for (let i = 0; i < 20; i++) ids.push(await w.bill([[w.con, 1]]));
  const rs = await Promise.all(ids.map(id => w.pay(id, { method: 'CASH', tendered: 500 })));
  for (const r of rs) assert.equal(r.status, 201, r.text);
  const nos = rs.map(r => Number(r.body.receiptNo.slice(-6))).sort((a, b) => a - b);
  assert.equal(new Set(nos).size, 20); assert.equal(nos[19] - nos[0], 19, 'gap-free: ' + nos.join(','));
});

test('receipt numbers never collide between organisations paying at the same moment', async () => {
  const a = await billingWorld(), b = await billingWorld(); const ia = [], ib = [];
  for (let i = 0; i < 10; i++) { ia.push(await a.bill([[a.con, 1]])); ib.push(await b.bill([[b.con, 1]])); }
  const rs = await Promise.all([...ia.map(id => a.pay(id, { method: 'CASH' })), ...ib.map(id => b.pay(id, { method: 'CASH' }))]);
  for (const r of rs) assert.equal(r.status, 201, r.text); const nos = rs.map(r => r.body.receiptNo); assert.equal(new Set(nos).size, 20);
  assert.equal(psql(`SELECT COUNT(*) FROM bill.Payment WHERE ReceiptNo IN (${nos.map(n => `'${n}'`).join(',')})`), '20');
});

test('the dev staff token can run the cash desk too (no user row behind it)', async () => {
  const h = { 'x-staff-token': process.env.STAFF_TOKEN }; const code = 'DV' + uniq().toUpperCase().slice(-6);
  const pr = ok(await (await import('./lib.mjs')).call('POST', '/api/billing/prices', { code, name: 'Dev item', price: 100 }, undefined, h), 201);
  const { call } = await import('./lib.mjs'); const b = ok(await call('POST', '/api/bills', { patientName: 'Dev' }, undefined, h), 201); ok(await call('POST', `/api/bills/${b.id}/items`, { priceId: pr.id }, undefined, h));
  const p = ok(await call('POST', `/api/bills/${b.id}/pay`, { method: 'CASH' }, undefined, h), 201); assert.equal(p.bill.status, 'PAID'); assert.equal(ok(await call('GET', '/api/cashier/z-report', undefined, undefined, h)).byMethod.CASH.count >= 1, true);
});

test('two simultaneous full payments of one bill: exactly one succeeds', async () => {
  const w = await billingWorld(); for (let round = 0; round < 3; round++) {
    const id = await w.bill([[w.con, 1]]); const rs = await Promise.all([1, 2, 3, 4].map(() => w.pay(id, { method: 'CASH', tendered: 500 })));
    assert.deepEqual(rs.map(r => r.status).sort(), [201, 409, 409, 409]); const b = await w.get(id); assert.equal(b.paid, 500); assert.equal(b.receipts.length, 1);
  }
});

test('simultaneous partial payments cannot overpay: the balance is re-read under a lock', async () => {
  const w = await billingWorld(); const id = await w.bill([[w.con, 1]]);                                           // 500
  const rs = await Promise.all(Array.from({ length: 8 }, () => w.pay(id, { method: 'CASH', amount: 200, tendered: 200 })));
  assert.equal(rs.filter(r => r.status === 201).length, 2, 'only 200 + 200 fit, the third would be 600'); const b = await w.get(id);
  assert.equal(b.paid, 400); assert.equal(b.status, 'PARTIAL');
});

test('simultaneous refunds of one payment cannot refund more than was paid', async () => {
  const w = await billingWorld(); const id = await w.bill([[w.con, 1]]); ok(await w.pay(id, { method: 'CASH', tendered: 500 }), 201); const pid = (await w.get(id)).receipts[0].id;
  const rs = await Promise.all(Array.from({ length: 6 }, () => post(`/api/payments/${pid}/refund`, { amount: 100, reason: 'race', ...w.ap }, w.cashier.token)));
  assert.equal(rs.filter(r => r.status === 200).length, 5, rs.map(r => r.status).join()); assert.equal(rs.filter(r => r.status === 400).length, 1);
  const b = await w.get(id); assert.equal(b.paid, 0); assert.equal(b.receipts[0].refunded, 500);
});

test('two simultaneous bills for one ticket: exactly one is created', async () => {
  const w = await billingWorld(); const t = await w.ticket();
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => post('/api/bills', { ticketId: t }, w.cashier.token)));
  assert.deepEqual(rs.map(r => r.status).sort(), [201, 409, 409, 409, 409]);
  const live = rs.find(r => r.status === 201).body; ok(await post(`/api/bills/${live.id}/void`, { reason: 'redo', ...w.ap }, w.cashier.token));
  assert.equal((await post('/api/bills', { ticketId: t }, w.cashier.token)).status, 201, 'a voided bill frees the ticket');
});

// ---- roles, validation, isolation ----
test('role gating: anonymous 401, wrong role 403, on every route', async () => {
  const w = await billingWorld(); const id = await w.bill([[w.con, 1]]); ok(await w.pay(id, { method: 'CASH' }), 201); const pid = (await w.get(id)).receipts[0].id;
  const nurse = await makeUserIn(w.tenant, 'NURSE'); const pat = await (await import('./lib.mjs')).makePatient();
  const routes = [['GET', '/api/billing/prices'], ['POST', '/api/billing/prices', { code: 'Z', name: 'Z', price: 1 }], ['PUT', '/api/settings/discount-rule', { percent: 10, appliesTo: ['SENIOR'] }], ['GET', '/api/settings/discount-rule'],
    ['PUT', '/api/settings/vat', { mode: 'NONE' }], ['POST', '/api/bills', {}], ['GET', `/api/bills/${id}`], ['GET', '/api/bills'], ['POST', `/api/bills/${id}/items`, { priceId: w.con }], ['POST', `/api/bills/${id}/hmo`, {}], ['POST', `/api/bills/${id}/discount`, {}],
    ['DELETE', `/api/bills/${id}/discount`], ['POST', `/api/bills/${id}/pay`, {}], ['POST', `/api/bills/${id}/void`, {}], ['POST', `/api/payments/${pid}/refund`, {}], ['GET', `/api/bills/${id}/receipt`], ['GET', '/api/cashier/z-report']];
  const call = (m, p, b, t) => fetch(process.env.API_URL + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }).then(r => r.status);
  for (const [m, p, b] of routes) {
    assert.equal(await call(m, p, b, null), 401, `${m} ${p} anonymous`); assert.equal(await call(m, p, b, nurse.token), 403, `${m} ${p} nurse`); assert.equal(await call(m, p, b, pat.token), 403, `${m} ${p} patient`);
  }
  const adminOnly = routes.filter(([m, p]) => (m === 'POST' && p === '/api/billing/prices') || p === '/api/settings/vat' || (m === 'PUT' && p === '/api/settings/discount-rule'));
  for (const [m, p, b] of adminOnly) assert.equal(await call(m, p, b, w.cashier.token), 403, `${m} ${p} cashier`);
  const doc = await makeUserIn(w.tenant, 'DOCTOR'); assert.equal(await call('GET', `/api/bills/${id}`, undefined, doc.token), 200, 'doctors may read bills');
  assert.equal(await call('POST', `/api/bills/${id}/pay`, { method: 'CASH' }, doc.token), 403, 'doctors cannot take payment'); assert.equal(await call('GET', '/api/cashier/z-report', undefined, doc.token), 403);
});

test('a secretary may bill only with the billing permission', async () => {
  const w = await billingWorld(); const sec = await makeUserIn(w.tenant, 'SECRETARY'); const dUser = await makeUserIn(w.tenant, 'DOCTOR');
  const doc = ok(await post('/api/providers', { name: 'Dr B', prcNo: String(100000 + Math.floor(Math.random() * 800000)), userId: dUser.id }, w.boss.token), 201);
  assert.equal((await get('/api/billing/prices', sec.token)).status, 403); assert.equal((await post('/api/bills', {}, sec.token)).status, 403); assert.equal((await post('/api/bills', { providerId: doc.id }, sec.token)).status, 403);
  ok(await post('/api/assignments', { secretaryUserId: sec.id, providerId: doc.id, permissions: { book: true, billing: false } }, w.boss.token), 201);
  assert.equal((await post('/api/bills', { providerId: doc.id }, sec.token)).status, 403);
  ok(await post('/api/assignments', { secretaryUserId: sec.id, providerId: doc.id, permissions: { book: true, billing: true } }, w.boss.token), 201);
  const b = ok(await post('/api/bills', { providerId: doc.id, patientName: 'X' }, sec.token), 201); ok(await post(`/api/bills/${b.id}/items`, { priceId: w.con }, sec.token)); assert.equal(ok(await get('/api/billing/prices', sec.token)).prices.length, 2);
  assert.equal((await post(`/api/bills/${b.id}/pay`, { method: 'CASH' }, sec.token)).status, 403, 'billing permission is not cash handling');
  const other = ok(await post('/api/providers', { name: 'Dr C', prcNo: String(100000 + Math.floor(Math.random() * 800000)) }, w.boss.token), 201);
  assert.equal((await post('/api/bills', { providerId: other.id }, sec.token)).status, 403, 'permission is per doctor');
});

test('validation: prices, items, quantities, ids', async () => {
  const w = await billingWorld(); const id = await w.bill([[w.con, 1]]);
  for (const bad of [{ name: 'N', price: 1 }, { code: 'C', price: 1 }, { code: 'C', name: 'N' }, { code: 'C', name: 'N', price: -1 }, { code: 'C', name: 'N', price: 1.001 }, { code: 'C'.repeat(21), name: 'N', price: 1 }, { code: 'C', name: 'N'.repeat(121), price: 1 }])
    assert.equal((await post('/api/billing/prices', bad, w.boss.token)).status, 400, JSON.stringify(bad).slice(0, 60));
  assert.equal((await post('/api/billing/prices', { code: 'CON', name: 'dup', price: 1 }, w.boss.token)).status, 409);
  const dup = await Promise.all([1, 2, 3, 4].map(() => post('/api/billing/prices', { code: 'RACE', name: 'r', price: 1 }, w.boss.token))); assert.deepEqual(dup.map(r => r.status).sort(), [201, 409, 409, 409]);
  const free = ok(await post('/api/billing/prices', { code: 'FREE', name: 'Free item', price: 0 }, w.boss.token), 201); assert.equal(free.price, 0);
  for (const q of [0, 100, -1, 2.5]) assert.equal((await post(`/api/bills/${id}/items`, { priceId: w.con, qty: q }, w.cashier.token)).status, 400, 'qty ' + q);
  assert.equal((await post(`/api/bills/${id}/items`, { priceId: 987654 }, w.cashier.token)).status, 404); assert.equal((await post(`/api/bills/${id}/items`, {}, w.cashier.token)).status, 404);
  for (const bad of ['abc', '0', '99999999']) assert.equal((await get(`/api/bills/${bad}`, w.cashier.token)).status, 404);
  assert.equal((await post('/api/bills', { ticketId: 'x1' }, w.cashier.token)).status, 400); assert.equal((await post('/api/bills', { ticketId: 99999999 }, w.cashier.token)).status, 404); assert.equal((await post('/api/bills', { patientId: 99999999 }, w.cashier.token)).status, 404);
  assert.equal((await post('/api/bills', { patientName: 'N'.repeat(121) }, w.cashier.token)).status, 400);
  const empty = ok(await post('/api/bills', {}, w.cashier.token), 201); assert.equal((await w.pay(empty.id, { method: 'CASH' })).status, 400, 'no items');
  const noName = ok(await post('/api/bills', { ticketId: await w.ticket('NONE', 'Walk In') }, w.cashier.token), 201); assert.equal(noName.patientName, 'Walk In'); assert.equal(typeof noName.ticketId, 'number');
  assert.equal((await post(`/api/payments/abc/refund`, { amount: 1, reason: 'r', ...w.ap }, w.cashier.token)).status, 404);
  assert.equal((await get('/api/cashier/z-report?date=yesterday', w.cashier.token)).status, 400);
  assert.equal(ok(await get('/api/cashier/z-report?date=2001-01-01', w.cashier.token)).net, 0);
});

test('organisation B cannot see or touch organisation A\'s bills, payments, prices, tickets or settings', async () => {
  const a = await billingWorld(); const b = await billingWorld({ prices: false });
  const id = await a.bill([[a.con, 1]]); ok(await a.pay(id, { method: 'CASH' }), 201); const pid = (await a.get(id)).receipts[0].id; const tk = await a.ticket();
  assert.equal((await get(`/api/bills/${id}`, b.cashier.token)).status, 404); assert.equal((await get(`/api/bills/${id}/receipt`, b.cashier.token)).status, 404);
  assert.equal((await post(`/api/bills/${id}/items`, { priceId: a.con }, b.cashier.token)).status, 404); assert.equal((await post(`/api/bills/${id}/void`, { reason: 'x', ...b.ap }, b.cashier.token)).status, 404);
  assert.equal((await post(`/api/payments/${pid}/refund`, { amount: 1, reason: 'x', ...b.ap }, b.cashier.token)).status, 404);
  assert.equal(ok(await get('/api/bills', b.cashier.token)).bills.length, 0); assert.equal(ok(await get('/api/billing/prices', b.cashier.token)).prices.length, 0);
  assert.equal((await post('/api/bills', { ticketId: tk }, b.cashier.token)).status, 404, 'a ticket of another organisation');
  const bid = await b.bill([[await b.price('CON', 10), 1]]); assert.equal((await post(`/api/bills/${bid}/items`, { priceId: a.con }, b.cashier.token)).status, 404, 'a price of another organisation');
  ok(await put('/api/settings/vat', { mode: 'EXCLUSIVE' }, a.boss.token)); assert.equal((await b.get(bid)).vat, 0, 'B is unaffected by A\'s VAT');
  ok(await put('/api/settings/discount-rule', { percent: 10, appliesTo: ['SENIOR'] }, a.boss.token)); assert.equal(ok(await get('/api/settings/discount-rule', b.cashier.token)).pending, true);
  assert.equal(ok(await get('/api/cashier/z-report', b.cashier.token)).net, 0);
  assert.equal(psql(`SELECT COUNT(*) FROM bill.Payment WHERE TenantId = ${b.tenant}`), '0');
  // the database refuses too: a session scoped to B sees none of A's ledger and cannot write into it
  assert.equal(sql(`EXEC sp_set_session_context N'TenantId', ${b.tenant}; SELECT COUNT(*) FROM bill.Bill WHERE TenantId = ${a.tenant}`), '0');
  assert.throws(() => sql(`EXEC sp_set_session_context N'TenantId', ${b.tenant}; INSERT bill.Payment (TenantId, BillId, Method, AmountCentavos, ReceiptNo, CashierId) VALUES (${a.tenant}, ${id}, 'CASH', 100, 'OR-HACK-1', 1)`));
});

test('bills and payments are never deleted: the API has no delete route and the ledger only grows', async () => {
  const w = await billingWorld(); const id = await w.bill([[w.con, 1]]);
  assert.ok([404, 405].includes((await del(`/api/bills/${id}`, w.boss.token)).status)); ok(await w.pay(id, { method: 'CASH' }), 201); const pid = (await w.get(id)).receipts[0].id;
  assert.ok([404, 405].includes((await del(`/api/payments/${pid}`, w.boss.token)).status));
  assert.equal(psql(`SELECT COUNT(*) FROM bill.Payment WHERE BillId = ${id}`), '1');
});
