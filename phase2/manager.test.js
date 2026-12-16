// Run: node phase2/manager.test.js   (no output = all good)
const assert = require('node:assert');
const { maxBuyPrice, planCards, recheck, orderCheck } = require('./manager');

const rules = { min_profit: 3, min_roi_pct: 30, inbound_per_unit: 0.5, prep_per_unit: 0.5, daily_spend_cap: 100,
  default_qty: 5, max_units_per_asin: 8, price_tolerance_pct: 5, paused: 'FALSE' };
const now = Date.parse('2026-12-14T15:00:00Z'), today = '2026-12-14';
const lead = (o = {}) => ({ row_number: 2, status: 'PASS', carded: '', asin: 'B01', retailer: 'Target', url: 'u', amazon_title: 't',
  buy_price: 10, sales_tax_pct: 0, cashback_pct: 0, sale_price: 24, fees: 7, bb_now: 25, profit: 6, roi_pct: 54.5, ...o });

// Max buy price, hand-worked: net = 24-7 = 17.00. Profit rule: landed <= 14.00. ROI rule: landed <= 17/1.3 = 13.0769 -> 13.07.
// Minus inbound+prep 1.00 -> 12.07. At 12.07: landed 13.07, profit 3.93, ROI 30.07% (passes); at 12.08 ROI 29.97% (fails).
assert.strictEqual(maxBuyPrice(lead(), rules), 1207);
// With 8% tax and 3% cashback: (1307-100)/1.05 = 1149.5 -> 1149.
assert.strictEqual(maxBuyPrice(lead({ sales_tax_pct: 8, cashback_pct: 3 }), rules), 1149);

// Cards: qty is capped by default_qty, by units per ASIN and by the budget ($100 / $10 = 10 units in total).
let r = planCards([lead(), lead({ row_number: 3, asin: 'B02', retailer: 'Walmart', profit: 5 })], [], rules, now, today);
assert.deepStrictEqual(r.cards.map((c) => [c.asin, c.qty]), [['B01', 5], ['B02', 5]]);
assert.strictEqual(r.cards[0].max_buy_price, 12.07);
assert.strictEqual(r.cards[0].new_retailer, true);

// Dedupe: the same ASIN+retailer in one run -> one card (retailer case and spaces don't matter).
r = planCards([lead(), lead({ row_number: 3, retailer: ' target ' })], [], rules, now, today);
assert.strictEqual(r.cards.length, 1);
assert.deepStrictEqual(r.skipped, [{ row_number: 3, carded: 'skipped: already has an open purchase' }]);

// Dedupe across runs, including after midnight: an open purchase from yesterday still blocks.
const old = { id: 'x', key: 'B01|target', asin: 'B01', retailer: 'Target', state: 'approved', qty: 2, est_unit_cost: 10,
  proposed_at: '2026-12-13T23:50:00Z', decided_day: '2026-12-13' };
assert.strictEqual(planCards([lead()], [old], rules, now, today).cards.length, 0);
// Once that purchase is rejected or expired, the ASIN can be carded again.
assert.strictEqual(planCards([lead()], [{ ...old, state: 'expired' }], rules, now, today).cards.length, 1);
// An approval never logged as an order stops blocking after 48h (it was proposed 2026-12-12 12:00, 51h ago)...
assert.strictEqual(planCards([lead()], [{ ...old, proposed_at: '2026-12-12T12:00:00Z' }], rules, now, today).cards.length, 1);
// ...and an ordered purchase doesn't block, but its units count toward max_units_per_asin: 8 - 6 bought = 2.
r = planCards([lead()], [{ ...old, state: 'ordered', qty: 5, units_bought: 6 }], rules, now, today);
assert.strictEqual(r.cards[0].qty, 2);
// Units already at Amazon (Stock tab) count too: 8 - 7 in stock = 1. Stock for another ASIN doesn't.
assert.strictEqual(planCards([lead()], [], rules, now, today, { B01: 7, B02: 50 }).cards[0].qty, 1);
assert.deepStrictEqual(planCards([lead()], [], rules, now, today, { B01: 8 }).skipped[0].carded, 'skipped: max units per ASIN reached');
// Orders older than 30 days are assumed to be in the Stock count already, so they aren't counted twice.
assert.strictEqual(planCards([lead()], [{ ...old, state: 'ordered', qty: 5, proposed_at: '2026-11-01T00:00:00Z' }], rules, now, today).cards[0].qty, 5);

// Budget: a waiting card reserves its money. $100 cap - $95 reserved = $5 left, less than one $10 unit -> skipped.
r = planCards([lead()], [{ ...old, asin: 'B09', key: 'B09|x', state: 'proposed', qty: 19, est_unit_cost: 5 }], rules, now, today);
assert.deepStrictEqual(r.skipped[0].carded, 'skipped: daily spend cap reached');

// Re-check at approval.
const card = planCards([lead()], [], rules, now, today).cards[0];
const fresh = (bb = 2500, amazon = -1, restr = []) => ({
  keepa: { products: [{ stats: { current: Object.assign(Array(19).fill(-1), { 0: amazon, 18: bb }) } }] },
  restrictions: { restrictions: restr } });
assert.strictEqual(recheck(card, fresh(), [card], rules, today).state, 'approved');
assert.strictEqual(recheck(card, fresh(2375), [card], rules, today).state, 'approved'); // exactly -5%
assert.match(recheck(card, fresh(2374), [card], rules, today).note, /Buy Box fell/);   // a cent past -5%
assert.match(recheck(card, fresh(2500, 2400), [card], rules, today).note, /Amazon/);
assert.match(recheck(card, fresh(2500, -1, [{}]), [card], rules, today).note, /restricted/);
assert.match(recheck(card, { keepa: { error: 'x' }, restrictions: { restrictions: [] } }, [card], rules, today).note, /Buy Box/);
assert.match(recheck(card, fresh(), [card], { ...rules, paused: 'TRUE' }, today).note, /paused/);
assert.match(recheck({ ...card, state: 'approved' }, fresh(), [card], rules, today).note, /already approved/); // double tap
assert.match(recheck(card, fresh(), [card, { ...old, id: 'y', state: 'ordered', qty: 6, decided_day: today }], rules, today).note, /cap/);

// Logging the real order: $54 for 5 units = $10.80/unit -> landed 11.80, profit 24-7-11.80 = 5.20, ROI 44.1%.
const approved = { ...card, state: 'approved' };
r = orderCheck(approved, { units_bought: 5, total_paid: 54 }, rules);
assert.deepStrictEqual([r.ok, r.actual_profit, r.actual_roi, r.order_note], [true, 5.2, 44.1, '']);
// Paid too much and bought too many -> still logged (you already bought), but with warnings.
r = orderCheck(approved, { units_bought: 6, total_paid: 6 * 13 }, rules);
assert.match(r.order_note, /bought 6, approved 5.*max was \$12.07.*below your minimum/);
assert.strictEqual(orderCheck({ ...card }, { units_bought: 5, total_paid: 50 }, rules).ok, false); // not approved
assert.strictEqual(orderCheck(approved, { units_bought: 0, total_paid: 50 }, rules).ok, false);
assert.strictEqual(orderCheck(undefined, {}, rules).ok, false);
