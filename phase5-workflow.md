# Phase 5 build guide: more lead sources, and a prep center

**Start only when** the Phase 4 weekly review says **ready to scale**: 30+ sold units with a known cost, actual profit within ±15% of the estimates. Before that, more leads only means more of whatever isn't working yet.

**What it adds:**
1. **Lead import:** drop any lead-list or affiliate-feed CSV into a Google Drive folder. New deals are added to the Leads tab, and Phase 1 analyzes them as usual.
2. **A prep center:** this is a settings change, not code.

**Pushed back (ultra):** no scraping of retailer sites (it breaks their terms and stops working without warning), and no direct API integration per retailer. Most lead lists and affiliate networks (Impact, CJ, Rakuten, AWIN) export CSV, so one CSV importer covers them all.

The logic is in `phase5/leads.js` and tested by `phase5/leads.test.js`. The tests cover price and barcode cleaning (including barcodes that lost a leading zero), dedupe against the Leads tab, price drops counting as new deals, and a default retailer.

```bash
node phase5/leads.test.js && echo ALL PASS
```

---

## 1. Workflow I: Lead import

| # | Node | Setup |
|---|---|---|
| 1 | **New file** | Google Drive Trigger: *File Created* in a folder named `Lead imports` |
| 2 | **Download** | Google Drive → Download, file ID `{{ $json.id }}` |
| 3 | **Parse** | Extract from File → CSV (header row on) |
| 4 | **Read Leads** | Sheets → Get Rows, `Leads`. **Execute Once**, **Always Output Data**. |
| 5 | **Import** | Code, Run Once for All Items: paste everything in `phase5/leads.js` except `module.exports`, then the code below |
| 6 | **Add** | Sheets → Append Row, `Leads` |
| 7 | **Tell you** | From Import, run once: Slack → `Imported {{ $('Import').all().length }} new leads from {{ $('New file').first().json.name }}` |

```js
// Edit per source: the CSV header that holds each field. Leave out the ones the file doesn't have.
const MAP = { upc: 'UPC', buy_price: 'Sale Price', title: 'Product Name', url: 'Product URL', retailer: 'Store' };
const DEFAULTS = { retailer: '', sales_tax_pct: 7, cashback_pct: 0 }; // your tax rate; the retailer if the file has no column for it
const csv = $('Parse').all().map((i) => i.json);
const { add } = importLeads(csv, $('Read Leads').all().map((i) => i.json).filter((l) => l.upc), MAP, DEFAULTS);
return add.map((json) => ({ json }));
```

If your sources use different column names, make one copy of workflow I per source, each watching its own subfolder with its own `MAP`.

**Cost control:** a feed can bring thousands of rows. Phase 1 only analyzes `max_leads_per_run` leads every 2 hours, so Keepa and Claude costs stay capped. Raise that limit only as far as your Keepa plan's tokens per minute allow, at about 3 tokens per lead.

**Dedupe:** the same barcode, retailer and price already in Leads is skipped. A lower price for the same item counts as a new deal and is analyzed again.

## 2. A prep center

No new workflow. Change these settings:
1. **Rules tab:** set `prep_per_unit` to the center's per-unit fee (labels, poly bags, bundling). Set `inbound_per_unit` to the center's typical cost per unit to ship into FBA, or your average cost from Seller Central shipments. Phase 1 profit, the Phase 2 max buy price and the Phase 3 floors all use these.
2. **Buying:** ship retailer orders to the center's address. Keep logging every order in the Phase 2 form, with the receipt.
3. **Check-in:** the center reports what arrived. Raise missing or damaged units with the retailer or the center. Phase 3's stock sync sees units once the center sends them to Amazon.
4. **Taxes:** most centers are in sales-tax-free states, but you still pay tax at checkout unless you hold resale certificates for each retailer. That's what `sales_tax_pct` is for.

## 3. Prove it works
1. `node phase5/leads.test.js`
2. Drop a 20-row CSV into `Lead imports` → 20 new rows (minus any without a barcode or price). Drop the same file again → 0 new rows.
3. After the next Phase 1 run, the imported rows have a status.
