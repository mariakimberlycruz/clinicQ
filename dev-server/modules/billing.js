'use strict';
// Cashier billing: price list, bills, HMO/LOA, discount rule (on standby until set) with supervisor-approved manual discounts, VAT setting, payments, receipts, refunds, daily report.
// All money is stored as whole centavos; the API speaks pesos with at most 2 decimals.
module.exports = function install(core) {
  const { db, engine, httpErr, ADMIN } = core;
  Object.assign(db, { prices: [], bills: [], payments: [], receiptSeq: 0 });
  db.discountRule = null;                                   // PD-3: not decided yet. Until set, discounts are manual with supervisor approval.
  db.vatRule = { mode: 'NONE', rate: 0.12 };                // PD-3: NONE | INCLUSIVE | EXCLUSIVE
  const CASH = ['CASHIER', ...ADMIN]; const BILLERS = ['CASHIER', 'SECRETARY', 'DOCTOR', ...ADMIN];
  const cents = (x, label = 'Amount') => { const n = Number(x); if (!Number.isFinite(n) || n < 0 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) throw httpErr(400, `${label} must be a number with at most 2 decimals`); return Math.round(n * 100); };
  const peso = c => Math.round(c) / 100;
  const approvalFails = new Map();                           // cashier id -> recent failed approvals: 5 in 5 minutes locks the prompt, so it cannot be used to guess an admin's password
  const sup = (user, body) => {                              // supervisor approval = an admin re-enters their own password
    const now = core.now().getTime(); const f = (approvalFails.get(user.id) || []).filter(t => t > now - 300000); if (f.length >= 5) throw httpErr(429, 'Too many failed approvals. Try again in a few minutes.');
    const a = db.users.find(u => u.id === body.approverUserId && ADMIN.includes(u.role) && u.active);
    const good = core.checkPw(body.approverPassword || '', a ? a.pw : null); if (!a || !body.approverPassword || !good) { f.push(now); approvalFails.set(user.id, f); throw httpErr(403, 'Supervisor approval failed'); } if (a.id === user.id) throw httpErr(403, 'You cannot approve your own action'); return a;
  };

  core.route('GET', '/api/billing/prices', { roles: BILLERS }, () => ({ prices: db.prices }));
  core.route('POST', '/api/billing/prices', { roles: ADMIN }, ({ user, body }) => { core.need(body, ['code', 'name', 'price']); if (db.prices.some(p => p.code === body.code)) throw httpErr(409, 'Code already used'); const p = { id: core.id('PR'), code: body.code, name: body.name, priceCents: cents(body.price, 'Price'), active: true }; db.prices.push(p); core.audit(user, 'price.create', p.id); return [201, { ...p, price: peso(p.priceCents) }]; });
  core.route('PUT', '/api/settings/discount-rule', { roles: ADMIN }, ({ user, body }) => {
    core.need(body, ['percent', 'appliesTo']); if (!(body.percent > 0 && body.percent <= 100)) throw httpErr(400, 'Percent must be above 0 and up to 100'); const valid = Object.keys(engine.cfg.priorityClasses).filter(k => k !== 'NONE');
    if (!Array.isArray(body.appliesTo) || !body.appliesTo.length || body.appliesTo.some(x => !valid.includes(x))) throw httpErr(400, 'appliesTo must list priority classes such as SENIOR, PWD');
    if (!['AFTER', 'BEFORE'].includes(body.combineWithHmo || 'AFTER')) throw httpErr(400, 'combineWithHmo must be AFTER or BEFORE');
    db.discountRule = { percent: +body.percent, appliesTo: body.appliesTo, vatExempt: !!body.vatExempt, combineWithHmo: body.combineWithHmo || 'AFTER', effectiveFrom: body.effectiveFrom || core.nowIso(), version: (db.discountRule?.version || 0) + 1, setBy: user.id };
    core.audit(user, 'settings.discount', null, db.discountRule); return db.discountRule;
  });
  core.route('GET', '/api/settings/discount-rule', { roles: BILLERS }, () => ({ rule: db.discountRule, pending: !db.discountRule }));
  core.route('PUT', '/api/settings/vat', { roles: ADMIN }, ({ user, body }) => { if (!['NONE', 'INCLUSIVE', 'EXCLUSIVE'].includes(body.mode)) throw httpErr(400, 'mode must be NONE, INCLUSIVE or EXCLUSIVE'); const rate = body.rate ?? 0.12; if (!(rate >= 0 && rate < 1)) throw httpErr(400, 'rate must be between 0 and 1'); db.vatRule = { mode: body.mode, rate }; core.audit(user, 'settings.vat', null, db.vatRule); return db.vatRule; });

  function totals(b) {
    const sub = b.items.reduce((s, i) => s + i.priceCents * i.qty, 0); const rule = b.discount; const hmoCap = b.hmo ? b.hmo.coverageCents : 0;
    const pct = rule ? rule.percent / 100 : 0; let disc, hmo, net;
    if (rule && rule.combineWithHmo === 'BEFORE') { disc = Math.round(sub * pct); const after = sub - disc; hmo = Math.min(hmoCap, after); net = after - hmo; }
    else { hmo = Math.min(hmoCap, sub); const share = sub - hmo; disc = Math.round(share * pct); net = share - disc; }
    const exempt = !!(rule && rule.vatExempt); let vat = 0, vatIncluded = 0;
    if (db.vatRule.mode === 'EXCLUSIVE' && !exempt) vat = Math.round(net * db.vatRule.rate); if (db.vatRule.mode === 'INCLUSIVE' && !exempt) vatIncluded = net - Math.round(net / (1 + db.vatRule.rate));
    const due = net + vat; const paid = db.payments.filter(p => p.billId === b.id && p.status !== 'FAILED').reduce((s, p) => s + p.amountCents - p.refundedCents, 0);
    return { subtotalCents: sub, discountCents: disc, hmoCents: hmo, vatCents: vat, vatIncludedCents: vatIncluded, dueCents: due, paidCents: paid, balanceCents: Math.max(due - paid, 0) };
  }
  const view = b => { const t = totals(b); return { ...core.pick(b, ['id', 'ticketId', 'patientId', 'patientName', 'status', 'createdAt', 'discount', 'voidReason']), hmo: b.hmo, items: b.items.map(i => ({ ...i, price: peso(i.priceCents), total: peso(i.priceCents * i.qty) })),
    subtotal: peso(t.subtotalCents), discount_amount: peso(t.discountCents), hmo_covered: peso(t.hmoCents), vat: peso(t.vatCents), vat_included: peso(t.vatIncludedCents), due: peso(t.dueCents), paid: peso(t.paidCents), balance: peso(t.balanceCents), discountPending: !db.discountRule, receipts: db.payments.filter(p => p.billId === b.id).map(p => ({ id: p.id, receiptNo: p.receiptNo, method: p.method, amount: peso(p.amountCents), refunded: peso(p.refundedCents), status: p.status })) }; };
  const refresh = b => { if (['VOID'].includes(b.status)) return; const t = totals(b); b.status = t.paidCents <= 0 ? 'OPEN' : t.balanceCents === 0 ? 'PAID' : 'PARTIAL'; if (t.paidCents === 0 && db.payments.some(p => p.billId === b.id && p.refundedCents > 0)) b.status = 'REFUNDED'; };
  const secBilling = user => user.role !== 'SECRETARY' || db.assignments.some(a => a.secretaryUserId === user.id && a.permissions.billing);
  const getBill = (user, id) => { if (!secBilling(user)) throw httpErr(403, 'You are not allowed to bill for this doctor'); const b = core.find(db.bills.filter(x => x.tenantId === user.tenantId), id, 'Bill'); return b; };
  core.billTotals = totals; core.billView = view; core.refreshBill = refresh;

  core.route('POST', '/api/bills', { roles: BILLERS }, ({ user, body }) => {
    if (user.role === 'SECRETARY' && !(body.providerId ? core.secretaryCan(user, body.providerId, 'billing') : secBilling(user))) throw httpErr(403, 'You are not allowed to bill for this doctor');
    let ticket = null; if (body.ticketId) { ticket = engine.tickets.get(+body.ticketId); if (!ticket) throw httpErr(404, 'Ticket not found'); if (db.bills.some(b => b.ticketId === ticket.id && b.status !== 'VOID')) throw httpErr(409, 'This ticket already has a bill'); }
    const b = { id: core.id('BL'), tenantId: user.tenantId, ticketId: ticket ? ticket.id : null, patientId: body.patientId || (ticket && ticket.patientId) || null, patientName: body.patientName || (ticket && ticket.patientName) || null, priorityClass: ticket ? ticket.priorityClass : 'NONE', items: [], status: 'OPEN', discount: null, hmo: null, createdAt: core.nowIso(), createdBy: user.id };
    db.bills.push(b); core.audit(user, 'bill.create', b.id); return [201, view(b)];
  });
  core.route('GET', '/api/bills/:id', { roles: BILLERS }, ({ user, params }) => view(getBill(user, params.id)));
  core.route('GET', '/api/bills', { roles: CASH }, ({ user, query }) => ({ bills: db.bills.filter(b => b.tenantId === user.tenantId && (!query.status || b.status === query.status)).map(view) }));
  core.route('POST', '/api/bills/:id/items', { roles: BILLERS }, ({ user, params, body }) => {
    const b = getBill(user, params.id); if (b.status !== 'OPEN') throw httpErr(409, `Bill is ${b.status.toLowerCase()}; items can only be added while it is open`);
    const pr = core.find(db.prices, body.priceId, 'Price item'); const qty = body.qty ?? 1; if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw httpErr(400, 'Quantity must be 1 to 99');
    b.items.push({ priceId: pr.id, name: pr.name, priceCents: pr.priceCents, qty, addedBy: user.id }); return view(b);
  });
  core.route('POST', '/api/bills/:id/hmo', { roles: CASH }, ({ user, params, body }) => {
    const b = getBill(user, params.id); if (b.status !== 'OPEN') throw httpErr(409, 'HMO can only be applied while the bill is open'); core.need(body, ['company', 'loaNumber', 'validUntil', 'coverage']);
    if (Date.parse(body.validUntil) + (/^\d{4}-\d{2}-\d{2}$/.test(String(body.validUntil)) ? 86400000 : 0) < core.now().getTime()) throw httpErr(400, 'This LOA has expired'); b.hmo = { company: body.company, loaNumber: body.loaNumber, validUntil: body.validUntil, coverageCents: cents(body.coverage, 'Coverage'), by: user.id }; core.audit(user, 'bill.hmo', b.id, { loa: body.loaNumber }); return view(b);
  });
  core.route('POST', '/api/bills/:id/discount', { roles: CASH }, ({ user, params, body }) => {
    const b = getBill(user, params.id); if (b.status !== 'OPEN') throw httpErr(409, 'Discounts can only be set while the bill is open');
    if (db.discountRule) {                                   // rule active: automatic, needs the ID number only
      if (!db.discountRule.appliesTo.includes(b.priorityClass) && !db.discountRule.appliesTo.includes(body.category)) throw httpErr(400, `The discount applies to: ${db.discountRule.appliesTo.join(', ')}`); core.need(body, ['idNumber']);
      b.discount = { mode: 'RULE', category: body.category || b.priorityClass, percent: db.discountRule.percent, vatExempt: db.discountRule.vatExempt, combineWithHmo: db.discountRule.combineWithHmo, idNumber: body.idNumber, ruleVersion: db.discountRule.version };
    } else {                                                 // standby mode: manual, supervisor approved, logged with the ID number (BR-111)
      core.need(body, ['percent', 'reason', 'idNumber']); if (!(body.percent > 0 && body.percent <= 100)) throw httpErr(400, 'Percent must be above 0 and up to 100'); const a = sup(user, body);
      b.discount = { mode: 'MANUAL', percent: +body.percent, reason: body.reason, idNumber: body.idNumber, approvedBy: a.id, vatExempt: false, combineWithHmo: 'AFTER' };
    }
    core.audit(user, 'bill.discount', b.id, { mode: b.discount.mode, percent: b.discount.percent }); return view(b);
  });
  core.route('DELETE', '/api/bills/:id/discount', { roles: CASH }, ({ user, params }) => { const b = getBill(user, params.id); if (b.status !== 'OPEN') throw httpErr(409, 'Bill is not open'); b.discount = null; core.audit(user, 'bill.discount.remove', b.id); return view(b); });

  core.route('POST', '/api/bills/:id/pay', { roles: CASH }, ({ user, params, body }) => {
    const b = getBill(user, params.id); if (['VOID', 'PAID'].includes(b.status)) throw httpErr(409, `Bill is ${b.status.toLowerCase()}`); if (!b.items.length) throw httpErr(400, 'The bill has no items');
    if (!['CASH', 'CARD', 'EWALLET'].includes(body.method)) throw httpErr(400, 'Method must be CASH, CARD or EWALLET'); const t = totals(b); if (t.balanceCents === 0 && t.dueCents > 0) throw httpErr(409, 'Nothing left to pay');
    let amount = cents(body.amount ?? peso(t.balanceCents), 'Amount'); if (amount <= 0) throw httpErr(400, 'Amount must be above zero'); let change = 0;
    if (body.method === 'CASH') { const tendered = cents(body.tendered ?? peso(amount), 'Cash given'); if (tendered < amount) throw httpErr(400, 'Cash given is less than the amount'); change = tendered - amount; } else if (!body.reference) throw httpErr(400, 'Enter the card slip or e-wallet reference');
    if (amount > t.balanceCents) throw httpErr(400, `Amount is more than the balance (${peso(t.balanceCents)})`);
    const year = core.now().getUTCFullYear(); const p = { id: core.id('PY'), billId: b.id, tenantId: b.tenantId, method: body.method, amountCents: amount, refundedCents: 0, reference: body.reference || null, receiptNo: `OR-${year}-${String(++db.receiptSeq).padStart(6, '0')}`, status: 'SUCCEEDED', at: core.nowIso(), by: user.id, source: 'DESK' };
    db.payments.push(p); refresh(b); core.audit(user, 'payment.take', p.id, { bill: b.id, amount: peso(amount) });
    if (b.status === 'PAID' && b.ticketId) { const tk = engine.tickets.get(b.ticketId); if (tk && tk.status === 'WAITING') { /* cashier ticket stays; staff completes it normally */ } }
    return [201, { receiptNo: p.receiptNo, changeGiven: peso(change), bill: view(b) }];
  });
  core.route('POST', '/api/bills/:id/void', { roles: CASH }, ({ user, params, body }) => { const b = getBill(user, params.id); core.need(body, ['reason']); if (db.payments.some(p => p.billId === b.id && p.status === 'SUCCEEDED' && p.refundedCents < p.amountCents)) throw httpErr(409, 'Refund the payments first'); const a = sup(user, body); b.status = 'VOID'; b.voidReason = body.reason; core.audit(user, 'bill.void', b.id, { approvedBy: a.id }); return view(b); });
  core.route('POST', '/api/payments/:id/refund', { roles: CASH }, ({ user, params, body }) => {
    const p = core.find(db.payments.filter(x => x.tenantId === user.tenantId), params.id, 'Payment'); core.need(body, ['amount', 'reason']); const amt = cents(body.amount, 'Refund'); const a = sup(user, body);
    if (amt <= 0 || amt > p.amountCents - p.refundedCents) throw httpErr(400, `Refund must be between 0.01 and ${peso(p.amountCents - p.refundedCents)}`);
    if (p.source === 'ONLINE' && core.gateway) core.gateway.refund({ paymentRef: p.reference, amountCents: amt, reason: body.reason }); p.refundedCents += amt; p.status = p.refundedCents === p.amountCents ? 'REFUNDED' : 'PARTIAL_REFUND';
    const b = db.bills.find(x => x.id === p.billId); if (b) refresh(b); core.audit(user, 'payment.refund', p.id, { amount: peso(amt), approvedBy: a.id, reason: body.reason }); return { id: p.id, status: p.status, refunded: peso(p.refundedCents) };
  });
  core.route('GET', '/api/bills/:id/receipt', { roles: BILLERS }, ({ user, params }) => { const b = getBill(user, params.id); return { ...view(b), receiptNo: db.payments.filter(p => p.billId === b.id).map(p => p.receiptNo).join(', '), vatMode: db.vatRule.mode, note: db.discountRule ? null : 'Discount rule not yet set; manual discounts are logged for review.' }; });
  core.route('GET', '/api/cashier/z-report', { roles: CASH }, ({ user, query }) => {
    const off = (engine.cfg.utcOffsetMinutes || 0) * 60000; const date = query.date || new Date(core.now().getTime() + off).toISOString().slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpErr(400, 'date must be YYYY-MM-DD'); const day = p => new Date(Date.parse(p.at) + off).toISOString().slice(0, 10) === date;
    const ps = db.payments.filter(p => p.tenantId === user.tenantId && day(p)); const by = {}; for (const p of ps) { by[p.method] ||= { count: 0, amount: 0, refunded: 0 }; by[p.method].count++; by[p.method].amount += p.amountCents; by[p.method].refunded += p.refundedCents; }
    const bills = db.bills.filter(b => b.tenantId === user.tenantId && b.discount && new Date(Date.parse(b.createdAt) + off).toISOString().slice(0, 10) === date);
    return { date, byMethod: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { count: v.count, amount: peso(v.amount), refunded: peso(v.refunded), net: peso(v.amount - v.refunded) }])), net: peso(ps.reduce((s, p) => s + p.amountCents - p.refundedCents, 0)),
      discountsGiven: bills.map(b => ({ bill: b.id, mode: b.discount.mode, percent: b.discount.percent, approvedBy: b.discount.approvedBy || null })), manualDiscountsNeedReview: bills.filter(b => b.discount.mode === 'MANUAL').length };
  });
};
