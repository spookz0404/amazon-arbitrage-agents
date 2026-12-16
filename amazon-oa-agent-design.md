# Amazon Online Arbitrage: Agent System Design

## Context
You want AI agents to run an Amazon FBA online-arbitrage business: find discounted retail products, check that they're profitable and safe, get your approval, then list, price, sell and review the results. This is the smallest design that does all of that, and every phase has a build guide and tested code.

**Rule #1:** code and off-the-shelf tools do the math, the rule checks and every Amazon action. The LLM only reads, matches, sorts and explains. It never computes ROI, never buys, and never writes to your seller account. In fact, **nothing in this system writes to Amazon at all**: every Amazon call reads.

## Files
| File | What it is |
|---|---|
| `amazon-oa-agent-design.md` | This design |
| `phase1-workflow.md` … `phase5-workflow.md` | Step-by-step n8n build guides, one per phase |
| `phase1/` … `phase5/` | The decision code you paste into n8n Code nodes, each with its test file |
| `snippets.test.js` | Checks that every code block in the guides compiles together with the files the guide tells you to paste |

Run every test after any edit (requires Node.js 18+):

```bash
node --test
```

## Assumptions (and what changes if they're wrong)
- **US marketplace, FBA, Professional account, beginner, $2–5k inventory capital, $150–400/mo tooling.**
  - Under $1k capital: skip the agents and use SellerAmp plus a sheet.
  - New account: wait about 60–90 days of clean account health before automating.
  - EU/UK: add VAT, and change the marketplace IDs and the SP-API region.
- **Stack:** n8n Cloud (workflows) + Claude API (Sonnet to match products, Haiku to sort emails) + **Google Sheets** (all shared state, which you can read and edit) + Slack (cards, alerts, approve buttons) + Gmail (Amazon notices). Zapier works but costs more per task and handles loops badly. Make is fine.
- **You place every retailer order by hand.** Checkout bots break retailer terms and get orders cancelled or accounts closed.
- **Buy a repricer** (Aura, BQool, Seller Snap). Don't build one. This system only gives it floors.

## Data sources
| Source | Used for |
|---|---|
| **SP-API** (a private app for your own account; all calls read-only) | Catalog Items (UPC→ASIN, brand, pack count, declared hazmat), Product Fees (fee estimate at a given price), **Listings Restrictions** (whether you're gated for this item), FBA Inventory (units at Amazon, including inbound), Finances (settled sales, refunds and fees). Each endpoint has its own rate limit. |
| **Keepa API** | Current and 90-day Buy Box, sales rank, offer count, and whether Amazon itself sells on the listing |
| **Leads** | Paid lead lists, sourcing-tool exports and affiliate feeds, as CSV, plus your own finds typed into the sheet. Scraping retailer sites breaks their terms, so this design doesn't do it. |
| **Gmail** | Amazon's policy and account-health notices |
| **SellerAmp SAS** | Your manual cross-check, and brand IP-risk data the APIs don't give you |

## The agents (five roles, built as n8n workflows)
Every LLM reply must be strict JSON in a fixed shape. If it isn't, or the LLM lists anything it couldn't verify, the lead becomes an **EXCEPTION** and goes no further (fail closed). Exceptions are counted in your daily digest. That's the only way an "unknown" reaches you.

**1. Research** (Phase 1, workflow A; every 2h)
- **Input:** new rows in the Leads tab (retailer, URL, title, UPC, price, pack count, tax, cashback).
- **Tools:**
  - SP-API: Catalog, Fees and Restrictions
  - Keepa
  - Claude Sonnet, which checks that the retail item and the Amazon listing are the same product (brand, variant, size, **pack count**). Pack and bundle mismatches are the #1 way online arbitrage loses money.
  - a code calculator
- **Profit:** worked out at the *conservative* price, the lower of today's Buy Box and the 90-day average. All money is in whole cents.
- **Hard fails:** banned brand or ASIN, gated for you, declared hazmat, Amazon sells on the listing, product mismatch, pack mismatch, rank, minimum profit, minimum ROI.
- **Output:** PASS / FAIL / EXCEPTION with a reason and the numbers, written back to the row. A daily Slack top-10 shows the PASS leads.
- **Autonomy:** acts on its own. These are calculations and checks, not decisions to spend.

**2. Manager** (Phase 2, workflows M, P and O)
- **Input:** PASS leads, the Purchases and Stock tabs, and your Rules.
- **Turning leads into cards** (every 2h at :30), all in code:
  - highest profit first
  - dedupe on ASIN + retailer
  - quantity = the smallest of your default qty, max units per ASIN minus units held, and the daily budget left
  - **max buy price** = the highest price that still meets both of your minimums
  - a "new retailer" flag
  - a lock so only one run happens at a time
- **The card:** goes to Slack with Approve and Reject buttons. On Approve, the lead is re-checked live before anything is allowed.
- **Logging the order:** after you buy, you log it in a form, and profit is recalculated on what you actually paid.
- **States:** `proposed → approved → ordered`, or `rejected` / `expired`.
- **Autonomy:** skips leads on its own, with a reason. **Every purchase needs your tap (G1).**

**3. Marketer: pricing** (Phase 3, workflow F; weekly)
- **Scope, honestly:** in arbitrage you join existing listings, so titles, images and A+ content aren't yours to change, and ads rarely pay on thin margins on a listing you don't control. The real job is pricing.
- **Floor** per SKU = the highest landed cost among your recent lots + your required profit (the larger of min profit and min ROI) + Amazon's fees at today's price. Fees only go up with price, so the floor is never too low.
- **Max** = the larger of 2 × floor and today's price.
- **Output:** a Floors tab plus a CSV for your repricer.
- **Autonomy:** **raises floors on its own** (when fees or costs go up). **Never lowers one.** It tells you "could lower to $X", and you decide by typing a value into `manual_floor` (G5).

**4. Ops & Finance** (Phase 3 workflow S, daily; Phase 4 workflow R, weekly)
- **Stock sync:** reads units at Amazon, including inbound. These feed the Manager's per-ASIN cap.
- **Weekly review:**
  - reads Amazon's settled sales and refunds
  - matches each sold unit to the purchase lot it came from, oldest first (FIFO)
  - reports real profit and ROI, storage fees and reimbursements, estimate vs actual by retailer, money tied up in stock, and a **scale check** (30+ units within ±15% of estimate)
- **Autonomy:** reports only. It never changes a rule. The estimate-vs-actual numbers are your evidence for changing a rule yourself (G4).

**5. Compliance** (Phase 4, workflow C; daily)
- **Input:** Amazon notice emails (labeled once handled), plus your Leads, Purchases and Banned tabs.
- **Sorting:** Claude Haiku sorts each notice into IP / authenticity / safety / listing / account health / info, with a severity and any deadline.
- **Alerts:** Slack, with your evidence for each ASIN named: orders, quantities and receipt links. Orders with no receipt on file are also flagged.
- **Autonomy:** on IP, authenticity or safety notices it **adds the brand (or the ASIN) to the Banned tab**. That only tightens a rule, so it's allowed without you. **It never replies to Amazon, never appeals and never deletes a listing (G6).** You respond in Seller Central.

**Left out on purpose:**
- **Agents for listing and shipments:** listing a new ASIN *is* gate G2, and Seller Central's Send to Amazon already builds shipments (G3). Both stay manual.
- **Order-email parsing:** the order form already logs every purchase.
- **Aged-inventory tracking:** Seller Central already shows inventory age.
- **LLM ranking of cards:** sorting by profit is clear.
- **A customer-service agent:** FBA handles buyers.
- **A buying bot.**

## End-to-end flow
```
Leads (CSV import / you) ─▶ A Research: match + profit + risk ─▶ PASS ─▶ M Manager: caps, dedupe, max price
  ─▶ P Slack card [G1 you tap Approve] ─(live re-check)─▶ you buy at ≤ max price ─▶ O order form (real ROI)
  ─▶ you list it [G2] and ship it [G3] in Seller Central ─▶ S stock sync ─▶ F weekly floors ─▶ repricer CSV
  ─▶ sold ─▶ R weekly review (FIFO profit, est vs actual) ─▶ [G4 you change Rules]
C Compliance runs daily: notices → alerts + bans (Phase 1 then fails that brand).
```

| Stage | Trigger | Data passed on |
|---|---|---|
| Import (I) | CSV dropped in a Drive folder | Leads rows: retailer, url, title, upc, buy_price, pack_qty, tax, cashback (repeats skipped) |
| Research (A) | every 2h | + status, reason, asin, brand, bb_now, bb_90, sale_price, fees, landed, profit, roi_pct, rank, offers, llm_match, llm_note |
| Manager (M) | every 2h at :30 | Purchases row: id, key (ASIN+retailer), qty, max_buy_price, estimates → card |
| Approve (P) | started by M for each card; waits up to 2h for your tap | state approved / rejected / expired, with the reason it was blocked |
| Order (O) | you submit the form | order_id, units_bought, total_paid, receipt_link, actual_profit, actual_roi, warnings |
| Stock (S) | daily | Stock: asin, sku, total_qty |
| Floors (F) | weekly | Floors: sku, floor, max, landed_cost, note → repricer CSV |
| Review (R) | weekly | Sales rows by key → Slack review |
| Compliance (C) | daily | Slack alerts, Banned rows, Gmail label |

## Approval gates
| Gate | How it works | Why |
|---|---|---|
| **G1 every purchase** | You tap Approve on a Slack card. It expires after 2h. On Approve, a live re-check blocks it if the Buy Box fell more than 5%, you're now gated, Amazon now sells on the listing, the daily cap would be passed, the kill switch is on, or it was already answered. | Money is spent and hard to get back. You catch bad matches and price spikes. |
| **G2 listing a new ASIN** | You add the offer in Seller Central | The wrong condition or ASIN leaves a policy record on your account. |
| **G3 shipments** | You use Seller Central's Send to Amazon | It commits fees and declared quantities. |
| **G4 rule changes** | Only you edit the Rules tab or remove Banned rows. Tightening (a new ban, a higher floor) is automatic. | Your rules are your risk appetite. An agent shouldn't loosen its own guardrails. |
| **G5 lower prices** | Floors never drop on their own. You type `manual_floor`. | It locks in a loss, and automated systems tend to cut prices when unsure. |
| **G6 any words to Amazon** | Compliance drafts your evidence. You write and send any response. | Account-health consequences. |
| **Kill switch** | Set `paused` = TRUE in Rules: no new cards, and every Approve is refused | Stops all spending in one click. Nothing else in the system spends money. |

## Failure points
- **Stale or wrong prices:**
  - Decisions use the lower of today's price and the 90-day average.
  - Your tap triggers a live re-check.
  - The card says "buy at most $X", and you see the real cart price.
  - Logging the order recalculates ROI on what you actually paid and warns you if you're now below your minimums.
- **Duplicate buys:**
  - No new card while the same ASIN + retailer has a card waiting, or an approval from the last 48h.
  - Units at Amazon (including inbound) plus recent orders count against `max_units_per_asin`.
  - The Manager's lock stops two runs from overlapping.
- **Account suspension:**
  - Leads fail on banned brands, gating, hazmat and Amazon on the listing.
  - Compliance bans brands that draw complaints and flags missing receipts.
  - Know that **retail receipts often don't satisfy authenticity appeals.** Choosing brands well is your real defense, not automation.
- **Rate limits:**
  - Every Amazon and Keepa node sends one request about every 1.1s, and paginated reads wait between pages.
  - Phase 1 analyzes at most `max_leads_per_run` leads per run, which caps Keepa and Claude spend.
- **Errors and uncertainty:**
  - API nodes continue on error, and the decision code turns any missing data into EXCEPTION (fail closed).
  - The stock sync stops rather than write half its data.
  - Every workflow reports crashes to Slack through an n8n Error Workflow.
  - Every week, look at 10 random FAILs to catch rules that are too strict.
- **Known limits:** each one is marked in the code as `shortcut:`, with when to upgrade it. For example, overspending by at most one card if you tap two within the same few seconds, or a refunded unit being costed again if it's resold.

## Build phases
0. **By hand, 2–4 weeks (~$70/mo):** use SellerAmp + Keepa, buy 20–50 units and write down your rules. Skip this if you've sold through arbitrage before.
1. **Research + daily digest:** `phase1-workflow.md`. No buying, nothing written to Amazon. Move on once it agrees with your manual picks for 2 weeks with zero gated, hazmat or pack errors.
2. **Manager + G1:** `phase2-workflow.md`. Cards, live re-check, order log, caps, kill switch.
3. **Stock + repricer floors:** `phase3-workflow.md`.
4. **Compliance + weekly review:** `phase4-workflow.md`.
5. **More lead sources + a prep center:** `phase5-workflow.md`. Start only when the weekly review says **ready to scale**.

## Costs (approximate; check current pricing)
| Item | Monthly |
|---|---|
| Amazon Professional | ~$40 |
| Keepa + API | ~$20–70+ |
| SellerAmp | ~$20–30 |
| n8n Cloud | ~$25–60 |
| Google Sheets, Slack, Gmail | $0 on free plans |
| Claude API | ~$10–60 |
| Repricer | ~$30–100 |
| Optional lead lists | $50–150 |
| **Total** | **≈ $150–400/mo** |

On top of that: FBA, shipping, prep and storage fees, plus capital tied up for 30–90 days. Build time for a non-developer is about 10–20 hours for Phase 1 and 40–80 more for Phases 2–5, plus upkeep when APIs change.

## What automation can't do
- It can't make a crowded lead profitable. The edge is sourcing and brand knowledge, and many sellers see the same lists.
- It can't stop IP or authenticity complaints.
- It can't predict Amazon restocking or a pile-on of sellers.
- It can't safely buy for you.
- **It doesn't guarantee profit.** Many arbitrage sellers end up with thin margins or losses after all fees. Judge the system by the weekly review's *actual* ROI, not by estimates.

**Other risks:** a suspension that freezes your capital, slow or stranded inventory, sales-tax and resale-certificate obligations, and upkeep that costs more time than it saves at small volume.

## Verification
Each guide ends with a "Prove it works" section. In short:
- **Tests:** `node --test` passes, covering the money math, the boundaries, dedupe, the caps, FIFO, and every code block in the guides.
- **Phase 1:** matches SellerAmp to within cents on 5 leads, and agrees with your picks for 2 weeks.
- **Phase 2:** the same lead 3× → 1 card. A second run within 10 minutes stops at the lock. An unanswered card expires. The kill switch blocks approvals.
- **Phase 3:** stock matches Seller Central. Floors rise but never fall on their own.
- **Phase 4:** Sales rows match Seller Central's Transaction View to the cent. Re-runs add nothing. A test notice gives one alert and one ban.
- **Scale:** actual profit within ±15% of estimate on 30+ sold units before Phase 5.
