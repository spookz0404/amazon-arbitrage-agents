// Phase 3: weekly repricer floors (min price) per SKU. Needs `cents` and `landedFromOrder`
// from phase2/manager.js pasted above it in the n8n Code node. Money is in integer cents.

// Cost to protect = the HIGHEST landed cost among recent orders of this ASIN, so the floor
// never sells any lot below your minimums. null = no purchase record (e.g. stock from before this system).
function costForAsin(purchases, asin, rules, now) {
  const costs = purchases
    .filter((p) => p.asin === asin && p.state === 'ordered' && Number(p.units_bought) > 0 && now - Date.parse(p.proposed_at) < 180 * 864e5)
    .map((p) => landedFromOrder(p, Number(p.units_bought), cents(p.total_paid), rules).landed);
  return costs.length ? Math.max(...costs) : null;
}

// s = { prev_floor, manual_floor, landed (cents|null), fees (Amazon fees at price P, dollars|null), p (cents|null) }
// floor = landed + required profit + fees at P. Amazon fees only go up with price, so fees at P are an
// upper bound for fees at any floor <= P: the floor is never too low.
function priceSku(s, rules) {
  const prev = s.prev_floor ? cents(s.prev_floor) : null;
  const pack = (floorC, note) => ({ floor: floorC / 100, max: Math.max(2 * floorC, s.p || 0) / 100, note });
  if (s.manual_floor) return pack(cents(s.manual_floor), 'manual floor (yours)');
  if (s.landed == null) return prev ? pack(prev, 'no purchase record: kept last floor') : { floor: '', max: '', note: 'no purchase record: set manual_floor' };
  if (s.fees == null || !(s.p > 0)) return prev ? pack(prev, "couldn't price this week: kept last floor") : { floor: '', max: '', note: "couldn't price: no Buy Box or fee estimate" };

  const required = Math.max(cents(rules.min_profit), Math.ceil((Number(rules.min_roi_pct) * s.landed) / 100));
  const floor = s.landed + required + cents(s.fees);
  const notes = [];
  if (prev && floor < prev) return pack(prev, `could lower to $${floor / 100}: your call (set manual_floor)`); // G5: never lowered automatically
  if (prev && floor > prev) notes.push(`raised from $${prev / 100}`);
  if (floor > s.p) notes.push(`below your minimum at today's $${s.p / 100}: floor is approximate`);
  return pack(floor, notes.join('; '));
}

module.exports = { costForAsin, priceSku };
