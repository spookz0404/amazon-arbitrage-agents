// Run: node snippets.test.js   (no output = all good)
// Compiles every ```js block in each build guide together with the files that guide tells you to paste
// above it, exactly as the n8n Code node will see it. Catches typos and name clashes between files.
const fs = require('node:fs');
const assert = require('node:assert');

const lib = (...files) => files.map((f) => fs.readFileSync(`${__dirname}/${f}`, 'utf8').replace(/module\.exports[\s\S]*$/, '')).join('\n');
const guides = {
  'phase1-workflow.md': lib('phase1/calculator.js'),
  'phase2-workflow.md': lib('phase2/manager.js'),
  'phase3-workflow.md': lib('phase2/manager.js', 'phase3/pricing.js'),
  'phase4-workflow.md': lib('phase2/manager.js', 'phase4/finance.js', 'phase4/compliance.js'),
  'phase5-workflow.md': lib('phase5/leads.js'),
};
for (const [guide, code] of Object.entries(guides)) {
  const blocks = [...fs.readFileSync(`${__dirname}/${guide}`, 'utf8').matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(blocks.length > 0, `${guide}: no code blocks found`);
  blocks.forEach((b, i) => {
    try { new Function('$', '$now', '$input', code + '\n' + b); } catch (e) { assert.fail(`${guide} block ${i + 1}: ${e.message}`); }
  });
}
