# Phase 3 build guide (smaller version): stock count and repricer floors

**What it adds:**
1. A daily read of your real FBA stock, so the Manager's per-ASIN unit cap counts units already at Amazon.
2. A weekly **floor** (min price) and max price for every SKU you hold, delivered as a CSV for your repricer.

Floors only go **up** automatically, for example when fees rise or a pricier lot arrives. Going **down** stays your call (gate G5).

**Still never:** buys anything or writes to Amazon. Every Amazon call is a read.

**Done by hand on purpose** (pushed back in ultra mode):
- **Listing a new ASIN:** add the offer in Seller Central → Add a Product. That click *is* gate G2, and the stock read below picks up the SKU automatically.
- **FBA shipments:** use Seller Central's Send to Amazon. It already builds the plan, labels and placement options.
- **Order emails:** you already log every order in the Phase 2 form. Check open orders weekly for cancellations.
- **Aged inventory:** Seller Central's Inventory Age page and Amazon's surcharge emails already warn you.

Revisit any of these only if it starts costing you real time.

The logic is in `phase3/pricing.js` and tested by `phase3/pricing.test.js`. The tests cover hand-worked floors, ROI rounding, raise vs lower, manual override, the underwater flag and missing data.

```bash
node phase3/pricing.test.js && echo ALL PASS
```

---

## 1. Sheet changes

**New tab `Stock`:** `asin · sku · total_qty · updated_at`. Written daily by workflow S. Don't edit it.

**New tab `Floors`:** `sku · asin · floor · max · landed_cost · note · manual_floor · updated_at`. Written weekly by workflow F, except **`manual_floor`**, which is yours:
- Type a price there and it becomes that SKU's floor, whatever the workflow calculates. This is how you approve lowering a floor, or set a floor for stock bought before this system existed.
- Clear it to hand control back.

## 2. Workflow S: Stock sync (daily)

| # | Node | Setup |
|---|---|---|
| 1 | **Schedule** | Daily, 6:00 |
| 2 | **LWA Token** | As in Phase 1 |
| 3 | **Inventory** | HTTP GET `https://sellingpartnerapi-na.amazon.com/fba/inventory/v1/summaries`. Query: `details`=`true`, `granularityType`=`Marketplace`, `granularityId`=`ATVPDKIKX0DER`, `marketplaceIds`=`ATVPDKIKX0DER`. Header `x-amz-access-token` as before. **Options → Pagination:** mode *Update a Parameter in Each Request*, query `nextToken` = `{{ $response.body.pagination?.nextToken }}`; complete when *Other*: `{{ !$response.body.pagination?.nextToken }}`; 600 ms between requests. Leave **On Error at Stop** (the default). |
| 4 | **Rows** | Code, Run Once for All Items (code below) |
| 5 | **Save** | Sheets → **Append or Update Row**, `Stock`, match column `sku` |

```js
return $input.all()
  .flatMap((i) => i.json.payload?.inventorySummaries || [])
  .map((s) => ({ json: { asin: s.asin, sku: s.sellerSku, total_qty: s.totalQuantity, updated_at: $now.toISO() } }));
```

`totalQuantity` includes units still inbound to Amazon. If the Amazon call fails, the run stops before it writes anything, so yesterday's counts stay in place and nothing gets wiped.

### Change to Phase 2's workflow M (Manager)
1. Add a **Read Stock** node (Sheets → Get Rows, `Stock`). Turn on **Execute Once** and **Always Output Data**. Place it right after Read Purchases.
2. In the **Plan** code, pass the stock as a sixth argument:

```js
const stock = {};
for (const s of $('Read Stock').all().map((i) => i.json)) if (s.asin) stock[s.asin] = (stock[s.asin] || 0) + Number(s.total_qty || 0);
// ...then call: planCards(leads, purchases, rules, Date.now(), $now.toFormat('yyyy-MM-dd'), stock)
```

**Units held** = units at Amazon (including inbound) + units approved or ordered in the last 30 days. An order already on its way in can be counted twice for up to 30 days. That errs toward blocking a restock, never toward overbuying.

## 3. Workflow F: Floors (weekly)

On **Read Stock**, **Read Purchases** and **Read Floors**, turn on **Execute Once**. On Read Floors, also turn on **Always Output Data**. HTTP nodes: **On Error → Continue**, and **Batching** of 1 item every 1100 ms.

| # | Node | Setup |
|---|---|---|
| 1 | **Schedule** | Weekly, Monday 7:00 |
| 2 | **Read Rules** | as before |
| 3 | **Read Stock**, **Read Purchases**, **Read Floors** | Sheets → Get Rows |
| 4 | **Prepare** | Code, Run Once for All Items (code below). Outputs one item per SKU you hold. |
| 5 | **LWA Token** | As in Phase 1. **Execute Once.** |
| 6 | **Keepa** | As in Phase 1, `asin` = `{{ $('Prepare').item.json.asin }}`, `stats`=`90`, `buybox`=`1` |
| 7 | **Fees** | HTTP POST `https://sellingpartnerapi-na.amazon.com/products/fees/v0/listings/{{ encodeURIComponent($('Prepare').item.json.sku) }}/feesEstimate`. Same header. Body below. |
| 8 | **Price** | Code, Run Once for Each Item (code below) |
| 9 | **Save floors** | Sheets → **Append or Update Row**, `Floors`, match `sku`. Map `sku, asin, floor, max, landed_cost, note, updated_at`. **Don't map `manual_floor`**, so your value is never overwritten. |
| 10 | **For repricer** | Filter: `floor` is not empty → Edit Fields: keep only `sku`, `floor`, `max`, renamed to the headers your repricer's import template uses → Convert to File (CSV) → Slack → Upload file |
| 11 | **Flags** | From Save floors, a Code node (Run Once for All Items): `return [{ json: { text: $input.all().filter(i => i.json.note).map(i => \`${i.json.sku}: ${i.json.note}\`).join('\n') || 'No floor changes need you.' } }];` → Slack message |

**Fees body.** Fees are estimated at today's Buy Box, or the 90-day average if there's no Buy Box now:
```
{{ (() => { const s = $('Keepa').item.json.products?.[0]?.stats;
const p = s?.current?.[18] > 0 ? s.current[18] : (s?.avg90?.[18] > 0 ? s.avg90[18] : 0);
return JSON.stringify({ FeesEstimateRequest: { MarketplaceId: 'ATVPDKIKX0DER', IsAmazonFulfilled: true,
  Identifier: $('Prepare').item.json.sku, PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: p / 100 } } } }); })() }}
```

**Prepare code:**
```js
// first: all of phase2/manager.js, then all of phase3/pricing.js (each except its last line)
const rules = $('Read Rules').first().json;
const purchases = $('Read Purchases').all().map((i) => i.json).filter((p) => p.id);
const floors = Object.fromEntries($('Read Floors').all().map((i) => i.json).filter((f) => f.sku).map((f) => [f.sku, f]));
return $('Read Stock').all().map((i) => i.json).filter((s) => s.sku && Number(s.total_qty) > 0).map((s) => ({ json: {
  sku: s.sku, asin: s.asin, prev_floor: floors[s.sku]?.floor || '', manual_floor: floors[s.sku]?.manual_floor || '',
  landed: costForAsin(purchases, s.asin, rules, Date.now()) } }));
```

**Price code:**
```js
// first: all of phase2/manager.js, then all of phase3/pricing.js (each except its last line)
const s = $('Prepare').item.json;
const fr = $('Fees').item.json.payload?.FeesEstimateResult;
const ok = fr?.Status === 'Success';
const r = priceSku({ ...s,
  fees: ok ? fr.FeesEstimate.TotalFeesEstimate.Amount : null,
  p: ok ? cents(fr.FeesEstimateIdentifier.PriceToEstimateFees.ListingPrice.Amount) : null, // the price the fees were estimated at
}, $('Read Rules').first().json);
return { json: { sku: s.sku, asin: s.asin, landed_cost: s.landed == null ? '' : s.landed / 100, ...r, updated_at: $now.toISO() } };
```

### How a floor is set (in `priceSku`)
- **Floor** = landed cost + the profit you require + Amazon's fees at today's price. The required profit is the larger of `min_profit` and `min_roi_pct` of landed cost.
  - Landed cost is the *highest* among your orders of that ASIN in the last 180 days, so the cheapest lot doesn't set a floor that loses money on the dearer one.
  - Amazon's fees only go up with price, so fees at today's price can't understate the fees at a lower floor.
- **Max** = the larger of 2 × floor and today's price. Use your repricer's own max rule instead if it has one.
- **Raised** automatically, with a note saying so. **Never lowered automatically.** The note says "could lower to $X", and you decide by typing it into `manual_floor`.
- **Flagged** when:
  - the floor is above today's price (you're underwater at today's price),
  - there's no purchase record (set `manual_floor` yourself), or
  - the price or fee couldn't be fetched (last week's floor is kept).

**Check first:** many repricers can work out a floor from your unit cost and a profit or ROI rule. If yours can, upload `landed_cost` per SKU as the cost and let the repricer handle the rest. Then you can skip node 7 and the `priceSku` step.

## 4. One more safety net (all workflows)
In n8n, create an **Error Workflow** (Error Trigger → Slack message with the workflow name and error), then pick it under **Settings → Error workflow** in every workflow. A run that crashes then tells you, instead of failing silently. This matters most for S, because a stale stock count weakens the unit cap.

## 5. Prove it works
1. `node phase3/pricing.test.js`
2. **S:** run it, then compare 5 SKUs in the `Stock` tab with Seller Central → Manage FBA Inventory. Totals should match, including inbound units.
3. **M:** add a PASS lead for an ASIN where you already hold `max_units_per_asin` units at Amazon → the lead is skipped with "max units per ASIN reached".
4. **F:** for 3 SKUs, work out a floor by hand (landed + max(min profit, ROI × landed) + fees at today's price) and compare. Set a `manual_floor` → the next run keeps it. Temporarily raise `min_roi_pct` → floors go up with a "raised" note. Put it back → floors stay put, with a "could lower" note.
5. Upload the CSV to your repricer and check that 2–3 SKUs show the right min and max.
