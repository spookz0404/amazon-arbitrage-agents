// Run: node phase5/leads.test.js   (no output = all good)
const assert = require('node:assert');
const { money, barcode, importLeads } = require('./leads');

assert.strictEqual(money('$1,299.99'), 1299.99);
assert.strictEqual(money(' 12.5 '), 12.5);
assert.strictEqual(money('N/A'), null);
assert.strictEqual(money('0'), null);
assert.strictEqual(barcode('12345678905'), '012345678905');   // spreadsheet dropped the leading zero
assert.strictEqual(barcode('0-12345-67890-5'), '012345678905');
assert.strictEqual(barcode('4006381333931'), '4006381333931'); // EAN-13 untouched
assert.strictEqual(barcode('12345'), null);

const MAP = { upc: 'UPC', buy_price: 'Sale Price', title: 'Name', url: 'Link', retailer: 'Store' };
const csv = [
  { UPC: '012345678905', 'Sale Price': '$9.99', Name: 'Thing', Link: 'u1', Store: 'Target' },
  { UPC: '12345678905', 'Sale Price': '9.99', Name: 'Thing', Link: 'u1', Store: 'target ' }, // same deal, messier
  { UPC: '012345678905', 'Sale Price': '8.49', Name: 'Thing', Link: 'u1', Store: 'Target' },  // price drop -> new deal
  { UPC: '', 'Sale Price': '5', Name: 'No code', Store: 'Target' },
  { UPC: '4006381333931', 'Sale Price': 'call', Name: 'No price', Store: 'Target' },
  { UPC: '4006381333931', 'Sale Price': '20', Name: 'Already in Leads', Store: 'Walmart' },
];
const existing = [{ upc: 4006381333931, retailer: 'Walmart', buy_price: '20.00' }]; // as Sheets may return it
const r = importLeads(csv, existing, MAP, { sales_tax_pct: 7 });
assert.deepStrictEqual(r.add.map((l) => [l.upc, l.retailer, l.buy_price, l.sales_tax_pct]),
  [['012345678905', 'Target', 9.99, 7], ['012345678905', 'Target', 8.49, 7]]);
assert.deepStrictEqual(r.skipped, { 'no barcode': 1, 'no price': 1, duplicate: 2 });
// A feed with no store column uses the default retailer.
assert.strictEqual(importLeads([csv[0]], [], { upc: 'UPC', buy_price: 'Sale Price' }, { retailer: 'Kohls' }).add[0].retailer, 'Kohls');
