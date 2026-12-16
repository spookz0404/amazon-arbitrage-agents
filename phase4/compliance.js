// Phase 4: Compliance. Reads Amazon notice emails, never answers them. Paste into n8n Code nodes as needed.

const CATEGORIES = ['ip', 'authenticity', 'safety', 'listing', 'account_health', 'info'];
const BAN_ON = ['ip', 'authenticity', 'safety']; // complaint types that put a brand on the Banned list

// The LLM reply is untrusted: anything not exactly the expected shape is null.
function parseNotice(text) {
  try {
    const j = JSON.parse(String(text).replace(/^```(json)?|```$/g, '').trim());
    if (!CATEGORIES.includes(j.category) || !['high', 'medium', 'low'].includes(j.severity)) return null;
    if (!Array.isArray(j.asins) || typeof j.summary !== 'string') return null;
    return {
      category: j.category, severity: j.severity, summary: j.summary,
      asins: [...new Set(j.asins.map(String).map((a) => a.trim().toUpperCase()).filter((a) => /^[A-Z0-9]{10}$/.test(a)))],
      brand: typeof j.brand === 'string' && j.brand.trim() ? j.brand.trim() : null,
      deadline: typeof j.deadline === 'string' ? j.deadline : null,
    };
  } catch { return null; }
}

// Rows to add to the Banned tab. Tightening only: Compliance never removes a row.
// Bans the brand (from the notice, else from your Leads data); bans the ASIN when no brand is known.
function bansFor(notice, leads, banned, today) {
  if (!BAN_ON.includes(notice.category)) return [];
  const brandOf = (asin) => leads.find((l) => l.asin === asin && l.brand)?.brand;
  const values = notice.brand ? [notice.brand] : notice.asins.map((a) => brandOf(a) || a);
  return [...new Set(values.map((v) => v.trim()))]
    .filter((v) => !banned.has(v.toLowerCase()))
    .map((value) => ({ value, reason: `${notice.category} notice: ${notice.summary}`.slice(0, 200), added_at: today }));
}

// Your evidence for an appeal: every order and receipt you hold for the ASINs named in the notice.
function evidenceFor(notice, purchases) {
  const rows = purchases.filter((p) => notice.asins.includes(p.asin) && p.state === 'ordered');
  if (!notice.asins.length) return 'No ASIN named in the notice.';
  if (!rows.length) return `No orders on record for ${notice.asins.join(', ')}.`;
  return rows.map((p) => `${p.asin}: ${p.units_bought} from ${p.retailer}, order ${p.order_id}, receipt ${String(p.receipt_link || '').trim() || 'MISSING'}`).join('\n');
}

// Ordered purchases with no receipt on file: you'd have no evidence if a complaint came in.
const missingReceipts = (purchases) => purchases.filter((p) => p.state === 'ordered' && !String(p.receipt_link || '').trim());

module.exports = { parseNotice, bansFor, evidenceFor, missingReceipts };
