// Run: node phase3/pricing.test.js   (no output = all good)
const assert = require('node:assert');
global.cents = require('../phase2/manager').cents; // in n8n these are pasted above, same as here
global.landedFromOrder = require('../phase2/manager').landedFromOrder;
const { costForAsin, priceSku } = require('./pricing');

const rules = { min_profit: 3, min_roi_pct: 30, inbound_per_unit: 0.5, prep_per_unit: 0.5 };
const now = Date.parse('2026-12-14T00:00:00Z');
const order = (o) => ({ asin: 'B01', state: 'ordered', units_bought: 5, total_paid: 54, sales_tax_pct: 8, cashback_pct: 0,
  proposed_at: '2026-12-01T00:00:00Z', ...o });

// Cost: $54/5 = $10.80 paid, + $1 inbound/prep = $11.80. Two lots -> the higher one ($14.00+1 = $15.00) protects both.
assert.strictEqual(costForAsin([order()], 'B01', rules, now), 1180);
assert.strictEqual(costForAsin([order(), order({ total_paid: 70 })], 'B01', rules, now), 1500);
assert.strictEqual(costForAsin([order({ state: 'approved' }), order({ asin: 'B02' }), order({ proposed_at: '2026-05-01T00:00:00Z' })], 'B01', rules, now), null);

// Floor, hand-worked: landed 11.80; required = max(3.00, 30% of 11.80 = 3.54) = 3.54; fees 7.00 -> floor 22.34.
// Check: selling at 22.34 with 7.00 fees leaves 3.54 profit on 11.80 = exactly 30%. Max = max(2 x 22.34, 25.00) = 44.68.
let r = priceSku({ landed: 1180, fees: 7, p: 2500 }, rules);
assert.deepStrictEqual(r, { floor: 22.34, max: 44.68, note: '' });
// Cheap item: the $3 minimum profit is bigger than 30% ROI. landed 5.00 -> required 3.00 -> floor 5+3+4 = 12.00.
assert.strictEqual(priceSku({ landed: 500, fees: 4, p: 1500 }, rules).floor, 12);
// ROI rounding goes up, never down: 30% of 11.81 = 3.543 -> 3.55 -> floor 22.36.
assert.strictEqual(priceSku({ landed: 1181, fees: 7, p: 2500 }, rules).floor, 22.36);

// Raising is automatic; lowering is not (G5).
assert.deepStrictEqual(priceSku({ prev_floor: 20, landed: 1180, fees: 7, p: 2500 }, rules).note, 'raised from $20');
r = priceSku({ prev_floor: 25, landed: 1180, fees: 7, p: 2500 }, rules);
assert.deepStrictEqual([r.floor, r.note], [25, 'could lower to $22.34: your call (set manual_floor)']);
// Your manual floor always wins, even below the computed floor.
assert.deepStrictEqual(priceSku({ prev_floor: 25, manual_floor: 18, landed: 1180, fees: 7, p: 2500 }, rules).floor, 18);

// Underwater: the floor is above today's price -> flagged.
assert.match(priceSku({ landed: 1180, fees: 7, p: 2000 }, rules).note, /below your minimum at today's \$20/);
// Missing data: keep last week's floor, or leave it blank and flag if there's none.
assert.deepStrictEqual(priceSku({ prev_floor: 25, landed: 1180, fees: null, p: 2500 }, rules).floor, 25);
assert.deepStrictEqual(priceSku({ landed: 1180, fees: 7, p: null }, rules).floor, '');
assert.deepStrictEqual(priceSku({ landed: null, fees: 7, p: 2500 }, rules).note, 'no purchase record: set manual_floor');
