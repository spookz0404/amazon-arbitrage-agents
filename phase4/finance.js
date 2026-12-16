// Phase 4: Finance. Turns Amazon's settled financial events into per-sale rows, matches each sold
// unit to the purchase lot it came from (oldest first, FIFO), and writes the weekly review.
// Needs `cents` and `landedFromOrder` from phase2/manager.js pasted above it. Money is in integer cents.

const amt = (m) => cents(m?.CurrencyAmount || 0);
const sum = (list, f) => (list || []).reduce((s, x) => s + f(x), 0);
// Tax Amazon collects is also withheld again, so it is not your revenue.
const revenueOf = (charges, promos) => sum(charges, (c) => (/tax/i.test(c.ChargeType) ? 0 : amt(c.ChargeAmount))) + sum(promos, (p) => amt(p.PromotionAmount));

// One row per sold or refunded order item. `key` makes re-reading an overlapping window harmless.
function salesRows(pages) {
  const rows = [];
  for (const fe of pages.map((p) => p.payload?.FinancialEvents || {})) {
    for (const ev of fe.ShipmentEventList || []) for (const it of ev.ShipmentItemList || []) rows.push({
      key: `${ev.AmazonOrderId}|${it.OrderItemId}|sale`, order_id: ev.AmazonOrderId, sku: it.SellerSKU, kind: 'sale',
      qty: Number(it.QuantityShipped), revenue: revenueOf(it.ItemChargeList, it.PromotionList) / 100,
      fees: (0 - sum(it.ItemFeeList, (f) => amt(f.FeeAmount))) / 100, posted_at: ev.PostedDate });
    for (const ev of fe.RefundEventList || []) for (const it of ev.ShipmentItemAdjustmentList || []) rows.push({
      key: `${ev.AmazonOrderId}|${it.OrderAdjustmentItemId || it.OrderItemId}|refund|${ev.PostedDate}`, order_id: ev.AmazonOrderId,
      sku: it.SellerSKU, kind: 'refund', qty: -Math.abs(Number(it.QuantityShipped || 0)),
      revenue: revenueOf(it.ItemChargeAdjustmentList, it.PromotionAdjustmentList) / 100,
      fees: (0 - sum(it.ItemFeeAdjustmentList, (f) => amt(f.FeeAmount))) / 100, posted_at: ev.PostedDate });
  }
  return rows;
}

// Account-level money that isn't tied to one sale, over the whole fetched window (service fee events carry no date):
// storage and other service fees, and reimbursements.
function otherMoney(pages) {
  let serviceFees = 0, adjustments = 0;
  for (const fe of pages.map((p) => p.payload?.FinancialEvents || {})) {
    for (const ev of fe.ServiceFeeEventList || []) serviceFees -= sum(ev.FeeList, (f) => amt(f.FeeAmount));
    for (const ev of fe.AdjustmentEventList || []) adjustments += amt(ev.AdjustmentAmount);
  }
  return { serviceFees, adjustments }; // cents
}

// FIFO: each sold unit takes the oldest unsold unit bought for that ASIN. Recomputed from all history
// every week, so nothing is stored on the lots and re-running is safe.
// shortcut: refunded units are not returned to stock, so a resold return is costed again (profit errs low); track returns if refunds get common.
// shortcut: a row whose units span two lots is credited to the first lot's retailer; exact enough at qty 1-2 per order.
function allocate(sales, purchases, skuToAsin, rules) {
  const lots = {};
  for (const p of purchases.filter((p) => p.state === 'ordered' && Number(p.units_bought) > 0).sort((a, b) => Date.parse(a.proposed_at) - Date.parse(b.proposed_at))) {
    const units = Number(p.units_bought);
    (lots[p.asin] ??= []).push({ left: units, landed: landedFromOrder(p, units, cents(p.total_paid), rules).landed,
      est: cents(p.est_profit), retailer: p.retailer });
  }
  const out = [...sales].sort((a, b) => Date.parse(a.posted_at) - Date.parse(b.posted_at)).map((s) => {
    const r = { ...s, qty: Number(s.qty), asin: skuToAsin[s.sku] || '', revenue: cents(s.revenue), fees: cents(s.fees), cost: 0, est: 0, costed: false, retailer: '' };
    if (s.kind !== 'sale') return r;
    let need = Number(s.qty);
    for (const lot of lots[r.asin] || []) {
      while (need > 0 && lot.left > 0) { lot.left--; need--; r.cost += lot.landed; r.est += lot.est; r.retailer ||= lot.retailer; }
    }
    r.costed = need === 0;
    return r;
  });
  const capital = Object.values(lots).flat().reduce((s, l) => s + l.left * l.landed, 0);
  return { rows: out, capital };
}

function weeklyReview({ rows, capital }, other, purchases, now) {
  const $ = (c) => `$${(c / 100).toFixed(2)}`;
  const pct = (a, b) => (b ? `${Math.round((a / b) * 1000) / 10}%` : 'n/a');
  const week = rows.filter((r) => now - Date.parse(r.posted_at) < 7 * 864e5);
  const tot = (rs) => rs.reduce((t, r) => ({ units: t.units + r.qty, rev: t.rev + r.revenue, fees: t.fees + r.fees, cost: t.cost + r.cost }), { units: 0, rev: 0, fees: 0, cost: 0 });
  const w = tot(week), wp = w.rev - w.fees - w.cost;

  const costed = rows.filter((r) => r.kind === 'sale' && r.costed);
  const byRet = {};
  for (const r of costed) { const b = (byRet[r.retailer] ??= { units: 0, est: 0, act: 0 }); b.units += r.qty; b.est += r.est; b.act += r.revenue - r.fees - r.cost; }
  const all = Object.values(byRet).reduce((t, b) => ({ units: t.units + b.units, est: t.est + b.est, act: t.act + b.act }), { units: 0, est: 0, act: 0 });
  const gap = all.est ? (all.act - all.est) / all.est : 0;
  const uncosted = rows.filter((r) => r.kind === 'sale' && !r.costed).reduce((s, r) => s + r.qty, 0);
  const pending = purchases.filter((p) => p.state === 'approved').reduce((s, p) => s + Number(p.qty) * cents(p.est_unit_cost), 0);

  return [
    `*Weekly review*`,
    `Last 7 days: ${w.units} units net · revenue ${$(w.rev)} · Amazon fees ${$(w.fees)} · cost ${$(w.cost)} · *profit ${$(wp)}* (ROI ${pct(wp, w.cost)})`,
    `Not in that profit (last 14 days): storage/service fees ${$(other.serviceFees)} · reimbursements and other adjustments ${$(other.adjustments)}`,
    `*Estimate vs actual, profit per unit, all sales with a known cost:*`,
    ...Object.entries(byRet).sort((a, b) => b[1].units - a[1].units).map(([k, b]) =>
      `• ${k}: ${b.units} units · est ${$(b.est / b.units)} · actual ${$(b.act / b.units)} (${b.est ? `${b.act >= b.est ? '+' : ''}${Math.round(((b.act - b.est) / b.est) * 1000) / 10}%` : 'n/a'})`),
    `Scale check: ${all.units} costed units, actual is ${Math.round(gap * 1000) / 10}% vs estimate → ${all.units >= 30 && Math.abs(gap) <= 0.15 ? '*ready to scale* (30+ units within ±15%)' : 'not yet (need 30+ units within ±15%)'}`,
    `Money tied up: ${$(capital)} in unsold units + ${$(pending)} approved but not logged as ordered`,
    uncosted ? `${uncosted} unit(s) sold with no purchase record (stock from before this system): not in the comparison.` : '',
  ].filter(Boolean).join('\n');
}

module.exports = { salesRows, otherMoney, allocate, weeklyReview };
