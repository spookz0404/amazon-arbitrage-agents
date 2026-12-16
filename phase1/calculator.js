// Phase 1 decision logic. Paste everything above the `module.exports` line into the
// n8n "Evaluate" Code node (see phase1-workflow.md). All money is in integer cents
// so the ROI boundary test can't be broken by floating-point rounding.

function parseMatch(text) {
  // The LLM reply is untrusted input: anything not exactly the expected shape is null.
  try {
    const j = JSON.parse(String(text).replace(/^```(json)?|```$/g, '').trim());
    if (!['high', 'medium', 'low'].includes(j.match)) return null;
    if (![true, false, null].includes(j.pack_matches)) return null;
    if (!Array.isArray(j.unknowns) || typeof j.note !== 'string') return null;
    return j;
  } catch { return null; }
}

// banned: Set of lowercased brands and ASINs from the Banned tab (Compliance adds to it).
function evaluate({ lead, catalog, keepa, fees, restrictions, llmText }, rules, banned = new Set()) {
  const cents = (x) => Math.round(Number(x) * 100);
  const out = (status, reason, extra = {}) => ({ status, reason, ...extra, checked_at: new Date().toISOString() });

  // 1. Missing or broken data -> EXCEPTION (fail closed).
  const items = catalog?.items || [];
  if (catalog?.error) return out('EXCEPTION', 'catalog lookup failed');
  if (items.length === 0) return out('EXCEPTION', 'no ASIN for this UPC');
  if (items.length > 1) return out('EXCEPTION', `UPC matches ${items.length} ASINs (multipack?)`);
  const item = items[0];
  const asin = item.asin;

  const p = keepa?.products?.[0];
  const cur = p?.stats?.current, avg = p?.stats?.avg90;
  if (!cur || !avg) return out('EXCEPTION', 'no Keepa data', { asin });
  const bbNow = cur[18], bb90 = avg[18], rank = cur[3], offers = cur[11], amazon = cur[0];
  if (!(bbNow > 0 && bb90 > 0)) return out('EXCEPTION', 'no Buy Box price/history', { asin });
  if (!(rank > 0)) return out('EXCEPTION', 'no sales rank', { asin });

  const fr = fees?.payload?.FeesEstimateResult;
  if (fr?.Status !== 'Success') return out('EXCEPTION', 'fee estimate failed', { asin });
  if (restrictions?.error || !Array.isArray(restrictions?.restrictions)) return out('EXCEPTION', 'restriction check failed', { asin });

  const llm = parseMatch(llmText);
  if (!llm) return out('EXCEPTION', 'LLM reply invalid', { asin });

  // 2. Numbers. Judge on the conservative price (lower of now and 90-day average).
  const sale = Math.min(bbNow, bb90);
  const feeC = cents(fr.FeesEstimate.TotalFeesEstimate.Amount);
  const buy = cents(lead.buy_price);
  const landed = buy + Math.round(buy * Number(lead.sales_tax_pct || 0) / 100)
    - Math.round(buy * Number(lead.cashback_pct || 0) / 100)
    + cents(rules.inbound_per_unit) + cents(rules.prep_per_unit);
  const profit = sale - feeC - landed;
  const brand = item.summaries?.[0]?.brand || '';
  const nums = {
    asin, brand, amazon_title: item.summaries?.[0]?.itemName || '', bb_now: bbNow / 100, bb_90: bb90 / 100,
    sale_price: sale / 100, fees: feeC / 100, landed: landed / 100, profit: profit / 100,
    roi_pct: Math.round((profit / landed) * 1000) / 10, rank, offers, llm_match: llm.match, llm_note: llm.note,
  };

  // 3. Hard rules -> FAIL.
  const dg = (item.attributes?.supplier_declared_dg_hz_regulation || []).map((a) => a.value);
  const amzPack = item.attributes?.item_package_quantity?.[0]?.value;
  if (banned.has(asin.toLowerCase()) || (brand && banned.has(brand.trim().toLowerCase()))) return out('FAIL', `banned: ${brand || asin}`, nums);
  if (restrictions.restrictions.length > 0) return out('FAIL', 'restricted (gated) for your account', nums);
  if (dg.length && dg.some((v) => v !== 'not_applicable')) return out('FAIL', `hazmat: ${dg.join(',')}`, nums);
  if (amazon > 0) return out('FAIL', 'Amazon sells this listing', nums);
  if (llm.match === 'low') return out('FAIL', 'product does not match', nums);
  if (llm.pack_matches === false || (amzPack && Number(amzPack) !== Number(lead.pack_qty || 1)))
    return out('FAIL', `pack mismatch (Amazon ${amzPack ?? '?'}, retail ${lead.pack_qty || 1})`, nums);
  // shortcut: one max rank for all categories; make it per-category once you source across many.
  if (rank > Number(rules.max_rank)) return out('FAIL', `rank ${rank} > ${rules.max_rank}`, nums);
  if (profit < cents(rules.min_profit)) return out('FAIL', `profit $${nums.profit} < $${rules.min_profit}`, nums);
  // profit/landed >= min_roi/100, in integers: profit*100 >= min_roi*landed
  if (profit * 100 < Number(rules.min_roi_pct) * landed) return out('FAIL', `ROI ${nums.roi_pct}% < ${rules.min_roi_pct}%`, nums);

  // 4. Passed the rules but something is uncertain -> EXCEPTION for you to look at.
  if (!dg.length) return out('EXCEPTION', 'hazmat status unknown', nums);
  if (llm.match !== 'high' || llm.unknowns.length) return out('EXCEPTION', `check match: ${llm.unknowns.join('; ') || llm.match}`, nums);

  return out('PASS', '', nums);
}

module.exports = { evaluate, parseMatch };
