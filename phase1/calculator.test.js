// Run: node phase1/calculator.test.js   (no output = all good)
const assert = require('node:assert');
const { evaluate, parseMatch } = require('./calculator');

const rules = { min_profit: 3, min_roi_pct: 30, max_rank: 100000, inbound_per_unit: 0.5, prep_per_unit: 0.5 };
const okLlm = JSON.stringify({ match: 'high', pack_matches: true, note: 'Same item.', unknowns: [] });

// One lead with everything fine; each test changes only what it needs.
function lead({ buy = 10, tax = 0, cb = 0, pack = 1, bbNow = 2500, bb90 = 2400, fee = 7, rank = 5000,
  amazon = -1, restricted = [], dg = ['not_applicable'], asins = 1, llmText = okLlm } = {}) {
  return {
    lead: { buy_price: buy, sales_tax_pct: tax, cashback_pct: cb, pack_qty: pack },
    catalog: { items: Array.from({ length: asins }, (_, i) => ({ asin: 'B0TEST' + i, summaries: [{ itemName: 'Thing' }],
      attributes: { ...(dg && { supplier_declared_dg_hz_regulation: dg.map((value) => ({ value })) }), item_package_quantity: [{ value: 1 }] } })) },
    keepa: { products: [{ stats: { current: Object.assign(Array(19).fill(-1), { 0: amazon, 3: rank, 11: 4, 18: bbNow }),
      avg90: Object.assign(Array(19).fill(-1), { 18: bb90 }) } }] },
    fees: { payload: { FeesEstimateResult: { Status: 'Success', FeesEstimate: { TotalFeesEstimate: { Amount: fee } } } } },
    restrictions: { restrictions: restricted },
    llmText,
  };
}

// SKU 1, hand-worked: landed 10+0.5+0.5 = 11.00; sale = min(25,24) = 24.00; profit 24-7-11 = 6.00; ROI 54.5%
let r = evaluate(lead(), rules);
assert.deepStrictEqual([r.status, r.landed, r.sale_price, r.profit, r.roi_pct], ['PASS', 11, 24, 6, 54.5]);

// SKU 2, tax + cashback + conservative price: landed 20+1.40-1.00+1 = 21.40; sale min(45,40) = 40;
// profit 40-12.34-21.40 = 6.26 -> ROI 29.3% fails (it would be 52% at today's 45.00 Buy Box)
r = evaluate(lead({ buy: 20, tax: 7, cb: 5, bbNow: 4500, bb90: 4000, fee: 12.34 }), rules);
assert.deepStrictEqual([r.status, r.landed, r.profit, r.roi_pct], ['FAIL', 21.4, 6.26, 29.3]);

// SKUs 3 and 4, the ROI boundary: landed 9+1 = 10.00, sale 20.00.
// fee 7.00 -> profit 3.00 = exactly 30% -> PASS. fee 7.01 -> profit 2.99 = 29.9% -> FAIL.
const loose = { ...rules, min_profit: 1 };
assert.strictEqual(evaluate(lead({ buy: 9, bbNow: 2000, bb90: 2000, fee: 7 }), loose).status, 'PASS');
r = evaluate(lead({ buy: 9, bbNow: 2000, bb90: 2000, fee: 7.01 }), loose);
assert.deepStrictEqual([r.status, r.reason], ['FAIL', 'ROI 29.9% < 30%']);

// SKU 5, min profit boundary: profit exactly 3.00 passes, 2.99 fails.
assert.strictEqual(evaluate(lead({ fee: 10 }), { ...rules, min_roi_pct: 0 }).status, 'PASS');
assert.strictEqual(evaluate(lead({ fee: 10.01 }), { ...rules, min_roi_pct: 0 }).status, 'FAIL');

// Hard rules and fail-closed cases.
const lb = lead(); lb.catalog.items[0].summaries[0].brand = 'Acme ';
assert.strictEqual(evaluate(lb, rules, new Set(['acme'])).reason, 'banned: Acme ');
assert.strictEqual(evaluate(lead(), rules, new Set(['b0test0'])).reason, 'banned: B0TEST0');
assert.strictEqual(evaluate(lb, rules, new Set(['other'])).status, 'PASS');
assert.strictEqual(evaluate(lead({ restricted: [{ reasons: [] }] }), rules).reason, 'restricted (gated) for your account');
assert.strictEqual(evaluate(lead({ dg: ['ghs'] }), rules).reason, 'hazmat: ghs');
assert.strictEqual(evaluate(lead({ amazon: 2300 }), rules).reason, 'Amazon sells this listing');
assert.match(evaluate(lead({ pack: 2 }), rules).reason, /^pack mismatch/);
assert.strictEqual(evaluate(lead({ dg: null }), rules).status, 'EXCEPTION');
assert.strictEqual(evaluate(lead({ asins: 2 }), rules).status, 'EXCEPTION');
assert.strictEqual(evaluate(lead({ asins: 0 }), rules).status, 'EXCEPTION');
assert.strictEqual(evaluate(lead({ bb90: -1 }), rules).status, 'EXCEPTION');
assert.strictEqual(evaluate(lead({ llmText: 'Sure! It matches.' }), rules).status, 'EXCEPTION');
assert.strictEqual(evaluate({ ...lead(), fees: { error: 'timeout' } }, rules).status, 'EXCEPTION');
assert.strictEqual(evaluate(lead({ llmText: JSON.stringify({ match: 'high', pack_matches: null, note: '', unknowns: ['colour'] }) }), rules).status, 'EXCEPTION');

// LLM reply parsing: code fences are fine, a wrong shape is rejected.
assert.ok(parseMatch('```json\n' + okLlm + '\n```'));
assert.strictEqual(parseMatch(JSON.stringify({ match: 'yes', pack_matches: true, note: '', unknowns: [] })), null);
