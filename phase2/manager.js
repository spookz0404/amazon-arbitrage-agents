// Phase 2 decision logic: which PASS leads become purchase cards, the live re-check when you
// tap Approve, and the check when you log a real order. Each n8n Code node pastes the
// function(s) it needs plus `cents` (see phase2-workflow.md). Money is in integer cents.

const cents = (x) => Math.round(Number(x) * 100);
const DAY = 864e5;
// A key blocks a new card while its card waits, or was approved in the last 48h and not yet logged.
// After you order, the per-ASIN unit cap (below) decides whether a restock card is allowed.
const isOpen = (p, now) => p.state === 'proposed' || (p.state === 'approved' && now - Date.parse(p.proposed_at) < 2 * DAY);
const keyOf = (asin, retailer) => `${asin}|${String(retailer).trim().toLowerCase()}`;

// Highest pre-tax unit price that still meets min profit AND min ROI at the analyzed sale price.
function maxBuyPrice(lead, rules) {
  const net = cents(lead.sale_price) - cents(lead.fees);
  const extra = cents(rules.inbound_per_unit) + cents(rules.prep_per_unit);
  const maxLanded = Math.min(net - cents(rules.min_profit), Math.floor((net * 100) / (100 + Number(rules.min_roi_pct))));
  const rate = 1 + (Number(lead.sales_tax_pct || 0) - Number(lead.cashback_pct || 0)) / 100;
  return Math.floor((maxLanded - extra) / rate); // cents
}

// Money committed today: cards still waiting (reserved) + cards approved today.
function committedToday(purchases, today) {
  return purchases
    .filter((p) => p.state === 'proposed' || (['approved', 'ordered'].includes(p.state) && p.decided_day === today))
    .reduce((s, p) => s + Number(p.qty) * cents(p.est_unit_cost), 0);
}

// Units held = units at Amazon (Stock tab, incl. inbound) + approved/ordered in the last 30 days.
// shortcut: an order already inbound is counted twice for up to 30 days (blocks more, never less); track inbound per order if that blocks real restocks.
function unitsHeld(purchases, asin, now, stockQty = 0) {
  return Number(stockQty) + purchases
    .filter((p) => p.asin === asin && ['approved', 'ordered'].includes(p.state) && now - Date.parse(p.proposed_at) < 30 * DAY)
    .reduce((s, p) => s + Number(p.units_bought || p.qty), 0);
}

function planCards(leads, purchases, rules, now, today, stock = {}) {
  const cards = [], skipped = [];
  const openKeys = new Set(purchases.filter((p) => isOpen(p, now)).map((p) => p.key));
  const retailers = new Set(purchases.map((p) => String(p.retailer).trim().toLowerCase()));
  let budget = cents(rules.daily_spend_cap) - committedToday(purchases, today);
  const held = {};

  const todo = leads.filter((l) => l.status === 'PASS' && !l.carded).sort((a, b) => b.profit - a.profit);
  for (const l of todo) {
    const key = keyOf(l.asin, l.retailer);
    const skip = (reason) => skipped.push({ row_number: l.row_number, carded: `skipped: ${reason}` });
    if (openKeys.has(key)) { skip('already has an open purchase'); continue; }
    const unitCost = cents(l.buy_price) + Math.round(cents(l.buy_price) * Number(l.sales_tax_pct || 0) / 100);
    held[l.asin] ??= unitsHeld(purchases, l.asin, now, stock[l.asin]);
    const qty = Math.min(Number(rules.default_qty), Number(rules.max_units_per_asin) - held[l.asin], Math.floor(budget / unitCost));
    if (!(qty >= 1)) { skip(budget < unitCost ? 'daily spend cap reached' : 'max units per ASIN reached'); continue; }

    const proposedAt = new Date(now).toISOString();
    cards.push({
      id: `${key}|${proposedAt}`, key, lead_row: l.row_number, asin: l.asin, retailer: l.retailer, title: l.amazon_title,
      url: l.url, qty, max_buy_price: maxBuyPrice(l, rules) / 100, est_unit_cost: unitCost / 100,
      sale_price: Number(l.sale_price), fees: Number(l.fees), bb_now: Number(l.bb_now), sales_tax_pct: Number(l.sales_tax_pct || 0),
      cashback_pct: Number(l.cashback_pct || 0), est_profit: Number(l.profit), est_roi: Number(l.roi_pct), rank: l.rank,
      offers: l.offers, note: l.llm_note, new_retailer: !retailers.has(String(l.retailer).trim().toLowerCase()),
      state: 'proposed', proposed_at: proposedAt,
    });
    openKeys.add(key); budget -= qty * unitCost; held[l.asin] += qty;
  }
  return { cards, skipped };
}

// Live re-check when you tap Approve. Anything missing or moved blocks (fail closed).
function recheck(card, fresh, purchases, rules, today) {
  const no = (reason) => ({ state: 'expired', note: `blocked at approval: ${reason}` });
  if (String(rules.paused).toUpperCase() === 'TRUE') return no('system paused');
  if (card.state !== 'proposed') return no(`already ${card.state}`);
  if (fresh.restrictions?.error || !Array.isArray(fresh.restrictions?.restrictions)) return no("couldn't re-check restrictions");
  if (fresh.restrictions.restrictions.length > 0) return no('now restricted for your account');
  const cur = fresh.keepa?.products?.[0]?.stats?.current;
  if (!cur || !(cur[18] > 0)) return no("couldn't re-check the Buy Box");
  if (cur[0] > 0) return no('Amazon now sells this listing');
  // Only a drop matters: decisions already use the lower of today and the 90-day average.
  const tol = Number(rules.price_tolerance_pct);
  if (cur[18] * 100 < cents(card.bb_now) * (100 - tol)) return no(`Buy Box fell from $${card.bb_now} to $${cur[18] / 100}`);
  // shortcut: two Approve taps within the same few seconds can both pass this cap; overspend is bounded by one card.
  const others = purchases.filter((p) => p.id !== card.id);
  const spent = others.filter((p) => ['approved', 'ordered'].includes(p.state) && p.decided_day === today)
    .reduce((s, p) => s + Number(p.qty) * cents(p.est_unit_cost), 0);
  if (spent + Number(card.qty) * cents(card.est_unit_cost) > cents(rules.daily_spend_cap)) return no('daily spend cap reached');
  return { state: 'approved', note: '', decided_day: today };
}

// Real landed cost per unit from what you paid (incl. tax), less cashback, plus inbound and prep. Cents.
function landedFromOrder(card, units, paidCents, rules) {
  const unitPaid = Math.round(paidCents / units);
  const preTax = Math.round(unitPaid / (1 + Number(card.sales_tax_pct) / 100));
  const landed = unitPaid - Math.round(preTax * Number(card.cashback_pct) / 100) + cents(rules.inbound_per_unit) + cents(rules.prep_per_unit);
  return { preTax, landed };
}

// When you log the real order: recompute profit on what you actually paid.
function orderCheck(card, form, rules) {
  if (!card) return { ok: false, error: 'No purchase with that ID.' };
  if (card.state !== 'approved') return { ok: false, error: `That purchase is "${card.state}", not "approved".` };
  const units = Number(form.units_bought), paid = cents(form.total_paid);
  if (!(units >= 1) || !(paid > 0)) return { ok: false, error: 'Units and total paid must be positive numbers.' };
  const { preTax, landed } = landedFromOrder(card, units, paid, rules);
  const profit = cents(card.sale_price) - cents(card.fees) - landed;
  const warnings = [];
  if (units > Number(card.qty)) warnings.push(`bought ${units}, approved ${card.qty}`);
  if (preTax > cents(card.max_buy_price)) warnings.push(`paid $${preTax / 100}/unit before tax, max was $${card.max_buy_price}`);
  if (profit < cents(rules.min_profit) || profit * 100 < Number(rules.min_roi_pct) * landed) warnings.push('below your minimum profit/ROI: think about cancelling');
  return { ok: true, state: 'ordered', units_bought: units, total_paid: paid / 100, actual_profit: profit / 100,
    actual_roi: Math.round((profit / landed) * 1000) / 10, order_note: warnings.join('; ') };
}

module.exports = { cents, keyOf, maxBuyPrice, committedToday, unitsHeld, planCards, recheck, landedFromOrder, orderCheck };
