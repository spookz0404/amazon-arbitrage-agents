# Phase 1 build guide: the lead analyst

**What it does:** every 2 hours it takes new leads from a Google Sheet, checks each one against Amazon and Keepa, writes PASS / FAIL / EXCEPTION back into the sheet, and posts a daily top-10 to Slack.
**What it never does:** buy anything or write to your Amazon account. Every Amazon call here only reads.

Two n8n workflows:
- **A. Analyze leads:** runs every 2h.
- **B. Daily digest:** runs at 8am.

The decision logic lives in one file, `phase1/calculator.js`. It is tested by `phase1/calculator.test.js`, which covers 5 hand-worked SKUs, the exact-minimum-ROI boundary, and every fail-closed case. Run the tests before you paste the code into n8n, and again after any edit:

```bash
node phase1/calculator.test.js && echo ALL PASS
```

---

## 0. Accounts and keys (do these first; Amazon approval can take days)

| What | Where | Store it in n8n as |
|---|---|---|
| **SP-API private app** | Seller Central → Apps and Services → Develop Apps. Register as a developer for your own account only and request the **Product Listing** and **Pricing** roles. Then add an app client and click **Authorize** to get a **refresh token**. | Credential **"Custom Auth"** named `Amazon LWA`, set to `{"body": {"client_id": "...", "client_secret": "...", "refresh_token": "..."}}` |
| **Seller ID** (merchant token) | Seller Central → Settings → Account Info → Merchant Token | The Rules tab (it isn't secret) |
| **Keepa API key** | keepa.com → API. Any paid API plan works for Phase 1. | Credential **"Query Auth"**: name `key`, value = your key |
| **Claude API key** | console.anthropic.com | Credential **"Header Auth"**: name `x-api-key`, value = your key |
| **Google Sheets, Slack** | n8n's built-in OAuth credentials | as offered |

Keep keys in n8n **credentials** only. Never type them into a node's URL or body, and never put them in the sheet.

## 1. The Google Sheet

**Tab `Rules`** (header row + one row of values):

| min_profit | min_roi_pct | max_rank | inbound_per_unit | prep_per_unit | seller_id | max_leads_per_run |
|---|---|---|---|---|---|---|
| 3 | 30 | 100000 | 0.50 | 0.50 | A1B2C3… | 50 |

**Tab `Banned`:** `value · reason · added_at`. One brand name or ASIN per row. Compliance (Phase 4) adds to it, and you can too. Removing a row loosens a rule, so only you do that (G4).

**Tab `Leads`**. You fill in the first 8 columns. The workflow fills in the rest.

`retailer · url · title · upc · buy_price · pack_qty · sales_tax_pct · cashback_pct` | `status · reason · asin · brand · amazon_title · bb_now · bb_90 · sale_price · fees · landed · profit · roi_pct · rank · offers · llm_match · llm_note · checked_at`

- Format the **upc** column as **Plain text** (Format → Number → Plain text). Otherwise Sheets drops leading zeros and the lookup finds nothing.
- `buy_price` is the price before tax. `pack_qty` is the number of units in the retail item you buy (leave it blank for 1).
- To re-check a lead, clear its `status` cell.

## 2. Workflow A: Analyze leads

Nodes in order. Every **HTTP Request** node gets two settings:
- **Settings → On Error → Continue**, so one bad lead never stops the run. The Evaluate node turns errors into EXCEPTION.
- **Options → Batching:** 1 item per batch, 1100 ms interval. This keeps you under SP-API's per-endpoint rate limits.

| # | Node (name it exactly this) | Setup |
|---|---|---|
| 1 | **Schedule** | Every 2 hours |
| 2 | **Read Rules** | Google Sheets → Get Rows, tab `Rules` |
| 3 | **LWA Token** | HTTP Request, POST `https://api.amazon.com/auth/o2/token`. Auth: `Amazon LWA`. Body: Form-urlencoded with `grant_type` = `refresh_token`. The token lasts 1 hour, which is plenty for one run. |
| 3b | **Read Banned** | Google Sheets → Get Rows, tab `Banned`. Settings: **Execute Once** and **Always Output Data** (an empty tab mustn't stop the run). |
| 4 | **Read Leads** | Google Sheets → Get Rows, tab `Leads`. Settings: **Execute Once** (otherwise it runs once per banned row). |
| 5 | **New only** | Filter: `status` is empty AND `upc` is not empty |
| 6 | **Limit** | Max items `{{ $('Read Rules').first().json.max_leads_per_run }}`. This caps your Keepa token use per run. |
| 7 | **Catalog** | HTTP GET `https://sellingpartnerapi-na.amazon.com/catalog/2022-04-01/items`. Query: `marketplaceIds`=`ATVPDKIKX0DER`, `identifiersType`=`UPC`, `identifiers`=`{{ String($json.upc).padStart(12,'0') }}`, `includedData`=`summaries,attributes`. Header `x-amz-access-token`=`{{ $('LWA Token').first().json.access_token }}` |
| 8 | **Keepa** | HTTP GET `https://api.keepa.com/product`. Auth: Keepa Query Auth. Query: `domain`=`1`, `asin`=`{{ $('Catalog').item.json.items?.[0]?.asin }}`, `stats`=`90`, `buybox`=`1` (about 3 tokens per lead) |
| 9 | **Fees** | HTTP POST `https://sellingpartnerapi-na.amazon.com/products/fees/v0/items/{{ $('Catalog').item.json.items?.[0]?.asin }}/feesEstimate`. Same `x-amz-access-token` header. JSON body below. |
| 10 | **Restrictions** | HTTP GET `https://sellingpartnerapi-na.amazon.com/listings/2021-08-01/restrictions`. Query: `asin`=(same as Keepa), `sellerId`=`{{ $('Read Rules').first().json.seller_id }}`, `marketplaceIds`=`ATVPDKIKX0DER`, `conditionType`=`new_new`. Same header. |
| 11 | **Match check** | HTTP POST `https://api.anthropic.com/v1/messages`. Auth: Claude Header Auth. Header `anthropic-version`=`2023-06-01`. JSON body below. |
| 12 | **Evaluate** | Code node, mode **Run Once for Each Item**. Code below. |
| 13 | **Write back** | Google Sheets → Update Row, tab `Leads`, column to match on **row_number**, map each output field to its column. |

**Fees body.** Fees are estimated at the conservative price, the lower of today's Buy Box and the 90-day average, because that's the price decisions are judged on:
```
{{ JSON.stringify({ FeesEstimateRequest: {
  MarketplaceId: 'ATVPDKIKX0DER', IsAmazonFulfilled: true, Identifier: String($('Read Leads').item.json.row_number),
  PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD',
    Amount: Math.min($('Keepa').item.json.products?.[0]?.stats?.current?.[18], $('Keepa').item.json.products?.[0]?.stats?.avg90?.[18]) / 100 } } } }) }}
```

**Match check body.** It's built with `JSON.stringify`, so quotes in product titles can't break the request:
```
{{ (() => { const l = $('Read Leads').item.json, it = $('Catalog').item.json.items?.[0] || {}, s = $('Keepa').item.json.products?.[0]?.stats || {};
return JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 400, messages: [{ role: 'user', content:
`You check whether a retail product and an Amazon listing are the same item, for resale on that listing.
Reply with JSON only, no prose:
{"match":"high|medium|low","pack_matches":true|false|null,"note":"max 2 sentences: the match evidence, plus any price-history concern","unknowns":["anything you could not verify"]}
Say "high" only if brand, model/variant, size and unit count all agree. Use null and add to unknowns when unsure.

Retail: ${l.title} | units in pack: ${l.pack_qty || 1} | ${l.url}
Amazon: ${it.summaries?.[0]?.itemName} | brand: ${it.summaries?.[0]?.brand} | package quantity: ${it.attributes?.item_package_quantity?.[0]?.value ?? 'unknown'}
Price history: Buy Box now $${(s.current?.[18] ?? -100) / 100}, 90-day avg $${(s.avg90?.[18] ?? -100) / 100}, new offers ${s.current?.[11]}, sales rank ${s.current?.[3]}` }] }); })() }}
```

**Evaluate code.** Paste everything in `phase1/calculator.js` *except* the last line (`module.exports = …`), then add:
```js
const lead = $('Read Leads').item.json;
const r = evaluate({
  lead,
  catalog: $('Catalog').item.json,
  keepa: $('Keepa').item.json,
  fees: $('Fees').item.json,
  restrictions: $('Restrictions').item.json,
  llmText: $('Match check').item.json.content?.[0]?.text,
}, $('Read Rules').first().json,
  new Set($('Read Banned').all().map((i) => String(i.json.value || '').trim().toLowerCase()).filter(Boolean)));
return { json: { row_number: lead.row_number, ...r } };
```

### How a lead is decided (all in `evaluate`, in this order)
1. **EXCEPTION, broken data:** no ASIN or more than one ASIN for the UPC (often multipacks), no Keepa data, no Buy Box history or rank, fee call failed, restriction call failed, LLM reply not valid JSON.
2. **FAIL, hard rules:** banned brand or ASIN; gated for your account; hazmat; Amazon sells on the listing; LLM says no match; pack count differs; rank over max; profit under min; ROI under min (checked in whole cents, so exactly 30.0% passes and 29.9% fails).
3. **EXCEPTION, passed but uncertain:** hazmat status not declared on the listing, or the LLM match isn't "high" or lists unknowns. Check these yourself, for example with SellerAmp or by starting a test listing in Seller Central.
4. **PASS:** everything else.

## 3. Workflow B: Daily digest

| # | Node | Setup |
|---|---|---|
| 1 | Schedule | Every day, 8:00 |
| 2 | Read Leads | Google Sheets → Get Rows, tab `Leads` |
| 3 | Build message | Code node, **Run Once for All Items**, code below |
| 4 | Slack | Send message to your channel, text `{{ $json.text }}` |

```js
const since = Date.now() - 864e5; // last 24h
const rows = $input.all().map((i) => i.json).filter((r) => r.checked_at && Date.parse(r.checked_at) > since);
const pass = rows.filter((r) => r.status === 'PASS').sort((a, b) => b.profit - a.profit).slice(0, 10);
const count = (s) => rows.filter((r) => r.status === s).length;
const lines = pass.map((r, i) => `${i + 1}. $${r.profit} (${r.roi_pct}%) · rank ${r.rank} · ${String(r.amazon_title).slice(0, 60)}\n    <${r.url}|retailer> · <https://www.amazon.com/dp/${r.asin}|Amazon> · ${r.llm_note}`);
return [{ json: { text: `*Leads, last 24h:* ${count('PASS')} pass · ${count('EXCEPTION')} need you · ${count('FAIL')} rejected\n\n${lines.join('\n') || 'No passing leads.'}` } }];
```

## 4. Prove it works (the Phase 1 success test)
1. `node phase1/calculator.test.js`: the money math and the boundaries.
2. Put 5 leads you've already worked out in SellerAmp into the sheet and run workflow A by hand. `fees`, `landed` and `profit` should match SellerAmp to within a few cents. Fee estimates can differ slightly by size tier, so look into any gap bigger than that.
3. Run it for 2 weeks on real leads, alongside your manual sourcing. Go to Phase 2 only if it agrees with your picks and **never** passes a gated, hazmat or wrong-pack item.

## Left out of Phase 1 on purpose
- SP-API live pricing: Keepa's current Buy Box is enough until the Phase 2 approval re-check.
- Per-category rank limits.
- Weight-based inbound cost.
- Retries.
- A kill switch: nothing here spends money.
