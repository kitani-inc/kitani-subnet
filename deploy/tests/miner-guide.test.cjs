const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function render(snapshot) {
  const source = fs.readFileSync(require.resolve('../site/miner-guide.js'), 'utf8');
  function element() {
    return { nodeType: 1, children: [], setAttribute() {}, append(child) { this.children.push(child); },
      toString() { return this.children.join(' '); } };
  }
  const window = {};
  const document = { createElement: element, createTextNode: String, getElementById: () => true };
  vm.runInNewContext(source, { window, location: { search: '' }, document, console,
    fetch: async () => ({ ok: true, json: async () => snapshot }) });
  return new Promise(resolve => {
    document.querySelectorAll = () => [{ dataset: { mg: 'rent' }, classList: { add() {} },
      replaceChildren(...nodes) {
        const text = nodes.join(' ');
        if (!text.includes('Loading')) resolve(text);
      } }];
    window.KitaniMinerGuide.mount();
  });
}

test('13 miners fill all 17 Open units in the published preview', async () => {
  const model = 'qwen/qwen4-35b-a3b-uncensored', tier = 'open';
  const targets = [{ model, tier, primary: 7, reserve: 10, gpuUnits: 1 }];
  const members = Array.from({ length: 13 }, (_, i) => ({ model, tier, units: i < 4 ? 2 : 1 }));
  const text = await render({ active: { targets, members: [] }, preview_frozen: true,
    models: [{ model, tiers: { open: { positions: 17, filled: 13 } } }],
    preview: { epoch: 123, targets, members } });
  assert.match(text, /Published roster .*123/);
  assert.match(text, /Open: full .*17\/17 units/);
  assert.match(text, /0 units open/);
});

test('scales GLM targets and separates fractional awards by tier and model', async () => {
  const model = 'z-ai/glm-5.3-flash-uncensored';
  const targets = ['open', 'zdr'].map(tier => ({ model, tier, primary: 1, reserve: 1, gpuUnits: 4 }));
  const members = [{ model, tier: 'open', units: 7.5 }, { model, tier: 'zdr', units: 8 },
    { model: 'other', tier: 'open', units: 1 }];
  const text = await render({ active: { targets, members } });
  assert.match(text, /0.5 units open/);
  assert.match(text, /Open: 0.5 open .*7.5\/8 units/);
  assert.match(text, /ZDR: full .*8\/8 units/);
});

test('missing roster data never advertises sample openings', async () => {
  assert.match(await render({ models: [] }), /unavailable/);
});
