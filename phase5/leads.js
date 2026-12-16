// Phase 5: import leads from a lead-list or affiliate-feed CSV into the Leads tab.
// MAP names the CSV's column for each Leads field; edit it per source in the n8n Code node.

const money = (v) => { const n = Number(String(v ?? '').replace(/[$,\s]/g, '')); return n > 0 ? Math.round(n * 100) / 100 : null; };
// Barcodes: digits only, kept as text. A UPC that lost its leading zero (11 digits) is padded back to 12.
const barcode = (v) => { const d = String(v ?? '').replace(/\D/g, ''); return d.length === 11 ? '0' + d : [12, 13, 14].includes(d.length) ? d : null; };
const dealKey = (upc, retailer, price) => `${upc}|${String(retailer).trim().toLowerCase()}|${price}`;

// Returns { add: rows for the Leads tab, skipped: counts by reason }.
// The same barcode + retailer + price already in Leads is skipped; a lower price is a new deal and is added.
function importLeads(csvRows, existingLeads, MAP, defaults = {}) {
  const seen = new Set(existingLeads.map((l) => dealKey(barcode(l.upc), l.retailer, money(l.buy_price))));
  const add = [], skipped = { 'no barcode': 0, 'no price': 0, duplicate: 0 };
  for (const r of csvRows) {
    const upc = barcode(r[MAP.upc]), price = money(r[MAP.buy_price]);
    const retailer = String((MAP.retailer && r[MAP.retailer]) || defaults.retailer || '').trim();
    if (!upc) { skipped['no barcode']++; continue; }
    if (!price) { skipped['no price']++; continue; }
    const key = dealKey(upc, retailer, price);
    if (seen.has(key)) { skipped.duplicate++; continue; }
    seen.add(key);
    add.push({ retailer, url: MAP.url ? String(r[MAP.url] || '') : '', title: MAP.title ? String(r[MAP.title] || '') : '',
      upc, buy_price: price, pack_qty: Number(MAP.pack_qty && r[MAP.pack_qty]) || '',
      sales_tax_pct: defaults.sales_tax_pct ?? '', cashback_pct: defaults.cashback_pct ?? '' });
  }
  return { add, skipped };
}

module.exports = { money, barcode, importLeads };
