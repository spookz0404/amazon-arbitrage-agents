// Run: node phase4/phase4.test.js   (no output = all good)
const assert = require('node:assert');
global.cents = require('../phase2/manager').cents;
global.landedFromOrder = require('../phase2/manager').landedFromOrder;
const { parseNotice, bansFor, evidenceFor, missingReceipts } = require('./compliance');
const { salesRows, otherMoney, allocate, weeklyReview } = require('./finance');

// ---------- Compliance ----------
const reply = (o) => JSON.stringify({ category: 'ip', severity: 'high', asins: ['b0abc12345', 'junk', 'B0ABC12345'], brand: null,
  summary: 'Trademark complaint on 1 ASIN', deadline: null, ...o });
let n = parseNotice('```json\n' + reply() + '\n```');
assert.deepStrictEqual(n.asins, ['B0ABC12345']);                     // cleaned, de-duplicated, junk dropped
assert.strictEqual(parseNotice(reply({ category: 'scary' })), null);  // unknown category -> rejected
assert.strictEqual(parseNotice('I think this is an IP complaint'), null);

const leads = [{ asin: 'B0ABC12345', brand: 'Acme' }];
// IP notice without a brand -> brand looked up from your Leads data.
assert.deepStrictEqual(bansFor(n, leads, new Set(), '2026-12-14').map((b) => b.value), ['Acme']);
// Already banned (any case) -> nothing new. Unknown brand -> the ASIN is banned instead.
assert.deepStrictEqual(bansFor(n, leads, new Set(['acme']), 'd'), []);
assert.deepStrictEqual(bansFor(n, [], new Set(), 'd').map((b) => b.value), ['B0ABC12345']);
// A listing or info notice bans nothing.
assert.deepStrictEqual(bansFor(parseNotice(reply({ category: 'listing' })), leads, new Set(), 'd'), []);

const purchases = [
  { asin: 'B0ABC12345', state: 'ordered', units_bought: 4, retailer: 'Target', order_id: 'T1', receipt_link: 'drive/1' },
  { asin: 'B0ABC12345', state: 'ordered', units_bought: 2, retailer: 'Walmart', order_id: 'W9', receipt_link: ' ' },
  { asin: 'B0OTHER000', state: 'approved' }];
assert.match(evidenceFor(n, purchases), /4 from Target, order T1, receipt drive\/1\n.*receipt MISSING/);
assert.deepStrictEqual(missingReceipts(purchases).map((p) => p.order_id), ['W9']);

// ---------- Finance ----------
const money = (x) => ({ CurrencyAmount: x });
const page = { payload: { FinancialEvents: {
  ShipmentEventList: [
    { AmazonOrderId: 'O1', PostedDate: '2026-12-10T00:00:00Z', ShipmentItemList: [{ SellerSKU: 'S1', OrderItemId: 'i1', QuantityShipped: 1,
      ItemChargeList: [{ ChargeType: 'Principal', ChargeAmount: money(24) }, { ChargeType: 'Tax', ChargeAmount: money(1.92) }],
      ItemFeeList: [{ FeeType: 'Commission', FeeAmount: money(-3.6) }, { FeeType: 'FBAPerUnitFulfillmentFee', FeeAmount: money(-3.4) }] }] },
    { AmazonOrderId: 'O2', PostedDate: '2026-12-12T00:00:00Z', ShipmentItemList: [{ SellerSKU: 'S1', OrderItemId: 'i2', QuantityShipped: 2,
      ItemChargeList: [{ ChargeType: 'Principal', ChargeAmount: money(48) }], PromotionList: [{ PromotionAmount: money(-2) }],
      ItemFeeList: [{ FeeType: 'Commission', FeeAmount: money(-14) }] }] },
    { AmazonOrderId: 'O3', PostedDate: '2026-12-13T00:00:00Z', ShipmentItemList: [{ SellerSKU: 'OLD', OrderItemId: 'i3', QuantityShipped: 1,
      ItemChargeList: [{ ChargeType: 'Principal', ChargeAmount: money(30) }], ItemFeeList: [] }] }],
  RefundEventList: [{ AmazonOrderId: 'O1', PostedDate: '2026-12-13T00:00:00Z', ShipmentItemAdjustmentList: [{ SellerSKU: 'S1',
    OrderAdjustmentItemId: 'a1', QuantityShipped: 1, ItemChargeAdjustmentList: [{ ChargeType: 'Principal', ChargeAmount: money(-24) }],
    ItemFeeAdjustmentList: [{ FeeType: 'Commission', FeeAmount: money(2.88) }] }] }],
  ServiceFeeEventList: [{ FeeList: [{ FeeType: 'FBAStorageFee', FeeAmount: money(-4.5) }] }],
  AdjustmentEventList: [{ PostedDate: '2026-12-11T00:00:00Z', AdjustmentAmount: money(10) }] } } };

const rows = salesRows([page]);
// Tax is excluded from revenue, promotions reduce it, and fees come out positive.
assert.deepStrictEqual(rows.map((r) => [r.kind, r.qty, r.revenue, r.fees]),
  [['sale', 1, 24, 7], ['sale', 2, 46, 14], ['sale', 1, 30, 0], ['refund', -1, -24, -2.88]]);
assert.strictEqual(new Set(rows.map((r) => r.key)).size, 4);
assert.deepStrictEqual(otherMoney([page]), { serviceFees: 450, adjustments: 1000 });

// Two lots of S1's ASIN: 2 at landed $11.80 (Target, est $6 profit), then 5 at landed $13.00 (Walmart, est $4).
const rules = { inbound_per_unit: 0.5, prep_per_unit: 0.5 };
const lots = [
  { asin: 'B01', state: 'ordered', units_bought: 5, total_paid: 60, sales_tax_pct: 0, cashback_pct: 0, est_profit: 4, retailer: 'Walmart', proposed_at: '2026-12-05T00:00:00Z' },
  { asin: 'B01', state: 'ordered', units_bought: 2, total_paid: 21.6, sales_tax_pct: 0, cashback_pct: 0, est_profit: 6, retailer: 'Target', proposed_at: '2026-12-01T00:00:00Z' }];
const a = allocate(rows, lots, { S1: 'B01' }, rules);
const [o1, o2, o3] = a.rows;
// O1 takes the oldest lot (Target): cost 11.80. O2's 2 units: last Target unit 11.80 + first Walmart unit 13.00 = 24.80.
assert.deepStrictEqual([o1.cost, o1.retailer, o2.cost, o2.est, o2.retailer], [1180, 'Target', 2480, 1000, 'Target']);
assert.strictEqual(o3.costed, false); // SKU 'OLD' has no purchase record
// Left unsold: 4 Walmart units x 13.00 = 52.00.
assert.strictEqual(a.capital, 5200);
// Values read back from the sheet may be text: same result.
const asText = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, String(v)])));
assert.deepStrictEqual(allocate(asText, lots, { S1: 'B01' }, rules).rows.map((r) => [r.qty, r.cost]), a.rows.map((r) => [r.qty, r.cost]));
// Re-running on the same history gives the same answer (nothing is stored on the lots).
assert.deepStrictEqual(allocate(rows, lots, { S1: 'B01' }, rules), a);

const text = weeklyReview(a, otherMoney([page]), [{ state: 'approved', qty: 3, est_unit_cost: 10 }], Date.parse('2026-12-14T00:00:00Z'));
// Last 7 days (O1, O2, O3 and the refund): units 1+2+1-1 = 3; revenue 24+46+30-24 = 76; fees 7+14+0-2.88 = 18.12;
// cost 11.80+24.80 = 36.60; profit 76-18.12-36.60 = 21.28; ROI 21.28/36.60 = 58.1%.
assert.match(text, /3 units net · revenue \$76.00 · Amazon fees \$18.12 · cost \$36.60 · \*profit \$21.28\* \(ROI 58.1%\)/);
// Target, costed sales O1+O2 = 3 units: est 6+10 = 16 -> 5.33/unit; actual (24-7-11.80)+(46-14-24.80) = 12.40 -> 4.13/unit; (12.40-16)/16 = -22.5%.
assert.match(text, /Target: 3 units · est \$5.33 · actual \$4.13 \(-22.5%\)/);
assert.match(text, /actual is -22.5% vs estimate/);
assert.match(text, /not yet/);
assert.match(text, /\$52.00 in unsold units \+ \$30.00 approved/);
assert.match(text, /1 unit\(s\) sold with no purchase record/);
