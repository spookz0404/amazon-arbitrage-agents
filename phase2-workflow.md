# Phase 2 build guide: Manager and purchase approval (gate G1)

**What it adds:** Phase 1's PASS leads become **purchase cards** in Slack. You tap **Approve** or **Reject**. On Approve, the price and the restrictions are re-checked live. If the lead still holds up, you buy by hand, then log the order in a form. The form recomputes profit on what you actually paid.
**Still never:** buys anything, or writes to Amazon.

Three new n8n workflows:
- **M. Manager:** every 2h, at :30. Turns PASS leads into cards.
- **P. Approve:** one run per card. Posts the card, waits up to 2h for your tap, re-checks, and records the result.
- **O. Log order:** a form you fill in after buying.

The logic is in `phase2/manager.js` and tested by `phase2/manager.test.js`. The tests cover the hand-worked max-buy-price figures, dedupe (in one run, across runs, and after midnight), per-ASIN and budget caps, the exact −5% price boundary, double taps, the kill switch, and order logging.

```bash
node phase2/manager.test.js && echo ALL PASS
```

**In every Code node below, first paste all of `phase2/manager.js` except its last line (`module.exports = …`)**, then the node's own code. Functions a node doesn't use do no harm.

---

## 1. Sheet changes

**`Rules` tab: add these columns**

| daily_spend_cap | default_qty | max_units_per_asin | price_tolerance_pct | paused | manager_lock |
|---|---|---|---|---|---|
| 300 | 5 | 10 | 5 | FALSE | *(leave empty)* |

- `paused` is the **kill switch**. Set it to TRUE and the Manager stops making cards, and every Approve tap is refused.
- `manager_lock` is written by the Manager. Don't edit it.

**`Leads` tab: add one column, `carded`.** The Manager writes the card ID into it, or `skipped: <reason>`. Clear it, along with `status`, to send a lead around again.

**New tab `Purchases`.** Header row:

`id · key · lead_row · asin · retailer · title · url · qty · max_buy_price · est_unit_cost · sale_price · fees · bb_now · sales_tax_pct · cashback_pct · est_profit · est_roi · rank · offers · note · new_retailer · state · proposed_at · decided_day · order_id · units_bought · total_paid · actual_profit · actual_roi · receipt_link · order_note`

A row's **state** goes `proposed → approved → ordered`, or ends at `rejected` (you tapped Reject) or `expired` (no tap within 2h, or blocked at the re-check). `ordered` is the last state until Phase 4 reconciles sales.

**Rules the Manager follows** (all in `planCards`):
- Leads are handled in order, highest profit first.
- **Dedupe key = ASIN + retailer.** It has no date, so a lead re-analyzed after midnight still matches. A key gets no new card while its card is waiting, or was approved in the last 48h and not yet logged. After you order, a new card for the same item is a *restock*, and only the per-ASIN unit cap limits it.
- **qty** = the smallest of `default_qty`, `max_units_per_asin` minus units already held (approved/ordered in the last 30 days, plus units at Amazon once Phase 3's Stock tab exists), and the remaining budget ÷ unit cost.
- **Budget:** cards still waiting *reserve* their money, so ten waiting cards can't together go past the cap.
- **Max buy price** = the highest price before tax that still meets *both* your minimum profit and your minimum ROI at the analyzed sale price. The card says "buy at most $X". If the cart shows more than that, don't buy.

## 2. Workflow M: Manager

On **Read Leads** and **Read Purchases**, turn on **Settings → Execute Once**, so each reads the sheet only once. On **Read Purchases**, also turn on **Always Output Data**, so an empty Purchases tab doesn't stop the run.

| # | Node | Setup |
|---|---|---|
| 1 | **Schedule** | Every 2 hours, at minute 30 (after workflow A) |
| 2 | **Read Rules** | Sheets → Get Rows, `Rules` |
| 3 | **Go?** | IF. Continue only when this is true: `{{ String($json.paused).toUpperCase() !== 'TRUE' && !($json.manager_lock && Date.now() - Date.parse($json.manager_lock) < 600000) }}` |
| 4 | **Lock** | Sheets → Update Row, `Rules`, match `row_number` = 2, set `manager_lock` = `{{ $now.toISO() }}` |
| 5 | **Read Leads** | Sheets → Get Rows, `Leads` |
| 6 | **Read Purchases** | Sheets → Get Rows, `Purchases` |
| 7 | **Plan** | Code, **Run Once for All Items**. Code below. |
| 8 | **Card or skip** | Switch on `{{ $json.kind }}`: output 1 = `card`, output 2 = `skip` |
| 9 | **Add purchase** *(card)* | Sheets → Append Row, `Purchases`. Map every field except `kind`. |
| 10 | **Mark lead** *(card)* | Sheets → Update Row, `Leads`, match `row_number` = `{{ $json.lead_row }}`, `carded` = `{{ $json.id }}` |
| 11 | **Start approval** *(card)* | Execute Workflow → workflow **P**. Mode: once for each item. **Wait for sub-workflow completion: off.** Input `id` = `{{ $json.id }}` |
| 12 | **Mark skipped** *(skip)* | Sheets → Update Row, `Leads`, match `row_number`, set `carded` |

**Only one Manager run at a time.** The lock is what stops a run you start by hand from overlapping a scheduled one: a run stops if another one started less than 10 minutes ago. A run takes seconds, so the lock is never cleared. It simply goes stale.

```js
// first: all of phase2/manager.js except its last line
const { cards, skipped } = planCards(
  $('Read Leads').all().map((i) => i.json),
  $('Read Purchases').all().map((i) => i.json).filter((p) => p.id),
  $('Read Rules').first().json,
  Date.now(),
  $now.toFormat('yyyy-MM-dd'), // "today" in the workflow's time zone: set it in workflow settings
);
return [...cards.map((c) => ({ json: { kind: 'card', ...c } })), ...skipped.map((s) => ({ json: { kind: 'skip', ...s } }))];
```

## 3. Workflow P: Approve (gate G1)

| # | Node | Setup |
|---|---|---|
| 1 | **Start** | Execute Workflow Trigger, input field `id` |
| 2 | **Read Card** | Sheets → Get Rows, `Purchases`, filter `id` = `{{ $json.id }}` |
| 3 | **Ask** | Slack → **Send message and wait for response**. Response type: **Approval** (Approve + Disapprove). **Limit wait time: 2 hours.** Message below. |
| 4 | **Approved?** | IF `{{ $json.data?.approved === true }}`. On your first test, open this node's input to confirm that's where Slack puts the answer. |
| 5 | **No** *(false)* | Sheets → Update Row, `Purchases`, match `id` = `{{ $('Read Card').first().json.id }}`, `state` = `{{ $json.data?.approved === false ? 'rejected' : 'expired' }}`, `decided_day` = `{{ $now.toFormat('yyyy-MM-dd') }}` |
| 6 | **Read Rules**, **LWA Token** *(true)* | Same as Phase 1 nodes 2–3 |
| 7 | **Keepa** | Same as Phase 1, with `asin` = `{{ $('Read Card').first().json.asin }}`. **On Error → Continue.** |
| 8 | **Restrictions** | Same as Phase 1, with the same `asin`. **On Error → Continue.** |
| 9 | **All Purchases** | Sheets → Get Rows, `Purchases`. **Execute Once.** |
| 10 | **Re-check** | Code, **Run Once for All Items**. Code below. |
| 11 | **Save** | Sheets → Update Row, `Purchases`, match `id`, set `state`, `note`, `decided_day` |
| 12 | **Tell you** | Slack → Send message. Text below. |

**Card message:**
```
{{ (() => { const c = $json; return `*Buy?* ${c.title}
${String(c.new_retailer).toUpperCase() === 'TRUE' ? '*NEW RETAILER* · ' : ''}${c.retailer}: <${c.url}|retailer page> · <https://www.amazon.com/dp/${c.asin}|Amazon listing>
Buy *${c.qty}*, paying at most *$${c.max_buy_price}* each before tax (lead price: $${c.est_unit_cost} incl. tax)
Est. $${c.est_profit} profit/unit · ROI ${c.est_roi}% · rank ${c.rank} · ${c.offers} offers
${c.note}
Expires in 2 hours. Approve re-checks price and restrictions live.`; })() }}
```

**Re-check code:**
```js
// first: all of phase2/manager.js except its last line
const card = $('Read Card').first().json;
const today = $now.toFormat('yyyy-MM-dd');
const r = recheck(card,
  { keepa: $('Keepa').first().json, restrictions: $('Restrictions').first().json },
  $('All Purchases').all().map((i) => i.json).filter((p) => p.id),
  $('Read Rules').first().json, today);
return [{ json: { id: card.id, decided_day: today, ...r, card } }];
```

**Tell-you text** (replace `FORM_URL` with workflow O's production form URL):
```
{{ $json.state === 'approved'
  ? `Approved: buy ${$json.card.qty} at most $${$json.card.max_buy_price} each before tax. <${$json.card.url}|Open retailer>\nAfter buying, log it: FORM_URL  (Purchase ID: \`${$json.id}\`)`
  : `Not approved: ${$json.note}. To try again, clear this lead's status and carded cells in Leads.` }}
```

**What the re-check blocks** (in `recheck`; anything it can't check also blocks):
- the kill switch is on
- the card was already answered (double tap)
- the lead is now gated for your account
- Amazon now sells on the listing
- the Buy Box fell more than `price_tolerance_pct` below its price at analysis
- approving would take today's approved spend over `daily_spend_cap`

Only a price *drop* blocks. A rise can't hurt, because profit is judged on the lower of today's price and the 90-day average.

**Known limit:** if you tap Approve on two cards within the same few seconds, both re-checks can pass the cap together, so you can go over by at most one card's cost. This is marked as a `shortcut` in the code.

## 4. Workflow O: Log order

| # | Node | Setup |
|---|---|---|
| 1 | **Form** | n8n Form Trigger "Log an order". Fields, all required except the receipt: Purchase ID (text), Order ID (text), Units bought (number), Total paid incl. tax (number), Receipt link (text). Set the field names to `id`, `order_id`, `units_bought`, `total_paid`, `receipt_link`. |
| 2 | **Read Rules** | as before |
| 3 | **Read Card** | Sheets → Get Rows, `Purchases`, filter `id` = `{{ $('Form').first().json.id }}`. Turn on **Always Output Data**. |
| 4 | **Check** | Code, Run Once for All Items: paste all of `phase2/manager.js` except its last line, then the code below |
| 5 | **OK?** | IF `{{ $json.ok }}` |
| 6 | **Save** *(true)* | Sheets → Update Row, `Purchases`, match `id`, set `state`, `order_id`, `units_bought`, `total_paid`, `actual_profit`, `actual_roi`, `receipt_link`, `order_note` |
| 7 | **Tell you** | Slack. True branch: `Logged: $${$json.actual_profit}/unit, ROI ${$json.actual_roi}%. ${$json.order_note}` False branch: `Order NOT logged: ${$json.error}` |

```js
const f = $('Form').first().json;
const card = $('Read Card').first().json;
return [{ json: { id: f.id, order_id: f.order_id, receipt_link: f.receipt_link,
  ...orderCheck(card.id ? card : undefined, f, $('Read Rules').first().json) } }];
```

An order is still logged when you paid more than the max or bought more than you approved, because the money is already spent. Those cases come with warnings in Slack, and if the actual ROI is now below your minimum, it suggests cancelling.

## 5. Prove it works
1. `node phase2/manager.test.js`
2. **Duplicates:** copy one PASS lead into 3 rows and run M → 1 card, 2 rows `skipped: already has an open purchase`. Click Execute on M twice in a row → the second run stops at **Go?** (lock). The next day, add another copy → still skipped while the first purchase is open.
3. **Expiry:** leave a card unanswered → after 2h it's `expired` and no buy is possible.
4. **Re-check:** set `price_tolerance_pct` to 0 and approve a card whose price has moved → blocked, with the reason.
5. **Kill switch:** set `paused` = TRUE → M makes no cards and Approve is refused.
6. **Order log:** log a test order with a made-up ID → "NOT logged". Log a real one → `ordered`, with actual ROI.

## Left out of Phase 2 on purpose
- **LLM ranking of cards:** sorting by profit is clear, and each card already shows Phase 1's note. Add ranking only if sorting by profit lets you down.
- **"New brand" flag and the Keepa vs SP-API price cross-check:** Phase 1 stores neither the brand nor SP-API prices. Only "new retailer" is flagged.
- **Real FBA stock in the per-ASIN cap:** until Phase 3 adds the Stock tab, "units held" means approved/ordered purchases from the last 30 days only. Stock you bought before this system existed isn't counted, so keep `max_units_per_asin` modest.
