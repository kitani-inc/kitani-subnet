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

function renderPilotCards() {
  const source = fs.readFileSync(require.resolve('../site/miner-guide.js'), 'utf8');
  const element = () => ({
    nodeType: 1, children: [], classList: { add() {} }, setAttribute() {},
    append(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    toString() { return this.textContent ?? this.children.join(' '); },
  });
  const roots = ['pilot', 'pilotSummary'].map(mg => Object.assign(element(), {dataset: {mg}}));
  const window = {};
  const document = {createElement: element, createTextNode: String, getElementById: () => true, querySelectorAll: () => roots};
  vm.runInNewContext(source, {window, document, location: {search: ''}, console});
  window.KitaniMinerGuide.mount({externalBoard: true});
  return board => {
    window.KitaniMinerGuide.updateNetwork(board);
    return roots.map(String);
  };
}

test('DeepSeek pilots without slots are visible, with no fictitious paid units', () => {
  const show = renderPilotCards();
  const model = 'openuncensored/deepseek-v4.1-flash-uncensored';
  const pilot = {hotkey: 'a', uid: 67, online: true, models: [model], slots: {}};
  const board = {connections: [{hotkey: 'a', model, status: 'hardware_verified'}], miners: [
    pilot, {...pilot, hotkey: 'b', online: false}, {...pilot, hotkey: 'c', models: ['other']},
  ]};
  const cards = show(board);
  for (const text of cards) {
    assert.match(text, /DeepSeek V4.1 Flash 1214 Uncensored/);
    assert.match(text, /1 miner online · UID 67/);
    assert.doesNotMatch(text, /units? open/);
  }
  assert.match(cards[0], /4 or 8 × RTX PRO 6000/);
  assert.match(cards[0], /DeepSeek setup guide/);
  assert.match(cards[0], /no emissions|pilot window has closed/i);
  assert.match(cards[0], /openuncensored\/deepseek-v4.1-flash-uncensored/);
  const promoted = {...pilot, models: ['openuncensored/deepseek-v4.1-flash-1214-uncensored'], slots: {[model]: {max: 4}}};
  for (const text of show({miners: [pilot, promoted, {...promoted, hotkey: 'd', uid: 77}]})) {
    assert.match(text, /2 miners online/);
    assert.doesNotMatch(text, /UID 67/);
  }
});

test('pilot counter distinguishes a genuine zero from unavailable or sample data', () => {
  const show = renderPilotCards();
  assert.match(show({miners: []})[0], /0 miners online/);
  for (const board of [null, {}, {mock: true, miners: []}]) {
    for (const text of show(board)) assert.match(text, /Miner count unavailable/);
  }
});

test('DeepSeek launch follows server status through the peer gate and the seven-day cutoff', () => {
  const render = renderPilotCards();
  const card = phase => render({miners: [], deepseek_launch: {model:'openuncensored/deepseek-v4.1-flash-uncensored',
    phase, launch_primary:2, launch_reserve:1, units_per_position:4, ends_at:'2027-01-02T14:30:00Z'}})[0];
  const before = card('awaiting_peer_test');
  assert.match(before, /Awaiting peer test/);
  assert.match(before, /7 days after the first independent load test passes/);
  assert.match(before, /50 funded requests instead of 100/);
  assert.match(before, /24 clean hours instead of 72/);
  assert.match(before, /Up to 12 units total .*2 primaries .*1 reserve/);
  const active = card('active');
  assert.match(active, /Launch live/);
  assert.match(active, /2027-01-02 14:30 UTC/);
  assert.doesNotMatch(card('standard'), /50 funded|Launch live/);
  assert.match(card('standard'), /offer has ended/);
});

const dsModel = 'openuncensored/deepseek-v4.1-flash-uncensored';
const launch = phase => ({model: dsModel, phase, launch_primary:2, launch_reserve:1, units_per_position:4});
test('rental grid shows planned DeepSeek capacity without treating it as an opening', async () => {
  const preview = {epoch: 45, targets: [{model:'qwen/qwen4-35b-a3b',tier:'open',primary:1,reserve:1,gpuUnits:1}], members:[]};
  const text = await render({preview, deepseek_launch:launch('awaiting_peer_test')});
  assert.match(text, /Qwen4 35B A3B .*2 units open/);
  assert.match(text, /DeepSeek V4.1 Flash 1214 Uncensored .*0 units open/);
  assert.match(text, /Planned launch .*Up to 12 units total/);
  assert.match(text, /Waiting for an independent load test/);
  assert.doesNotMatch(text, /12 units open|0 of 12 units assigned/);
  const frozen = await render({preview,preview_frozen:true,deepseek_launch:launch('active')});
  assert.match(frozen, /No paid DeepSeek positions in this term/);
  assert.doesNotMatch(frozen, /Waiting for an independent load test/);
  const standard = await render({preview,deepseek_launch:launch('standard')});
  assert.doesNotMatch(standard, /Planned launch|12 units open/);
  assert.doesNotMatch(await render({preview}), /DeepSeek/);
});

test('launch vacancies count at most four units per unoccupied DeepSeek position', async () => {
  const target = {model:dsModel,tier:'open',primary:2,reserve:1,gpuUnits:4,launchStartedAt:1};
  const show = (awards, t=target) => render({deepseek_launch:launch('active'),
    preview:{targets:[t], members:awards.map(units=>({model:dsModel, tier:'open', units}))}});
  assert.match(await show([]), /12 units open .*3 launch positions available.*2 primaries .*1 reserve/);
  const partial = await show([2]);
  assert.equal(partial.split('DeepSeek V4.1 Flash').length, 2);
  assert.match(partial, /8 units open .*2 of 12 units assigned .*2 launch positions available/);
  assert.doesNotMatch(partial, /10 units open|Planned launch/);
  assert.match(await show([2,4]), /4 units open .*1 launch position available/);
  assert.match(await show([2,4,4]), /0 units open .*All launch positions are assigned/);
  assert.match(await show([2,4], {...target,launchStartedAt:undefined}), /6 units open .*Open: 6 open/);
});

test('both public guides separate the GLM and Qwen runtimes and load the matching asset', () => {
  const crypto = require('node:crypto');
  const source = fs.readFileSync(require.resolve('../site/miner-guide.js'), 'utf8');
  assert.equal(fs.readFileSync(require.resolve('../../provider/public/miner-guide.js'), 'utf8'), source);
  assert.match(source, /GLM 5\.3 Flash requires GLM5-Next support\. Use vLLM 0\.35\.0/);
  assert.match(source, /Qwen3\.8 uses vLLM 0\.27\.1 with transformers 5\.15\.0/);
  assert.doesNotMatch(source, /pip install vllm==0\.27\.1[^']*kitani-miner/);
  const hash = crypto.createHash('sha256').update(source).digest('hex').slice(0,8);
  for (const file of ['../site/index.html','../../provider/public/index.html']) {
    assert.ok(fs.readFileSync(require.resolve(file), 'utf8').includes('/miner-guide.js?v=' + hash));
  }
});
