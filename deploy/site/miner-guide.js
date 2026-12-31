/* Kitani SN132 miner guide: how you get paid, should I rent, where do I stand, setup, timeline, FAQ.
 * One file, served by subnet.kitani.ai (deploy/site) and provider.kitani.ai (provider/public, a checked copy).
 * Each page puts <div data-mg="pay|rent|stand|setup|timeline|faq"></div> where a section belongs and calls
 * KitaniMinerGuide.mount({ api: {...} }). Live endpoints first; anything missing falls back to clearly
 * labelled estimates or sample data. Add ?mock=1 to the page URL to force sample data everywhere.
 *
 * v2 interface (see docs/MINER-PAGES.md): GET /v1/subnet/economics, and an optional `v2` object on
 * GET /v1/subnet/leaderboard?view=capacity&hotkey=<hk>. Nothing here decides rewards; it only explains them. */
(function () {
  'use strict';

  /* ---------- The v2 rules. Edit here, and only here, when a rule or date changes. ---------- */
  const RULES = {
    minerShare: 0.41, capacityShare: 0.75, usageShare: 0.25, usageCash: 0.70, customerCap: 0.25,
    outdatedCut: 0.5, minVersion: '0.2.5', minRequests: 100, minCompleted: 0.99, maxP95: 180,
    challengeHours: 24, vestingHours: 72, growAbove: 0.80, frozenMonths: 3,
  };
  // Every date the pages show comes from this list. Times are US Eastern; ISO strings are UTC.
  // Public schedule: load tests from Wed Dec 9 6:00 PM EST, assignments by Thu Dec 10 11:48 AM EST, launch Fri Dec 11 12:00 PM EST. If the API's
  // earliest_start disagrees with 'launch' by more than SCHEDULE_SLACK_MIN, the timeline shows a small
  // "schedule being updated" note instead of a second date.
  const TIMELINE = [
    { at: '2026-12-09T23:00:00Z', key: 'loadtest', title: 'Be online: load tests start', body: 'Miners with a passing SSH check get load-tested. No passed test by assignments means no units in the first term.' },
    { at: '2026-12-10T16:48:00Z', title: 'First paid roster assignments published (deadline)', body: 'The first 24-hour term is frozen and published by this time at the latest.', key: 'assign' },
    { at: '2026-12-11T17:00:00Z', title: 'v2 goes live', body: 'Capacity pay moves to roster positions. Traffic pay, ZDR and Open tiers start together.', key: 'launch' },
    { at: '2027-03-11T17:00:00Z', key: 'frozen', title: 'Split stays frozen until here', body: 'The 41% / 75% / 25% split cannot change before this date.' },
  ];
  const SCHEDULE_SLACK_MIN = 90; // earliest_start is rounded to an epoch boundary
  // The API advertises the release date. The miner signs the shorter gateway ID.
  const DEEPSEEK = 'openuncensored/deepseek-v4.1-flash-uncensored';
  const isDeepSeek = id => id === DEEPSEEK || id === 'openuncensored/deepseek-v4.1-flash-1214-uncensored';
  const deepSeekTitle = 'DeepSeek V4.1 Flash 1214 Uncensored';
  const deepSeekGuide = 'https://github.com/kitani-inc/kitani-subnet-miner/blob/main/DEEPSEEK1214.md';
  const MODELS = {
    'qwen/qwen4-35b-a3b': { name: 'Qwen4 35B A3B', hw: '1 GPU (RTX 5090 or RTX PRO 6000)', units: 1 },
    'qwen/qwen4-35b-a3b-uncensored': { name: 'Qwen4 35B A3B Uncensored', hw: '1 GPU (RTX 5090 or RTX PRO 6000)', units: 1 },
    'qwen/qwen4-35b-a3b-abliterated': { name: 'Qwen4 35B A3B Abliterated', hw: '1 GPU (RTX 5090 or RTX PRO 6000)', units: 1 },
    'qwen/qwen3.8-27b-uncensored': { name: 'Qwen3.8 27B Uncensored', hw: '1 GPU (RTX 5090 or RTX PRO 6000)', units: 1 },
    'z-ai/glm-5.3-flash-uncensored': { name: 'GLM 5.3 Flash Uncensored', hw: '4 Blackwell GPUs, one instance', units: 4 },
    [DEEPSEEK]: { name: deepSeekTitle, hw: '4 or 8 × RTX PRO 6000 Blackwell (96 GB each) on one host' },
  };
  // Explicit ?mock=1 demo only. Never substitute these prices for missing quotes.
  const DEMO_QUOTE = { miner_pool_usd_per_day: 2470, capacity_units: 49, updated: '2026-12-08T17:00:00Z', demo: true };
  const RIGS = [
    { id: '5090', name: 'RTX 5090', sub: 'Qwen · up to 1 unit (4 streams)', units: 1, rent: [0.30, 0.30] },
    { id: 'pro', name: 'RTX PRO 6000', sub: 'Qwen · up to 2 units (8 streams)', units: 2, rent: [1.20, 1.50] },
    { id: 'glm', name: '4× RTX PRO 6000', sub: 'GLM 5.3 Flash · up to 4 units (8 streams)', units: 4, rent: [4.80, 6.00] },
  ];
  // Load-test ceilings per SSH-verified GPU (docs/PAID-CAPACITY.md). Units = proven concurrency ÷ the model's
  // reference concurrency, never more than the sum of these over the hotkey's GPUs.
  const CEILINGS = [
    ['B300, B200', 4, 16], ['H200, GH200', 3, 12], ['H100, RTX PRO 6000', 2, 8],
    ['RTX 5090, A100, RTX 6000 Ada, L40S', 1, 4], ['A6000, RTX 4090, RTX 3090', 0.5, 2], ['L4, A10', 0.25, 1],
  ];
  const FLOORS = 'a decode floor of 20 tokens/s per stream for the Qwen4 models and 12 for Qwen3.8 27B and GLM 5.3 Flash';
  const HK = /^5[1-9A-HJ-NP-Za-km-z]{47}$/;

  /* ---------- helpers ---------- */
  const forceMock = /(?:^|[?&])mock=1(?:&|$)/.test(location.search);
  const $ = (sel, root) => (root || document).querySelector(sel);
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v; else if (k === 'html') e.innerHTML = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
    return e;
  }
  const usd = (n, d) => n == null || !isFinite(n) ? '—' : (n < 0 ? '−' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: d ?? (Math.abs(n) < 100 ? 2 : 0), maximumFractionDigits: d ?? (Math.abs(n) < 100 ? 2 : 0) });
  const range = (a, b, d) => Math.abs(a - b) < 0.005 ? usd(a, d) : a < 0 || b < 0 ? usd(a, d) + ' to ' + usd(b, d) : usd(a, d) + '–' + usd(b, d).replace('$', '');
  const pct = n => (n * 100).toLocaleString('en-US', { maximumFractionDigits: 1 }) + '%';
  const model = id => MODELS[isDeepSeek(id) ? DEEPSEEK : id] || { name: id, hw: '', units: 1 };
  const short = k => k.slice(0, 6) + '…' + k.slice(-4);
  // Status icons: a filled circle with the mark cut out of it, so the card shows through.
  const MARKS = { ok: 'M5 8.2 7.1 10.3 11 6', bad: 'M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8', warn: 'M8 4.8V8l2.1 1.4', info: 'M8 7.4v3.6M8 5.2v.1' };
  let markId = 0;
  function mark(state) {
    const id = 'mg-mark-' + (++markId);
    return h('span', { class: 'mg-ico', 'aria-hidden': 'true', html:
      `<svg viewBox="0 0 16 16" width="18" height="18"><mask id="${id}"><rect width="16" height="16" fill="#fff"/><path d="${MARKS[state]}" fill="none" stroke="#000" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></mask><circle cx="8" cy="8" r="8" fill="currentColor" mask="url(#${id})"/></svg>` });
  }
  const et = (iso, opts) => new Date(iso).toLocaleString('en-US', Object.assign({ timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }, opts));
  const etDate = iso => et(iso, { hour: undefined, minute: undefined, timeZoneName: undefined, year: 'numeric' });
  function vcmp(a, b) { const p = s => String(s || '0').split('.').map(Number); const x = p(a), y = p(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; }
  function until(iso) {
    const ms = new Date(iso) - Date.now(); if (ms <= 0) return null;
    const d = Math.floor(ms / 864e5), hh = Math.floor(ms / 36e5) % 24, mm = Math.floor(ms / 6e4) % 60;
    return d ? `${d}d ${hh}h` : hh ? `${hh}h ${mm}m` : `${mm}m`;
  }

  /* ---------- data ---------- */
  let API = {};
  async function get(path) {
    if (!path) throw Error('not available here');
    const r = await fetch(path, { headers: { accept: 'application/json' } });
    if (!r.ok) throw Error(String(r.status));
    return r.json();
  }
  const cache = new Map();
  const once = (k, f) => { if (!cache.has(k)) cache.set(k, f().catch(e => { cache.delete(k); throw e; })); return cache.get(k); };

  // The gateway pins an epoch quote every 72 minutes, up to ten minutes early.
  const quoteStale = e => !e.demo && (e.stale || Date.now() - Date.parse(e.updated) > 82 * 60_000);
  let lastQuote, pendingQuote, checkedAt = 0;
  async function economics() {
    if (forceMock) return DEMO_QUOTE;
    if (pendingQuote) return pendingQuote;
    if (checkedAt && Date.now() - checkedAt < 55_000) return lastQuote;
    checkedAt = Date.now();
    pendingQuote = (async () => {
      try {
        const r = await fetch(API.economics, { headers: { accept: 'application/json' }, cache: 'no-cache', signal: AbortSignal.timeout(10_000) });
        if (!r.ok) throw Error(String(r.status));
        const e = await r.json();
        if (!(Number.isFinite(e.miner_pool_usd_per_day) && e.miner_pool_usd_per_day > 0 &&
              Number.isFinite(Date.parse(e.updated)))) throw Error('Missing pool quote');
        lastQuote = e;
      } catch {
        if (lastQuote) lastQuote = { ...lastQuote, stale: true };
      }
      return lastQuote;
    })();
    try { return await pendingQuote; } finally { pendingQuote = null; }
  }
  async function leaderboard() {
    if (!forceMock) try { return await once('lb', () => get(API.leaderboard)); } catch { /* fall through */ }
    return MOCK.leaderboard();
  }
  async function roster() {
    if (!forceMock) try { const r = await once('roster', () => get(API.capacity)); if (r && (r.active || r.upcoming || r.preview || Array.isArray(r.models))) return r; } catch { /* fall through */ }
    return MOCK.roster();
  }
  const plan = r => r.active || r.upcoming || r.preview || { models: [], members: [] };
  // Use one term for targets and awards. The top-level tier counts count hotkeys.
  function rosterRows(pl) {
    const rows = new Map();
    for (const t of pl.targets) {
      const total = (t.primary + t.reserve) * t.gpuUnits;
      const filled = pl.members.filter(m => m.model === t.model && m.tier === t.tier)
        .reduce((sum, m) => sum + m.units, 0);
      if (!Number.isFinite(total) || !Number.isFinite(filled) || filled < 0 || filled > total)
        throw Error('Invalid roster capacity');
      const row = rows.get(t.model) || { model: t.model, total: 0, filled: 0, tiers: {} };
      row.tiers[t.tier] = { total, filled };
      row.total += total;
      row.filled += filled;
      rows.set(t.model, row);
    }
    return [...rows.values()];
  }
  // v2 nests qualification under `progress`; v1 has it flat.

  function dispatchCard(q) {
    const n = q.attempts, f = q.failed;
    const rate = n ? ' (' + (100 * f / n).toFixed(2) + '%)' : '';
    const reasons = Object.entries(q.failure_reasons || {}).map(([key, count]) => key + ' × ' + count);
    const rows = [
      h('div', {}, f + ' failures in ' + n + ' attempts' + rate + ' · ' + (q.deprioritized ? 'Above limit' : 'Within limit')),
      h('div', {}, q.rule || 'Below 50% at 5–19 attempts. At most 1% at 20+.'),
      h('div', {}, 'Current UTC hour and 23 prior hours, limited to the current gateway process.'),
    ];
    if (reasons.length) rows.push(h('div', {}, reasons.join(' · ')));
    for (const d of q.upstream_400 || []) rows.push(h('div', {}, 'HTTP 400 · ' + d.parameter + ' · ' + d.reason + ' × ' + d.count));
    if (q.failure_reasons?.upstream_400) rows.push(h('div', {}, 'Connector labels only. Unknown means no reliable detail was reported. Check the pinned serving config before changing limits.'));
    if (q.deprioritized) rows.push(h('div', {}, 'Check the listed errors in your connector logs. The gate clears when the rate passes the applicable rule or failures age out. Roster status updates on the next evaluation.'));
    return rows;
  }

  function rankAdvice(gap) {
    if (!gap) return '';
    if (gap.includes('higher')) return 'Stay qualified and maintain the lead. A preview comparison alone does not start a challenge.';
    if (gap.startsWith('uptime')) return 'Keep the miner online. Older downtime rolls out after seven days.';
    if (gap.startsWith('SSH')) return 'Check SSH reachability and keep hardware checks passing.';
    if (gap.startsWith('GPU')) return 'Check GPU-work responses and leave enough free VRAM for challenges.';
    return 'A tie cannot displace a holder. Improve uptime, SSH pass rate or GPU-work rate.';
  }


  function qualificationCard(row) {
    const p = row.progress || row;
    const valid = n => Number.isFinite(n) && n >= 0;
    const requests = valid(p.requests) ? p.requests : null;
    const goal = valid(p.required_requests) ? p.required_requests : RULES.minRequests;
    const rate = p.qualification_rate_per_hour, hours = p.estimated_hours_remaining;
    const met = !goal || (requests !== null && requests >= goal);
    const progress = requests === null ? null : Math.min(goal, requests);
    const metric = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
    const last = p.last_qualifying_request_at;
    const quality = [];
    if (requests && valid(p.success)) quality.push(pct(p.success) + ' completed');
    const p95 = p.p95_completion_seconds ?? p.p95Seconds;
    if (requests && valid(p95) && p95 > 0) quality.push(Math.round(p95) + 's p95 completion');
    const count = requests === null ? 'Unknown' : requests.toLocaleString('en-US');
    const name = model(row.model).name;
    return [
      h('div', {}, goal ? `${count} / ${goal} qualifying paid requests · last 7 days` : 'Request minimum waived for roster retention'),
      goal > 0 && progress !== null && h('div', { class: 'mg-progress', role: 'progressbar', 'aria-label': name + ' qualifying requests',
        'aria-valuemin': 0, 'aria-valuemax': goal, 'aria-valuenow': progress }, h('i', { style: `width:${progress / goal * 100}%` })),
      h('dl', { class: 'mg-trial' },
        metric('Paid per online hour', valid(rate) ? rate.toLocaleString('en-US', { maximumSignificantDigits: 3 }) : 'Unknown'),
        metric('Time to minimum', met ? (goal ? 'Reached' : 'Waived') : p.trial_exclusion ? 'Unknown' : !valid(hours) ? 'Unknown' : hours < 1 ? '<1h' : '≈ ' + Math.ceil(hours) + 'h'),
        metric('Waiting operators', valid(p.waiting_operators) ? p.waiting_operators : 'Unknown'),
        metric('Shared trial target', valid(p.target_share) ? pct(p.target_share) : 'Unknown')),
      h('div', {}, 'Last qualifying request · ', last && Number.isFinite(Date.parse(last)) ? et(last) : 'Unknown'),
      p.evidence_since && Number.isFinite(Date.parse(p.evidence_since)) && h('div', {}, 'Evidence window starts · ', et(p.evidence_since)),
      quality.length ? h('div', {}, quality.join(' · ')) : null,
      row.qualification && h('div', { class: 'mg-trial-note' }, row.qualification),
      p.trial_exclusion && h('div', {}, 'Trial routing · ', p.trial_exclusion),
    ];
  }
  const planLabel = r => r.active ? 'Current paid term' : r.upcoming ? 'Next term (frozen)' : 'Provisional until assignments';

  function unitPrice(e) {
    if (!e) return { pool: null, emissions: null, capacity: null, usage: null, unit: null };
    const pool = e.miner_pool_usd_per_day;
    const capacity = pool * (e.capacity_share ?? RULES.capacityShare);
    return { pool, emissions: pool / (e.miner_share ?? RULES.minerShare), capacity, usage: pool * (e.usage_share ?? RULES.usageShare),
      unit: e.capacity_units > 0 ? capacity / e.capacity_units : null };
  }

  /* ---------- Catalog-row select (the kitani.ai dashboard's select, in plain DOM) ---------- */
  let openSelect = null;
  function select({ label, options, value, onChange }) {
    const wrap = h('div', { class: 'mg-sel' });
    const id = 'mg-sel-' + Math.random().toString(36).slice(2, 8);
    const trigger = h('button', { type: 'button', class: 'mg-sel-trigger', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': label, 'aria-controls': id });
    const list = h('div', { class: 'mg-sel-card', role: 'listbox', id, hidden: true, tabindex: '-1' });
    let cur = value;
    const paint = () => {
      const o = options.find(x => x.value === cur);
      trigger.replaceChildren(h('span', { class: 'mg-sel-text' }, h('b', {}, o.name), o.sub && h('small', {}, o.sub)),
        h('svg', { class: 'mg-caret', viewBox: '0 0 12 12', width: 12, height: 12, html: '<path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' }));
      list.replaceChildren(...options.map(o => h('div', { class: 'mg-sel-row', role: 'option', 'aria-selected': String(o.value === cur), 'data-v': o.value, tabindex: '-1',
        onclick: () => { choose(o.value); } }, h('span', { class: 'mg-sel-text' }, h('b', {}, o.name), o.sub && h('small', {}, o.sub)), o.aside && h('span', { class: 'mg-sel-aside' }, o.aside))));
    };
    const close = () => { list.hidden = true; trigger.setAttribute('aria-expanded', 'false'); if (openSelect === close) openSelect = null; };
    const choose = v => { cur = v; paint(); close(); trigger.focus(); onChange(v); };
    trigger.addEventListener('click', () => {
      if (!list.hidden) return close();
      if (openSelect) openSelect();
      list.hidden = false; trigger.setAttribute('aria-expanded', 'true'); openSelect = close;
      (list.querySelector('[aria-selected=true]') || list.firstChild).focus();
    });
    list.addEventListener('keydown', e => {
      const rows = [...list.children], i = rows.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); rows[(i + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length].focus(); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (i >= 0) choose(rows[i].dataset.v); }
      else if (e.key === 'Escape' || e.key === 'Tab') { close(); trigger.focus(); }
    });
    document.addEventListener('click', e => { if (!wrap.contains(e.target)) close(); });
    paint();
    wrap.append(trigger, list);
    return wrap;
  }

  /* ---------- 1. How you get paid ---------- */
  function renderPay(root) {
    const stamp = h('p', { class: 'mg-stamp' }, 'Loading the latest epoch quote…');
    const emissions = h('b', {}, '—'), pool = h('b', {}, '—');
    const capacity = h('span', {}, 'Capacity'), traffic = h('span', {}, 'Traffic');
    const unit = h('small'), explanation = h('p', { class: 'mg-muted' });
    let util = 1, uptime = 1, p = unitPrice(null);
    const flow = h('div', { class: 'mg-flow' },
      h('div', { class: 'mg-node mg-node-top' }, h('span', {}, 'SN132 emissions / day'), emissions),
      h('div', { class: 'mg-arrow' }, h('span', {}, '41% to miners')),
      h('div', { class: 'mg-node mg-node-pool' }, h('span', {}, 'Miner pool / day'), pool),
      h('div', { class: 'mg-split' },
        h('div', { class: 'mg-branch' },
          h('div', { class: 'mg-arrow' }, h('span', {}, '75%')),
          h('div', { class: 'mg-node mg-node-cap' }, capacity, h('b', {}, 'Split by load-tested units'), unit)),
        h('div', { class: 'mg-branch' },
          h('div', { class: 'mg-arrow' }, h('span', {}, '25%')),
          h('div', { class: 'mg-node mg-node-use' }, traffic, h('b', {}, 'Up to 70% of customer revenue'),
            h('small', {}, 'Your own traffic earns $0. Each customer counts for up to 25% of eligible revenue.')))),
      h('div', { class: 'mg-leftover' }, h('b', {}, 'From epoch 416198, half of unused funds burn and half roll over to eligible miners.'),
        ' Each eligible roster position can receive up to 10% of the rollover. Excess goes to other eligible positions. Any remainder burns. This cap leaves earned capacity and traffic pay unchanged.'));

    const body = h('tbody');
    const paintRows = () => body.replaceChildren(...RIGS.map(r => {
      if (p.unit == null) return h('tr', {}, h('th', { scope: 'row' }, r.name), h('td', {}, '—'),
        h('td', {}, range(r.rent[0] * 24, r.rent[1] * 24)), h('td', {}, '—'), h('td', {}, 'Awaiting unit price'));
      const earn = p.unit * r.units * util * uptime, lo = r.rent[0] * 24, hi = r.rent[1] * 24, netLo = earn - hi, netHi = earn - lo;
      const tone = netLo >= 10 ? 'ok' : netHi > 0 ? 'warn' : 'bad';
      const verdict = tone === 'ok' ? 'Profitable if you hold a position' : tone === 'warn' ? (netLo < 0 ? 'Break-even at best' : 'Thin margin') : 'Loses money';
      return h('tr', {}, h('th', { scope: 'row' }, h('b', {}, r.name), h('small', {}, r.sub)),
        h('td', {}, usd(earn)), h('td', {}, range(lo, hi), h('small', {}, range(r.rent[0], r.rent[1]) + '/hr')),
        h('td', { class: 'mg-' + tone }, h('b', {}, range(netLo, netHi))), h('td', { class: 'mg-' + tone }, verdict));
    }));
    paintRows();
    const utilSel = select({ label: 'Load test result', value: '1', onChange: v => { util = +v; paintRows(); },
      options: [['1', 'Passes at the GPU ceiling', 'Proves every stream the class can count', '100%'], ['0.75', 'Three quarters of the ceiling', 'e.g. a PRO 6000 proving 6 Qwen streams', '75%'], ['0.5', 'Half the ceiling', 'e.g. a PRO 6000 proving 4 Qwen streams', '50%'], ['0.25', 'A quarter of the ceiling', 'e.g. a 5090 proving 1 Qwen stream', '25%']]
        .map(([value, name, sub, aside]) => ({ value, name, sub, aside })) });
    const upSel = select({ label: 'Uptime', value: '1', onChange: v => { uptime = +v; paintRows(); },
      options: [['1', '100% uptime', 'Online every epoch'], ['0.98', '98% uptime', 'About 30 min offline a day'], ['0.9', '90% uptime', 'About 2.4 h offline a day']]
        .map(([value, name, sub]) => ({ value, name, sub })) });

    root.replaceChildren(
      h('div', { class: 'mg-card mg-pad' }, flow, stamp),
      h('div', { class: 'mg-card mg-mt' },
        h('div', { class: 'mg-cardhead' }, h('div', {}, h('h3', {}, 'One GPU setup, one day'), explanation),
          h('div', { class: 'mg-controls' }, utilSel, upSel)),
        h('div', { class: 'mg-scroll' }, h('table', { class: 'mg-table' },
          h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Setup'), h('th', { scope: 'col' }, 'Capacity pay'), h('th', { scope: 'col' }, 'Typical rent'), h('th', { scope: 'col' }, 'Net / day'), h('th', { scope: 'col' }, 'Verdict'))), body)),
        h('p', { class: 'mg-fine' }, 'Estimate, not a promise. Assumes you hold a position for every unit all day; without one, capacity pay is $0. Rent is what miners report paying.')),
      loadTestCard());

    async function refresh() {
      const e = await economics();
      p = unitPrice(e);
      emissions.textContent = e ? '≈ ' + usd(p.emissions, 0) : '—';
      pool.textContent = usd(p.pool, 0);
      capacity.textContent = e ? 'Capacity · ' + usd(p.capacity, 0) + '/day' : 'Capacity';
      traffic.textContent = e ? 'Traffic · up to ' + usd(p.usage, 0) + '/day' : 'Traffic';
      unit.textContent = 'Units depend on proven concurrency and GPU class.' +
        (p.unit == null ? '' : ' About ' + usd(p.unit, 2) + ' per unit per day at this quote.');
      explanation.textContent = p.unit == null ? 'Waiting for the roster unit price.' :
        'Capacity at ' + usd(p.unit, 2) + ' per unit per day. Traffic and rollover are extra.';
      const fresh = e && !quoteStale(e) && !e.demo;
      const label = !e ? 'Unavailable' : e.demo ? 'Sample' : fresh ? 'Latest epoch quote' : 'Last known quote';
      const detail = !e ? 'Pool quote unavailable. Retrying every minute.' : [
        e.tao_usd > 0 && 'TAO ' + usd(e.tao_usd, 2),
        e.capacity_units > 0 && e.capacity_units + ' target units',
        new Date(e.updated).toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
        !e.demo && 'Checks every minute',
      ].filter(Boolean).join(' · ');
      stamp.replaceChildren(h('span', { class: 'mg-tag ' + (fresh ? 'mg-tag-ok' : 'mg-tag-warn') }, label), detail);
      paintRows();
    }
    refresh();
    if (!forceMock) {
      const updateVisible = () => { if (!document.hidden && root.isConnected) refresh(); };
      setInterval(updateVisible, 60_000);
      document.addEventListener('visibilitychange', updateVisible);
    }
  }

  function loadTestCard() {
    return h('details', { class: 'mg-card mg-mt mg-more' },
      h('summary', {}, h('h3', {}, 'How load tests set your units'), h('span', { class: 'mg-muted' }, 'Ceilings per GPU class')),
      h('div', { class: 'mg-more-body' },
      h('p', { class: 'mg-muted' }, 'The gateway sends simultaneous synthetic requests to your miner and climbs (1, 2, 4, 6, 8, 12, 16…) until a level fails. A level passes only if every request completes, p95 time to first token stays within the bar, ', FLOORS, ', and sampled outputs match a referee. The highest passed level is your proven concurrency.'),
      h('div', { class: 'mg-scroll' }, h('table', { class: 'mg-table' },
        h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'GPU class (from the SSH check)'), h('th', { scope: 'col' }, 'Most units per GPU'), h('th', { scope: 'col' }, 'Qwen streams that count'))),
        h('tbody', {}, ...CEILINGS.map(([n, u, s]) => h('tr', {}, h('th', { scope: 'row' }, n), h('td', {}, String(u)), h('td', {}, String(s))))))),
      h('ul', { class: 'mg-list' },
        h('li', {}, 'An RTX 5090 proving 4 Qwen streams earns 1 unit. Proving 16 still earns 1: that is its ceiling.'),
        h('li', {}, 'An RTX PRO 6000 proving 8 Qwen streams earns 2 units; proving 6 earns 1.5.'),
        h('li', {}, 'A single B300 proving 8 GLM streams earns the full 4 units of a GLM position.')),
      h('p', { class: 'mg-small mg-mt-s' }, h('b', {}, 'Re-tests are random, '), 'every 12 to 24 hours and after any hardware change. A failed re-test lowers your units.')));
  }

  // Pilot miners have no verified slots. Count online hotkeys once, including
  // those promoted to regular service. Never infer paid units from a connection.
  function deepSeekOnline(board) {
    if (!Array.isArray(board?.miners) || board.mock) return 'Miner count unavailable';
    const online = new Map();
    for (const m of board.miners) {
      if (m?.online && m.hotkey && Array.isArray(m.models) && m.models.some(isDeepSeek)) online.set(m.hotkey, m.uid);
    }
    const uid = online.size === 1 ? online.values().next().value : null;
    return online.size + (online.size === 1 ? ' miner online' : ' miners online') +
      (Number.isInteger(uid) ? ' · UID ' + uid : '');
  }
  const pilotLabels = [], launchLabels = [];
  function launchLabel(field, tag, cls) {
    const node = h(tag, { class: cls }, field === 'tag' ? 'Open tier' : 'Checking launch status…');
    launchLabels.push({ field, node });
    return node;
  }
  const positionsLabel = (primary, reserve) =>
    primary + (primary === 1 ? ' primary' : ' primaries') + ' + ' + reserve + (reserve === 1 ? ' reserve' : ' reserves');
  function launchCapacity(status) {
    const {launch_primary: primary, launch_reserve: reserve, units_per_position: units} = status;
    if (![primary,reserve,units].every(n => Number.isSafeInteger(n) && n > 0)) return '';
    return 'Up to ' + (primary + reserve) * units + ' units total · ' + positionsLabel(primary, reserve) + ' · Up to ' + units + ' units each.';
  }
  function launchText(board) {
    const status = board?.deepseek_launch;
    if (board?.mock || !status || !isDeepSeek(status.model))
      return {tag: 'Open tier', details: 'Launch status unavailable. Check again before renting hardware.'};
    if (status.phase === 'standard') return {tag: 'Open tier', details:
      'The launch offer has ended. New rosters require 100 qualifying requests and 72 hours of uptime for capacity vesting.'};
    const active = status.phase === 'active' && Number.isFinite(Date.parse(status.ends_at));
    const when = active ? 'For rosters prepared before ' + new Date(status.ends_at).toISOString().slice(0,16).replace('T',' ') + ' UTC' :
      'For 7 days after the first independent load test passes';
    return {tag: active ? 'Open tier · Launch live' : 'Open tier · Awaiting peer test',
      details: when + ', qualify with 50 funded requests instead of 100. Capacity credits vest after 24 clean hours instead of 72. ' + launchCapacity(status) + ' All other checks apply.'};
  }
  function updateNetwork(board) {
    const text = deepSeekOnline(board);
    for (const label of pilotLabels) label.textContent = text;
    const launch = launchText(board);
    for (const {field, node} of launchLabels) node.textContent = launch[field];
  }
  function pilotCount() {
    const label = h('span', { class: 'mg-pilot-count' }, 'Checking miners…');
    pilotLabels.push(label);
    return label;
  }
  function setupLink() {
    return h('a', { href: deepSeekGuide, target: '_blank', rel: 'noopener' }, 'DeepSeek setup guide ↗');
  }
  function renderPilot(root) {
    const info = model(DEEPSEEK);
    root.replaceChildren(h('article', { class: 'mg-card mg-pad mg-pilot' },
      h('div', { class: 'mg-pilot-head' }, launchLabel('tag', 'span', 'mg-chip mg-warn'), pilotCount()),
      h('h3', {}, info.name),
      h('p', {}, info.hw + ', at least 512 GiB of RAM and 600 GB of free NVMe storage.'),
      h('p', { class: 'mg-muted' }, 'Each load test needs a different operator with the same GPU count. Verified miners can earn traffic emissions on eligible funded requests before getting a seat.'),
      launchLabel('details', 'p', 'mg-status mg-status-warn'),
      h('p', { class: 'mg-small' }, 'Unverified pilot requests earn no emissions or roster credit. A seat and earnings are never guaranteed.'),
      h('div', { class: 'mg-pilot-links' }, setupLink(), h('span', { class: 'mg-small' }, 'Miner ID ', h('code', {}, DEEPSEEK)))));
  }
  function renderPilotSummary(root) {
    root.replaceChildren(h('div', { class: 'mg-card mg-pad mg-pilot-summary' },
      h('a', { href: '#deepseek' }, deepSeekTitle), pilotCount(),
      h('span', { class: 'mg-muted' }, 'Only verified traffic counts toward the demand chart and emissions.')));
  }

  /* ---------- 2. Should I rent a GPU? ---------- */
  // Before enrollment the gateway deliberately omits the model from targets.
  // Keep planned capacity separate from actual term totals and projections.
  function deepSeekWaitingCard(launch) {
    if (!isDeepSeek(launch?.model)) return null;
    const waiting = launch.phase === 'awaiting_peer_test';
    const offer = (waiting || launch.phase === 'active') && launchCapacity(launch);
    const reason = waiting
      ? 'Waiting for an independent load test. Two operators need matching GPU counts and different IPs.'
      : 'No paid DeepSeek positions in this term. Check the next preview before renting.';
    return h('article', { class: 'mg-card mg-pad mg-model mg-waiting' },
      h('div', { class: 'mg-model-head' },
        h('div', {}, h('h3', {}, deepSeekTitle), h('p', { class: 'mg-muted' }, model(DEEPSEEK).hw)),
        h('div', { class: 'mg-big' }, h('b', {}, '0'), h('small', {}, 'units open'))),
      offer ? h('p', { class: 'mg-small' }, 'Planned launch · ' + offer) : null,
      h('div', { class: 'mg-status mg-status-warn' }, reason),
      h('div', { class: 'mg-tiers' }, h('span', { class: 'mg-chip' }, 'Open tier only'), setupLink()));
  }
  async function renderRent(root) {
    root.replaceChildren(h('p', { class: 'mg-muted' }, 'Loading roster capacity…'));
    const r = forceMock ? MOCK.roster() : await once('roster', () => get(API.capacity));
    const pl = r.preview || r.upcoming || r.active;
    if (!pl?.targets || !pl.members) {
      root.replaceChildren(h('p', { class: 'mg-muted' }, 'Roster capacity is unavailable. Please check again before renting.'));
      return;
    }
    const label = r.mock ? 'Sample data' : pl === r.preview ? (r.preview_frozen ? 'Published roster' : 'Provisional preview') : planLabel(r);
    const rows = rosterRows(pl).filter(x => x.total > 0);
    const card = r => {
      const info = model(r.model);
      const intro = isDeepSeek(r.model) && pl.targets.find(t => t.model === r.model && t.tier === 'open' && t.launchStartedAt);
      const count = intro ? pl.members.filter(m => m.model === r.model).length : 0;
      // A partially proven seat cannot be split into another position.
      const vacancies = intro ? Math.max(0, intro.primary + intro.reserve - count) : 0;
      const open = intro ? Math.min(r.total - r.filled, vacancies * intro.gpuUnits) : r.total - r.filled;
      const status = open === 0
        ? h('div', { class: 'mg-status mg-status-bad' }, intro ? 'All launch positions are assigned.' : 'Full. All units are assigned.')
        : h('div', { class: 'mg-status mg-status-warn' }, intro
          ? `${vacancies} launch ${vacancies === 1 ? 'position' : 'positions'} available. Each can hold up to ${intro.gpuUnits} proven units.`
          : 'Check your tier below. Unassigned units do not guarantee a paid position.');
      const tierLine = intro ? h('div', { class: 'mg-tiers' }, h('span', {class:'mg-chip'}, 'Open · ' + positionsLabel(intro.primary, intro.reserve))) : r.tiers ? h('div', { class: 'mg-tiers' }, ...['zdr', 'open'].filter(t => r.tiers[t]).map(t => {
        const x = r.tiers[t], left = x.total - x.filled;
        return h('span', { class: 'mg-chip ' + (left <= 0 ? 'mg-bad' : 'mg-ok') }, (t === 'zdr' ? 'ZDR' : 'Open') + ': ' + (left <= 0 ? 'full' : left + ' open'), ' · ', `${x.filled}/${x.total} units`);
      })) : h('div', { class: 'mg-tiers' }, h('span', { class: 'mg-chip' }, 'ZDR / Open split comes with the assignments'));
      const bar = h('div', { class: 'mg-bar', 'aria-hidden': 'true' },
        h('i', { class: 'on', style: `width:${100 * r.filled / r.total}%` }));
      return h('article', { class: 'mg-card mg-pad mg-model mg-' + (open ? 'open' : 'full') },
        h('div', { class: 'mg-model-head' }, h('div', {}, h('h3', {}, info.name), h('p', { class: 'mg-muted' }, info.hw)),
          h('div', { class: 'mg-big' }, h('b', {}, open), h('small', {}, open === 1 ? 'unit open' : 'units open'))),
        bar, h('p', { class: 'mg-small' }, `${r.filled} of ${r.total} units assigned` + (isDeepSeek(r.model) ? ' in Open' : ' across both tiers')), status, tierLine);
    };
    root.replaceChildren(...[
      h('p', { class: 'mg-stamp' }, h('span', { class: 'mg-tag' }, label, pl.epoch ? ' · Term ' + pl.epoch : ''), ' ', pl.preparedAt ? 'Updated ' + et(pl.preparedAt) : ''),
      h('p', { class: 'mg-fine' }, 'One miner can hold multiple units. Published rosters are fixed. Check your hotkey below for your current assignment.'),
      rows.length ? null : h('p', { class: 'mg-status mg-status-warn mg-mt-s' }, 'No positions are published right now. Wait for the next preview before renting.'),

      h('div', { class: 'mg-grid' }, ...rows.map(card),
        !r.mock && !rows.some(row => isDeepSeek(row.model)) ? deepSeekWaitingCard(r.deepseek_launch) : null),
      h('p', { class: 'mg-fine' }, `Positions follow demand and grow when paid demand stays above ${RULES.growAbove * 100}% of capacity. Nobody is guaranteed one, so check before you rent.`)].filter(Boolean));
  }

  /* ---------- 3. Where do I stand? ---------- */
  function renderStand(root) {
    const input = h('input', { class: 'mg-input', id: 'mg-hk', placeholder: 'Paste your hotkey (5F…)', autocomplete: 'off', spellcheck: 'false', required: true, maxlength: 48, 'aria-label': 'Miner hotkey' });
    const out = h('div', { class: 'mg-stand-out', 'aria-live': 'polite' });
    const form = h('form', { class: 'mg-find', onsubmit: ev => { ev.preventDefault(); check(input.value.trim(), out); } },
      input, h('button', { class: 'mg-btn mg-btn-primary', type: 'submit' }, 'Check my miner'));
    root.replaceChildren(h('div', { class: 'mg-card mg-pad' }, form,
      h('p', { class: 'mg-small mg-muted' }, 'Public data only, no sign-in. ', h('button', { type: 'button', class: 'mg-link', onclick: () => { input.value = MOCK.hotkey; check(MOCK.hotkey, out, true); } }, 'See an example')), out));
    const fromUrl = () => {
      const pre = new URLSearchParams(location.hash.split('?')[1] || location.search).get('hotkey');
      if (pre && HK.test(pre) && pre !== input.value) { input.value = pre; check(pre, out); }
    };
    addEventListener('hashchange', fromUrl);
    standers.push(hk => { if (hk !== input.value) { input.value = hk; check(hk, out); } });
    fromUrl();
  }
  const standers = [];

  const latestLookup = new WeakMap();
  async function check(hotkey, out, example) {
    const lookup = Symbol();
    latestLookup.set(out, lookup);
    if (!HK.test(hotkey)) { out.replaceChildren(h('p', { class: 'mg-status mg-status-bad' }, 'That is not a hotkey address. It starts with 5 and is 48 characters long.')); return; }
    out.replaceChildren(h('p', { class: 'mg-muted mg-mt' }, 'Checking ' + short(hotkey) + '…'));
    const mock = forceMock || example;
    const safe = (f, fb) => mock ? Promise.resolve(fb()) : f().catch(() => null);
    // An explicit recheck must not reuse page-load dispatch or position data.
    if (!mock) { cache.delete('lb'); cache.delete('roster'); }
    const [lb, hw, look, r, econ, acct] = await Promise.all([
      mock ? MOCK.leaderboard() : leaderboard(),
      safe(() => get(API.hardware(hotkey)), () => MOCK.hardware(hotkey)),
      safe(() => get(API.lookup(hotkey)), () => MOCK.lookup(hotkey)),
      mock ? MOCK.roster() : roster(),
      economics(),
      API.account ? safe(() => get(API.account(hotkey)), () => null) : null,
    ]);
    if (latestLookup.get(out) !== lookup) return;
    const miner = (lb.miners || []).find(m => m.hotkey === hotkey);
    const v2 = look && look.v2 || null;
    const evidence = (look?.evidence || []).slice().sort((a, b) => (b.progress || b).requests - (a.progress || a).requests);
    const ev = evidence[0];
    const pl = plan(r), member = (pl.members || []).find(m => m.hotkey === hotkey);
    const p = unitPrice(econ);
    const items = [];
    const add = (state, title, detail, fix) => items.push({ state, title, detail, fix });

    // Registered and online
    const connection = hw?.connection || acct?.connection || lb.connections?.find(c => c.hotkey === hotkey)?.status;
    if (connection && connection !== 'verified') {
      add('ok', 'Registered on SN132', 'Signed miner session connected.');
      if (connection === 'awaiting_ssh') add('warn', 'Connected, awaiting SSH hardware check',
        hw?.ok ? 'Check that the signed GPU count matches the registered devices and the result is current.' : 'No customer traffic until hardware passes.');
      else if (connection === 'missing_device_count' || connection === 'device_count_mismatch') {
        const count = hw?.gpus?.length;
        const devices = count === 4 || count === 8 ? Array.from({length: count}, (_, i) => i).join(',') : '<device indices>';
        add('warn', connection === 'missing_device_count' ? 'SSH passed · signed GPU count missing' : 'SSH passed · GPU count mismatch',
          'Update kitani-miner and restart only the connector with --gpu-work-devices ' + devices + ' for the registered GPUs.');
      } else if (connection === 'hardware_verified') add('warn', 'Online · SSH verified', 'Launch traffic only. Model verification is pending.');
      else add('warn', 'Connected · SSH verified', 'Awaiting model verification.');
    } else if (!miner && acct?.registered === false) add('bad', 'Not registered on SN132', 'Check the hotkey and network before registering.');
    else if (!miner) add('warn', acct?.registered ? 'Registered on SN132' : 'No current gateway session',
      'Check the miner connection and admission logs. A missing leaderboard entry alone does not mean you need to register.');
    else add('ok', 'Registered on SN132', `UID ${miner.uid ?? '—'}${miner.gpu ? ' · ' + miner.gpu.replace('rtxpro', 'RTX PRO ').replace('rtx', 'RTX ') : ''}${miner.models && miner.models.length ? ' · ' + miner.models.map(x => model(x).name).join(', ') : ''}`);

    // SSH hardware
    if (!hw || hw.checked === false) add(connection ? 'warn' : 'bad', 'SSH hardware check', 'No passing SSH hardware check on record.',
      [h('span', {}, 'Create the restricted checker login and register your GPUs (setup step 2):'), code('kitani-miner-hardware register --wallet <wallet> --hotkey <hotkey> \\\n  --host <public ip> --port 22 --user kitani-check \\\n  --gpu GPU-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx --inference-port 8000')]);
    else {
      const age = hw.checked_at ? (Date.now() - new Date(hw.checked_at)) / 36e5 : 0;
      if (!hw.ok) add('bad', 'SSH hardware check', 'Last check failed: ' + (hw.failures || []).join(', '), [h('span', {}, 'Fix the listed failure and re-register. Exact meaning of each failure: '), h('a', { href: 'https://github.com/kitani-inc/kitani-subnet/blob/main/docs/HARDWARE.md', target: '_blank', rel: 'noopener' }, 'HARDWARE.md')]);
      else if (age > 24) add('bad', 'SSH hardware check', `Passed, but ${Math.round(age)} hours ago. Positions need a pass from the last 24 hours.`, [h('span', {}, 'Make sure the kitani-check login still accepts the key, then re-register to trigger a new check.')]);
      else add('ok', 'SSH hardware check', `Passed ${hw.checked_at ? et(hw.checked_at) : ''}${hw.gpus && hw.gpus.length ? ' · ' + hw.gpus.length + '× ' + hw.gpus[0].name.replace('NVIDIA ', '') : ''}`);
    }

    if (connection !== 'verified' && !Object.keys(miner?.slots || {}).some(isDeepSeek) && (miner?.models?.some(isDeepSeek) ||
      lb.connections?.some(c => c.hotkey === hotkey && isDeepSeek(c.model)))) {
      add('info', deepSeekTitle, 'Pilot requests earn no emissions or roster credit. The gateway must verify the model before regular load tests can start.', [setupLink()]);
      return showChecks(out, items, hotkey, mock);
    }

    // Load test (v2): v2.load_test, else the busiest evidence row's.
    const lt = v2 && v2.load_test || ((look && look.evidence) || []).map(e => e.load_test).find(Boolean) || null;
    if (!lt || !lt.last_test_at) add(lt && lt.note ? 'bad' : 'warn', 'Load test', lt?.note || 'No load test on record yet.',
      [h('span', {}, 'Stay online with a passing SSH check and leave enough free capacity for the gateway to test your miner.')]);
    else {
      const proven = +lt.proven_concurrency || 0, u = +lt.units || 0, cap = lt.ceiling_units;
      const detail = `Proven ${proven} concurrent stream${proven === 1 ? '' : 's'}${lt.model ? ' on ' + model(lt.model).name : ''} · ${u.toLocaleString('en-US', { maximumFractionDigits: 3 })} unit${u === 1 ? '' : 's'}${cap != null ? ' of a ' + cap + '-unit ceiling' : ''} · last test ${et(lt.last_test_at)}${lt.note ? ' · ' + lt.note : ''}`;
      const retry = lt.note === 'output_mismatch'
        ? 'Output differed from the reference. Check the pinned weights and serving configuration. A first mismatch after a pass on the same hardware is eligible for retry after 30 minutes.'
        : (lt.note === 'decode_below_floor'
          ? 'Generation was too slow at the gateway. Check sustained token speed, GPU load and connection stability.'
          : 'Check the pinned configuration and available GPU memory.') + ' Routine retests are scheduled 12–24 hours after a conclusive result. Busy miners may wait longer.';
      if (proven <= 0) add('bad', 'Load test', detail, [h('span', {}, retry)]);
      else add(cap != null && u < cap ? 'warn' : 'ok', 'Load test', detail, cap != null && u < cap ? [h('span', {}, 'Below your GPU ceiling. Raise the max concurrent requests your miner advertises if the GPU can hold the decode floor; the next random re-test can credit more from the following term.')] : null);
    }

    // Version
    if (miner && (!connection || connection === 'verified')) {
      const minV = lb.version_policy && lb.version_policy.minimum || RULES.minVersion;
      if (vcmp(miner.miner_version, minV) < 0) add('bad', 'Miner version ' + minV + ' or newer', `You run ${miner.miner_version || 'an unknown version'}. Outdated miners lose 50% of their pay.`,
        [h('span', {}, 'Upgrade, then restart the miner:'), code('pip install -U "kitani-miner @ git+https://github.com/kitani-inc/kitani-subnet-miner.git@558344fdb795e79a45c423cbb154136063177302"')]);
      else add('ok', 'Miner version', `v${miner.miner_version} (minimum ${minV})`);
      // Liveness
      if (!miner.online) add('bad', 'Online now', 'The gateway does not see this miner connected.', [h('span', {}, 'Start the miner and wait for '), h('code', {}, 'admitted'), h('span', {}, ' in its log. If it says '), h('code', {}, 'deny'), h('span', {}, ', the reason follows it.')]);
      else if (miner.draining) add('warn', 'Online now', 'Connected but draining: it takes no new requests.', [h('span', {}, 'Restart without --drain to serve again.')]);
      else add('ok', 'Online now', `Connected${miner.online_since ? ' since ' + et(new Date(miner.online_since).toISOString()) : ''}${miner.last_uptime != null ? ' · last epoch uptime ' + pct(miner.last_uptime) : ''}`);
    }

    // Uptime vesting (v2)
    if (v2 && v2.vesting) {
      const vh = Math.min(v2.vesting.hours, v2.vesting.of);
      add(vh >= v2.vesting.of ? 'ok' : 'warn', `Uptime vesting: ${Math.floor(vh)}/${v2.vesting.of} hours`,
        [h('div', { class: 'mg-progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': v2.vesting.of, 'aria-valuenow': Math.floor(vh) }, h('i', { style: `width:${vh / v2.vesting.of * 100}%` })),
          h('span', {}, v2.uptime_7d != null ? '7-day uptime ' + pct(v2.uptime_7d) : '')],
        [h('span', {}, 'Capacity credit requires a paid position. A gated epoch or uptime below 85% resets the streak and forfeits pending credit. Eligible traffic pays separately.')]);
    }

    // KYC / tier
    const kyc = v2 && v2.kyc || (acct && acct.zdr ? (acct.zdr.approved ? 'verified' : acct.zdr.application ? 'pending' : 'none') : null);
    const tier = v2 && v2.tier || (miner && miner.tier === 'private' ? 'zdr' : null);
    if (kyc === 'verified') add('ok', 'Sumsub and operator agreement (ZDR)', 'Verified. This hotkey can hold ZDR or Open positions.');
    else add('info', 'Sumsub and operator agreement (ZDR only)', kyc === 'pending' ? 'Your verification is in review. Meanwhile you can still hold an Open position.' : kyc === 'none' ? 'Not verified. That is fine for Open positions: they need no KYC.' : 'Open positions need no KYC. ZDR status is shown on the provider portal.',
      [h('span', {}, 'Only if you want ZDR positions: '), h('a', { href: 'https://provider.kitani.ai/#zdr' }, 'verify with Sumsub and sign the operator agreement'), h('span', {}, ' (one person, one coldkey).')]);

    for (const [id, q] of Object.entries(miner?.dispatch_qualification || {})) {
      add(q.deprioritized ? 'bad' : 'ok', 'Dispatch health · ' + model(id).name, dispatchCard(q));
    }

    // The request count and measured pace use different rolling windows.
    if (!ev) add('warn', 'Qualification', look?.status || 'Qualification data unavailable. Check again later.');
    for (const row of evidence) {
      const details = qualificationCard(row);
      if (row === evidence[evidence.length - 1]) details.push(h('div', { class: 'mg-trial-foot' },
        'Only completed, funded customer requests count. Free traffic, miner-linked jobs and probes can appear in logs without advancing this counter. Estimates use the last 24 hours of activity. Reaching the minimum makes you eligible for consideration if all other checks pass.'));
      const sample = row.progress || row;
      const timing = row.normalized_ttft_ms;
      if (Number.isFinite(timing?.p95)) details.push(h('div', {}, 'Normalized p95 first token · ' + Math.round(timing.p95) + ' ms / ' + timing.bar_p95 + ' ms'));
      const scores = [['Uptime', row.uptime_7d], ['SSH', row.ssh_pass_rate_7d], ['GPU work', row.gpu_work_rate_7d]]
        .filter(([, value]) => Number.isFinite(value)).map(([label, value]) => label + ' ' + (100 * value).toFixed(2) + '%');
      if (scores.length) details.push(h('div', {}, '7-day ranking · ' + scores.join(' · ')));
      if (timing?.p95 > timing?.bar_p95) details.push(h('div', {}, 'Check prompt processing speed and queueing under load.'));
      const poorQuality = sample.requests > 0 && ((Number.isFinite(sample.success) && sample.success < RULES.minCompleted) ||
        (sample.p95_completion_seconds ?? sample.p95Seconds) > RULES.maxP95);
      const blocked = poorQuality || timing?.p95 > timing?.bar_p95 || (row.qualified === false && sample.requests >= sample.required_requests && !row.load_test?.proven_concurrency);
      add(blocked ? 'bad' : row.qualified ? 'ok' : 'warn', 'Qualification · ' + model(row.model).name, details,
        poorQuality ? [h('span', {}, 'Aim for at least 99% completion and p95 completion within 180s. Check for timeouts or lower concurrency.')] : null);
    }

    // Rank / position
    if (member) add('ok', 'Paid-roster position', `${member.role === 'primary' ? 'Primary' : 'Paid reserve'} position on ${model(member.model).name} · ${member.units} unit${member.units === 1 ? '' : 's'} · ${planLabel(r)}`);
    else if (v2 && v2.rank) add('info', `No current seat · Rank #${v2.rank.rank} on ${model(v2.rank.model).name} · ${v2.tier === 'zdr' ? 'ZDR' : 'Open'} tier`,
      [v2.rank.weakest_holder_gap && h('div', {}, 'Gap to weakest qualified preview holder · ' + v2.rank.weakest_holder_gap),
        h('div', {}, rankAdvice(v2.rank.weakest_holder_gap)),
        v2.challenge ? `Challenge ${v2.challenge.paused ? 'paused during a vacancy' : 'in progress'} · ${v2.challenge.hours}/${RULES.challengeHours} hours.` : ''],
      [h('span', {}, v2.challenge?.paused ? 'Stay qualified. Progress is held for up to 3 hours. To resume, you must still outrank the weakest holder when the group fills.' : 'One miner can hold multiple units. Rank alone does not secure a seat. Published rosters are fixed. To challenge a full group, stay qualified and ahead of its weakest holder for 24 hours.')]);
    else add('info', 'Rank and position', 'No published position for this hotkey. Ranking uses 7-day uptime, then SSH history, then verified GPU work.');
    for (const term of new Set([r.upcoming, r.preview])) {
      if (!term || term.epoch === pl.epoch || !term.epoch) continue;
      const award = term.members?.find(m => m.hotkey === hotkey);
      const published = term === r.upcoming || r.preview_frozen;
      add('info', `${published ? 'Published roster' : 'Provisional preview'} · Term ${term.epoch}`,
        award ? `${model(award.model).name} · ${award.tier === 'zdr' ? 'ZDR' : 'Open'} · ${award.units} unit${award.units === 1 ? '' : 's'}` : 'No position assigned for this term.');
    }

    // Projected
    const units = member ? member.units : v2 && v2.position ? v2.position.units : lt && lt.units > 0 ? +lt.units : ev ? model(ev.model).units : (miner && miner.models && miner.models[0] ? model(miner.models[0]).units : 1);
    if (units == null) {
      add('info', 'DeepSeek capacity', 'No paid capacity estimate is available for this model.');
      return showChecks(out, items, hotkey, mock);
    }
    const proj = v2 && v2.projected_usd_per_day;
    const projLine = proj ? `≈ ${usd(proj.capacity)} capacity + ${usd(proj.traffic)} traffic${proj.leftover ? ' + ' + usd(proj.leftover) + ' leftover' : ''} per day${proj.basis === 'if_assigned' || (!member && !(v2 && v2.position)) ? ' if you win a position' : ''}` : p.unit == null ? 'Unit price unavailable' : member || (v2 && v2.position) ? `≈ ${usd(p.unit * units)} per day capacity pay, plus traffic` : `If you win a position: ≈ ${usd(p.unit * units)} per day capacity pay. Until then: $0 capacity, traffic pay only`;
    add('info', 'Projected v2 earnings', projLine + (econ && quoteStale(econ) ? '. Based on the last known quote.' : '. Prices and units can change.'));

    showChecks(out, items, hotkey, mock);
  }
  function showChecks(out, items, hotkey, mock) {
    const bad = items.filter(i => i.state === 'bad').length, wait = items.filter(i => i.state === 'warn').length;
    out.replaceChildren(
      h('div', { class: 'mg-verdict mg-' + (bad ? 'bad' : wait ? 'warn' : 'ok') }, h('b', {}, bad ? `${bad} thing${bad > 1 ? 's' : ''} to fix` : wait ? `${wait} checks pending` : 'Everything checks out'), h('span', {}, ' · ' + short(hotkey)),
        mock ? h('span', { class: 'mg-tag' }, 'Sample data') : null),
      h('ul', { class: 'mg-check' }, ...items.map(i => h('li', { class: 'mg-' + i.state },
        mark(i.state), h('span', { class: 'mg-sr' }, { ok: 'Pass: ', bad: 'Fix: ', warn: 'In progress: ', info: 'Info: ' }[i.state]),
        h('div', {}, h('b', {}, i.title), i.detail ? h('div', { class: 'mg-detail' }, i.detail) : null,
          i.fix ? h('div', { class: 'mg-fix' }, h('strong', {}, i.state === 'bad' ? 'Fix: ' : 'Next: '), ...i.fix) : null)))));
  }
  function code(text) {
    const pre = h('pre', { class: 'mg-code' }, h('code', {}, text));
    const b = h('button', { type: 'button', class: 'mg-copy', 'aria-label': 'Copy command', onclick: async () => {
      try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch { b.textContent = 'Select and copy'; }
      setTimeout(() => (b.textContent = 'Copy'), 1500);
    } }, 'Copy');
    return h('div', { class: 'mg-codewrap' }, pre, b);
  }

  /* ---------- 4. Setup in 5 steps ---------- */
  function renderSetup(root) {
    const steps = [
      ['Install the miner and vLLM', 'On the GPU machine (Linux, Python 3.12+, NVIDIA Blackwell for the NVFP4 models). Pick a model with open positions first.', [
        h('p', { class: 'mg-small' }, 'GLM 5.3 Flash requires GLM5-Next support. Use vLLM 0.35.0 for the four-GPU example. For Qwen3.8, check the security and compatibility notes in the miner guide before changing runtimes. Follow the model table for Qwen4 and DeepSeek.'),
        code('python -m pip install "kitani-miner @ git+https://github.com/kitani-inc/kitani-subnet-miner.git@558344fdb795e79a45c423cbb154136063177302"\nkitani-miner-roster'),
        h('p', { class: 'mg-small' }, 'Serve the model with the exact config from the ', h('a', { href: 'https://github.com/kitani-inc/kitani-subnet/blob/main/docs/MINING.md#3-serve-a-model', target: '_blank', rel: 'noopener' }, 'model table'), '. Changing weights, revision or chat template fails verification.')]],
      ['Create the SSH check account', 'A non-root login that only Kitani\'s checker key can use. Required for every paid position, ZDR or Open.', [
        code('sudo useradd --create-home --shell /bin/sh --groups video kitani-check\nsudo install -d -m 700 -o kitani-check -g kitani-check /home/kitani-check/.ssh\nkitani-miner-hardware info --checker gateway/hwcheck/kitani_hwcheck.py'),
        h('p', { class: 'mg-small' }, 'Put the printed key line in ', h('code', {}, '/home/kitani-check/.ssh/authorized_keys'), ' (mode 600). Never on root.')]],
      ['Register your hotkey on SN132', 'One GPU = one hotkey. A multi-GPU model instance (GLM, 4 GPUs) is one hotkey.', [
        code('pip install bittensor-cli\nbtcli wallet new_coldkey --wallet.name miner\nbtcli wallet new_hotkey  --wallet.name miner --wallet.hotkey default\nbtcli subnet register --netuid 132 --wallet.name miner --wallet.hotkey default')]],
      ['Verify: start serving and pass the SSH check', 'Start the miner, then register the checker login. Look for admitted in the log within a minute.', [
        code('kitani-miner --tier open --wallet miner --hotkey default \\\n  --upstream http://127.0.0.1:8000 --model qwen/qwen4-35b-a3b=4'),
        code('kitani-miner-hardware register --wallet miner --hotkey default \\\n  --host <public ip or dns name> --port 22 --user kitani-check \\\n  --gpu GPU-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx --inference-port 8000'),
        h('p', { class: 'mg-small' }, 'Then check your hotkey under My miner. Everything should pass except qualification, which fills as paid requests arrive.')]],
      ['Optional: ZDR', 'Only for ZDR positions. Open positions need no KYC.', [
        h('p', {}, 'Verify your coldkey once with Sumsub and sign the operator agreement on the ', h('a', { href: 'https://provider.kitani.ai/#zdr' }, 'provider portal'), '. Then choose which hotkeys may serve ZDR requests.')]],
    ];
    root.replaceChildren(h('p', { class: 'mg-status mg-status-warn' },
      'Hosting DeepSeek V4.1 Flash 1214? Use the dedicated TP4 or TP8 instructions in the ', setupLink(),
      '. Only verified miners can earn emissions.'),
      h('ol', { class: 'mg-steps' }, ...steps.map(([t, lead, body], i) =>
      h('li', { class: 'mg-card mg-pad' }, h('span', { class: 'mg-num' }, String(i + 1)), h('div', { class: 'mg-stepbody' }, h('h3', {}, t), h('p', { class: 'mg-muted' }, lead), ...body)))));
  }

  /* ---------- 5. Timeline ---------- */
  // True when the live API's earliest_start disagrees with the published launch. The API date is never shown.
  async function scheduleDrift() {
    if (forceMock) return false;
    const r = await once('roster', () => get(API.capacity));
    if (!r || !r.earliest_start) return false;
    const api = new Date(r.earliest_start);
    return isFinite(api) && Math.abs(api - new Date(launch_())) > SCHEDULE_SLACK_MIN * 6e4;
  }
  /* ---------- 5b. Timeline render ---------- */
  function renderTimeline(root) {
    const now = Date.now();
    const next = TIMELINE.find(t => new Date(t.at) > now);
    const launch = TIMELINE.find(t => t.key === 'launch');
    const left = until(launch.at);
    const tick = h('b', { class: 'mg-count' }, left || 'Live');
    setInterval(() => { tick.textContent = until(launch.at) || 'Live'; }, 30_000);
    const note = h('p', { class: 'mg-status mg-status-warn mg-mt-s', role: 'status', hidden: true }, h('b', {}, 'Schedule being updated. '),
      'The live roster API has not caught up with the published dates yet. The dates on this page are the official ones.');
    scheduleDrift().then(d => { if (d) note.hidden = false; }, () => {});
    root.replaceChildren(
      h('div', { class: 'mg-card mg-pad mg-launch' }, h('div', {}, h('span', { class: 'mg-muted' }, 'v2 goes live'), h('strong', {}, et(launch.at))),
        h('div', {}, h('span', { class: 'mg-muted' }, left ? 'Starts in' : 'Status'), tick)),
      h('ol', { class: 'mg-timeline' }, ...TIMELINE.map(t => {
        const past = new Date(t.at) <= now, isNext = t === next;
        return h('li', { class: past ? 'past' : isNext ? 'next' : '' }, h('time', { datetime: t.at }, t.key ? et(t.at) : etDate(t.at)),
          h('div', {}, h('b', {}, t.title, isNext ? h('span', { class: 'mg-tag mg-tag-ok' }, 'Next') : past ? h('span', { class: 'mg-tag' }, 'Done') : null), h('p', { class: 'mg-muted' }, t.body)));
      })),
      note,
      h('p', { class: 'mg-fine' }, 'The only official schedule. If another date differs, this page is right.'));
  }

  /* ---------- 6. FAQ ---------- */
  function renderFaq(root) {
    const qa = [
      ['Is Sumsub per person or per coldkey?', 'One person = one Sumsub identity = one coldkey. Put all of your hotkeys under that one coldkey; a single Sumsub check covers every one of them. Your share is counted per person, not per hotkey or coldkey. Only ZDR positions need Sumsub.'],
      ['Does KYC matter if I am not doing ZDR?', 'No. Open positions need no KYC and no agreement. Only ZDR positions, which serve zero-data-retention customers, need Sumsub plus the operator agreement.'],
      ['Why do burns happen?', 'Running an outdated miner cuts your pay by 50% and burns the withheld amount. From epoch 416198, 50% of unused funds burn. Each eligible position can receive up to 10% of the remaining half. Any amount that cannot be redistributed under this cap burns.'],
      ['I am outside the US. Is latency a problem?', `Rarely. The bar is p95 completion under ${RULES.maxP95 / 60} minutes per request, and network distance adds well under a second. Ranking uses 7-day uptime, SSH history and verified GPU work, not ping. Requests that ask for the fastest miner may favour closer GPUs, which can lower traffic pay slightly.`],
      ['How many units does my GPU earn?', 'As many as it proves in the gateway\'s load test, up to its class ceiling: RTX 5090 1, RTX PRO 6000 or H100 2, H200 3, B200 or B300 4. One unit is 4 Qwen streams at once. A GPU that proves more than one unit fills several reference positions in the same model.'],
      ['How do load tests work?', `The gateway sends simultaneous synthetic requests and climbs until a level fails. A level passes only if every request completes, p95 time to first token is within the bar, it meets ${FLOORS}, and sampled outputs match a referee. Re-tests come at random every 12 to 24 hours and after any hardware change. A failed re-test lowers your units; real traffic never raises them.`],
      ['I have several GPUs. How does that work?', 'One GPU = one hotkey. There is no per-operator cap. Hotkeys on one IP, coldkey or person are load-tested together, so one GPU cannot answer for two hotkeys.'],
      ['How does GLM 5.3 Flash work?', 'A full GLM position is 4 units at 8 streams at once. A single B300 that proves 8 GLM streams earns all 4. Four RTX 5090s also have a ceiling of 4, but earn only what they prove: 4 GLM streams is 2 units.'],
      ['How many Qwen positions are there?', 'It depends on demand. Position counts are sized from the last 7 days of paid traffic and change term to term. See the live open positions on this page for today\'s numbers.'],
      ['How do new miners qualify?', 'From epoch 416036, the gateway targets 5% of eligible paid demand for trials per model and tier, rising to 10% with vacancies. It prioritizes operators with fewer qualifying requests per online hour, then selects a hotkey. Free and miner-linked traffic do not count. Meeting the request minimum alone does not guarantee a position. Reliability, latency and load tests also matter.'],
      ['Why does my rank change?', 'Ranking compares seven-day uptime, SSH pass rate and verified GPU work, in that order. A temporary vacancy can pause an existing challenge for up to 3 hours. Paused time adds no progress.'],
      ['When do I start earning?', 'Traffic pay starts with eligible paid requests. Capacity pay requires a roster position and vests after ' + RULES.vestingHours + ' hours of uptime.'],
      ['How does vesting work? What does an outage cost?', `Capacity credit vests once a hotkey has run ${RULES.vestingHours} hours without an outage. An outage forfeits only that hotkey's still-pending credit: credit that already vested stays yours, and your other hotkeys are not affected.`],
      ['PRO 6000 Qwen4 checks failing?', 'The reference outputs are being re-taken with MTP off before launch. Keep MTP off per the published config.'],
      ['Can the split change after launch?', `Not for ${RULES.frozenMonths} months. 41% to miners, 75% capacity / 25% traffic is frozen until ${etDate(TIMELINE.find(t => t.key === 'frozen').at)}. Position counts can still grow with demand.`],
    ];
    root.replaceChildren(h('div', { class: 'mg-faq' }, ...qa.map(([q, a]) => h('details', { class: 'mg-card' }, h('summary', {}, q), h('p', {}, a)))));
  }
  const launch_ = () => TIMELINE.find(t => t.key === 'launch').at;

  /* ---------- sample data (clearly labelled wherever it shows) ---------- */
  const MOCK = {
    hotkey: '5HExampLeMinerHotkeyForTheGuide11111111111111111',
    leaderboard() {
      const ids = Object.keys(MODELS), miners = [];
      for (let i = 0; i < 58; i++) miners.push({ hotkey: '5Mock' + String(i).padStart(43, 'x'), uid: 10 + i, online: i % 9 !== 0, miner_version: i % 11 ? '0.2.5' : '0.2.4', tier: 'open', models: [ids[i % 7 < 3 ? 0 : i % 7 < 5 ? 1 : i % 7 === 5 ? 2 : i % 2 ? 3 : 4]], gpu: i % 4 ? 'rtx5090' : 'rtxpro6000', last_uptime: 0.98 });
      miners.push({ hotkey: MOCK.hotkey, uid: 87, online: true, miner_version: '0.2.5', tier: 'open', models: ['qwen/qwen4-35b-a3b-abliterated'], gpu: 'rtx5090', online_since: Date.now() - 31 * 36e5, last_uptime: 1 });
      return { mock: true, version_policy: { minimum: '0.2.5' }, miners };
    },
    roster() {
      const m = (model, primary, reserve, slots, units, fp, fr, zdr) => ({ model, primary, reserve, referenceSlots: slots, gpuUnits: units, filledPrimary: fp, filledReserve: fr,
        tiers: { zdr: { positions: zdr, filled: Math.min(zdr, fp + fr) }, open: { positions: primary + reserve - zdr, filled: Math.max(0, fp + fr - zdr) } } });
      const v1 = { preparedAt: new Date(Date.now() - 18 * 6e4).toISOString(), members: [], models: [
        m('qwen/qwen4-35b-a3b', 8, 2, 4, 1, 8, 2, 4), m('qwen/qwen4-35b-a3b-uncensored', 8, 2, 4, 1, 6, 0, 3),
        m('qwen/qwen4-35b-a3b-abliterated', 4, 1, 4, 1, 2, 0, 2), m('qwen/qwen3.8-27b-uncensored', 3, 1, 4, 1, 1, 0, 1), m('z-ai/glm-5.3-flash-uncensored', 4, 1, 8, 4, 1, 0, 2)] };
      const targets = [], members = [];
      for (const m of v1.models) for (const [tier, x] of Object.entries(m.tiers)) {
        targets.push({ model: m.model, tier, primary: x.positions, reserve: 0, gpuUnits: m.gpuUnits });
        if (x.filled) members.push({ model: m.model, tier, units: x.filled * m.gpuUnits });
      }
      return { mock: true, preview: { preparedAt: v1.preparedAt, targets, members } };
    },
    hardware: hk => ({ hotkey: hk, checked: true, mode: 'active', ok: true, failures: [], gpus: [{ name: 'NVIDIA GeForce RTX 5090' }], checked_at: new Date(Date.now() - 3 * 36e5).toISOString() }),
    lookup: hk => ({ hotkey: hk, evidence: [{ model: 'qwen/qwen4-35b-a3b-abliterated', progress: { requests: 87, required_requests: 100, qualification_rate_per_hour: 2.6, estimated_hours_remaining: 5,
      waiting_operators: 4, target_share: 0.05, last_qualifying_request_at: new Date(Date.now() - 18 * 6e4).toISOString(), observed_slots: 3, success: 0.996, p95_completion_seconds: 41 } }],
      v2: { tier: 'open', kyc: 'none', agreement: false, uptime_7d: 0.994, vesting: { hours: 41, of: 72 }, load_test: { model: 'qwen/qwen4-35b-a3b-abliterated', proven_concurrency: 4, units: 1, ceiling_units: 1, last_test_at: new Date(Date.now() - 9 * 36e5).toISOString(), note: null }, position: null, rank: { model: 'qwen/qwen4-35b-a3b-abliterated', rank: 3, positions: 5 }, challenge: null,
        projected_usd_per_day: { capacity: 28.1, traffic: 3.4, leftover: 1.2, basis: 'if_assigned' } } }),
  };

  /* ---------- styles ---------- */
  const CSS = `
.mg{--mg-ink:#f7f8f8;--mg-ink2:#d9dbe0;--mg-muted:#8a8f98;--mg-faint:#62666d;--mg-line:#232428;--mg-line2:#2e3035;--mg-well:#0c0c0e;
--mg-card:linear-gradient(180deg,#141517,#0f1012);--mg-shadow:inset 0 1px 0 rgb(255 255 255 / .06),0 2px 4px rgb(0 0 0 / .4),0 18px 36px -18px rgb(0 0 0 / .8);
--mg-accent:#f39a4f;--mg-field:#0d0e10;--mg-ok:#8bc4a6;--mg-warn:#d4b47b;--mg-bad:#f07b7d;--mg-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
color:var(--mg-ink2);font-size:14px;line-height:1.55}
.mg *{box-sizing:border-box}.mg h3{margin:0;color:var(--mg-ink);font-size:16px;font-weight:550;letter-spacing:-.015em}.mg p{margin:0}
.mg a{color:var(--mg-ink);text-decoration-color:var(--mg-line2);text-underline-offset:3px}.mg a:hover{text-decoration-color:var(--mg-accent)}
.mg code{font:12.5px/1.5 var(--mg-mono)}
.mg .mg-mt{margin-top:14px}.mg .mg-mt-s{margin-top:10px}
.mg-card{border:1px solid #000;border-radius:14px;background:var(--mg-card);box-shadow:var(--mg-shadow)}
.mg-pad{padding:20px}.mg-mt{margin-top:14px}.mg-mt-s{margin-top:10px}
.mg-muted{color:var(--mg-muted)}.mg-list{margin:12px 0 0;padding-left:18px;display:grid;gap:4px}.mg-list li{color:var(--mg-ink2)}.mg-small{font-size:12.5px;color:var(--mg-muted)}.mg-fine{margin-top:14px;max-width:86ch;color:var(--mg-muted);font-size:12.5px;line-height:1.6}.mg-fine b{color:var(--mg-ink2)}
.mg-ok{color:var(--mg-ok)}.mg-warn{color:var(--mg-warn)}.mg-bad{color:var(--mg-bad)}
.mg-tag{display:inline-flex;align-items:center;height:20px;padding:0 8px;margin-left:6px;border:1px solid var(--mg-line2);border-radius:999px;color:var(--mg-muted);font-size:11px;font-weight:510;vertical-align:1px;white-space:nowrap}
.mg-stamp .mg-tag:first-child{margin-left:0}
.mg-tag-ok{border-color:color-mix(in srgb,var(--mg-ok) 45%,transparent);color:var(--mg-ok)}.mg-tag-warn{border-color:color-mix(in srgb,var(--mg-warn) 45%,transparent);color:var(--mg-warn)}
.mg .mg-stamp{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-top:14px;color:var(--mg-muted);font-size:12.5px;line-height:20px}
.mg .mg-stamp .mg-tag{margin-left:0}
.mg-flow+.mg-stamp{justify-content:center;margin-top:18px}
/* flow diagram */
.mg-flow{display:flex;flex-direction:column;align-items:center;gap:0}
.mg-node{width:min(100%,420px);padding:14px 16px;border:1px solid var(--mg-line2);border-radius:12px;background:rgb(255 255 255 / .025);box-shadow:inset 0 1px 0 rgb(255 255 255 / .04);text-align:center}
.mg-node span{display:block;color:var(--mg-muted);font-size:12.5px}.mg-node b{display:block;color:var(--mg-ink);font-size:26px;font-weight:550;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.mg-node small{display:block;margin-top:6px;color:var(--mg-muted);font-size:12.5px;line-height:1.5}
.mg-node-pool{border-color:color-mix(in srgb,var(--mg-accent) 55%,transparent);box-shadow:0 0 0 4px color-mix(in srgb,var(--mg-accent) 8%,transparent)}
.mg-node-pool b{color:var(--mg-accent)}
.mg-node-cap b,.mg-node-use b{font-size:19px}
.mg-arrow{position:relative;display:flex;align-items:center;justify-content:center;height:44px;width:2px;background:linear-gradient(var(--mg-line2),var(--mg-accent))}
.mg-arrow::after{content:'';position:absolute;bottom:-1px;left:50%;width:8px;height:8px;border-right:2px solid var(--mg-accent);border-bottom:2px solid var(--mg-accent);transform:translate(-50%,0) rotate(45deg)}
.mg-arrow span{position:absolute;left:14px;white-space:nowrap;color:var(--mg-accent);font-size:12.5px;font-weight:550}
.mg-split{display:grid;grid-template-columns:1fr 1fr;gap:16px;width:100%;max-width:860px}
.mg-branch{display:flex;flex-direction:column;align-items:center}.mg-branch .mg-node{width:100%;height:100%}
.mg-leftover{margin-top:16px;width:100%;max-width:860px;padding:10px 16px;border:1px dashed var(--mg-line2);border-radius:12px;color:var(--mg-muted);font-size:13px;text-align:center;text-wrap:balance}
.mg-leftover b{color:var(--mg-ink)}
/* table */
.mg-cardhead{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:14px;padding:20px 20px 12px}
.mg-controls{display:flex;flex-wrap:wrap;gap:8px}.mg-controls .mg-sel{width:250px}
.mg-scroll{overflow-x:auto}
.mg-table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.mg table.mg-table{display:table;white-space:nowrap}.mg .mg-table thead{display:table-header-group}.mg .mg-table tbody{display:table-row-group}.mg .mg-table tr{display:table-row}
.mg-table th,.mg-table td{padding:12px 20px;border-top:1px solid var(--mg-line);text-align:left;vertical-align:top;white-space:nowrap}
.mg .mg-table th,.mg .mg-table td{background:none}
.mg-table thead th{color:var(--mg-muted);font-size:12px;font-weight:400;border-top:1px solid var(--mg-line);background:rgb(255 255 255 / .015)}
.mg-table tbody tr{transition:background-color .15s}.mg .mg-table tbody tr:hover>*{background:rgb(255 255 255 / .025)}
.mg-table th small,.mg-table td small{display:block;color:var(--mg-muted);font-size:12px;font-weight:400}
.mg-table tbody th b{color:var(--mg-ink);font-weight:550}
.mg-card .mg-fine{max-width:none;margin:0;padding:14px 20px 18px;border-top:1px solid var(--mg-line)}
/* catalog-row select */
.mg-sel{position:relative}
.mg-sel-trigger{display:flex;align-items:center;gap:10px;width:100%;min-height:42px;padding:6px 12px;border:1px solid var(--mg-line2);border-radius:10px;background:rgb(255 255 255 / .035);transition:border-color .15s;color:var(--mg-ink);font:inherit;text-align:left;cursor:pointer}
.mg-sel-trigger:hover{border-color:#45484e}.mg-sel-trigger[aria-expanded=true]{border-color:#5d6168}.mg-sel-trigger:focus-visible,.mg-sel-row:focus-visible{outline:2px solid var(--mg-accent);outline-offset:2px}
.mg-sel-text{display:flex;flex:1;flex-direction:column;min-width:0}.mg-sel-text b{overflow:hidden;color:var(--mg-ink);font-size:13px;font-weight:510;text-overflow:ellipsis;white-space:nowrap}
.mg-sel-text small{overflow:hidden;color:var(--mg-muted);font-size:12px;text-overflow:ellipsis;white-space:nowrap}
.mg-caret{flex:none;color:var(--mg-muted);transition:transform .12s}.mg-sel-trigger[aria-expanded=true] .mg-caret{transform:rotate(180deg)}
.mg-sel-card{position:absolute;z-index:40;top:calc(100% + 6px);left:0;min-width:100%;width:max-content;max-width:min(380px,calc(100vw - 32px));padding:4px;border:1px solid #000;border-radius:12px;
background:linear-gradient(180deg,#17181b,#111214);box-shadow:inset 0 1px 0 rgb(255 255 255 / .07),0 2px 4px rgb(0 0 0 / .45),0 24px 48px -14px rgb(0 0 0 / .8)}
.mg-sel-row{display:flex;align-items:center;gap:12px;min-height:34px;padding:8px 10px;border-radius:8px;cursor:default;outline:none}
.mg-sel-row+.mg-sel-row{box-shadow:0 -1px 0 #1f2023}.mg-sel-row:hover,.mg-sel-row:focus{background:rgb(255 255 255 / .05);box-shadow:none}
.mg-sel-row[aria-selected=true]{background:rgb(255 255 255 / .04)}.mg-sel-row[aria-selected=true] .mg-sel-text b::after{content:'  ✓';color:var(--mg-ink2)}
.mg-sel-aside{margin-left:auto;padding-left:8px;color:var(--mg-ink2);font-size:13px;font-variant-numeric:tabular-nums}
/* rent cards */
.mg-pilot{display:grid;gap:10px;margin-top:18px}
.mg-pilot h3{font-size:18px}
.mg-pilot-head,.mg-pilot-links,.mg-pilot-summary{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 18px}
.mg-pilot-count{font-size:13px;font-weight:510;font-variant-numeric:tabular-nums}
.mg-pilot-links{margin-top:4px;overflow-wrap:anywhere}
.mg-pilot-links a{color:var(--mg-accent);font-weight:510}
.mg-pilot-summary{margin-bottom:12px;font-size:13px}
.mg-pilot-summary .mg-muted{font-size:12px}
.mg-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px;margin-top:14px}
.mg-model{display:flex;flex-direction:column;gap:12px}
.mg-model-head{display:flex;justify-content:space-between;gap:12px}.mg-model-head p{margin-top:2px;font-size:12.5px}
.mg-big{text-align:right}.mg-big b{display:block;color:var(--mg-ink);font-size:30px;font-weight:550;line-height:1;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.mg-big small{color:var(--mg-muted);font-size:12px}
.mg-waiting .mg-big b{color:var(--mg-warn)}.mg-waiting a{font-size:12px;color:var(--mg-accent);align-self:center}
.mg-full .mg-big b{color:var(--mg-bad)}.mg-open .mg-big b{color:var(--mg-ok)}.mg-crowded .mg-big b{color:var(--mg-warn)}

.mg-bar{height:8px;border-radius:2px;background:#1d1e21;overflow:hidden}.mg-bar i{display:block;height:100%}.mg-big{flex:none}.mg-bar i.on{background:var(--mg-accent)}
.mg-full .mg-bar i.on{background:var(--mg-bad)}
.mg-status{position:relative;padding:10px 12px 10px 30px;border:1px solid var(--mg-line);border-radius:10px;color:var(--mg-ink2);font-size:13px;line-height:1.5}
.mg-status::before{content:'';position:absolute;left:13px;top:17px;width:6px;height:6px;border-radius:50%;background:var(--mg-muted)}
.mg-status b{font-weight:550}
.mg-status-ok{border-color:color-mix(in srgb,var(--mg-ok) 22%,var(--mg-line));background:color-mix(in srgb,var(--mg-ok) 6%,transparent)}.mg-status-ok b{color:var(--mg-ok)}.mg-status-ok::before{background:var(--mg-ok)}
.mg-status-warn{border-color:color-mix(in srgb,var(--mg-warn) 22%,var(--mg-line));background:color-mix(in srgb,var(--mg-warn) 6%,transparent)}.mg-status-warn b{color:var(--mg-warn)}.mg-status-warn::before{background:var(--mg-warn)}
.mg-status-bad{border-color:color-mix(in srgb,var(--mg-bad) 28%,var(--mg-line));background:color-mix(in srgb,var(--mg-bad) 7%,transparent)}.mg-status-bad b{color:var(--mg-bad)}.mg-status-bad::before{background:var(--mg-bad)}
.mg-tiers{display:flex;flex-wrap:wrap;gap:6px}
.mg-chip{display:inline-flex;align-items:center;min-height:24px;padding:2px 10px;line-height:1.4;border:1px solid var(--mg-line2);border-radius:999px;background:rgb(255 255 255 / .02);font-size:12px;color:var(--mg-muted);font-variant-numeric:tabular-nums}
.mg-chip.mg-ok{color:var(--mg-ok)}.mg-chip.mg-bad{color:var(--mg-bad);border-color:color-mix(in srgb,var(--mg-bad) 45%,transparent)}
/* stand */
.mg-find{display:flex;gap:8px}
.mg-input{flex:1;min-width:0;height:40px;padding:0 14px;border:1px solid var(--mg-line2);border-radius:10px;background:var(--mg-field);color:var(--mg-ink);font:13px var(--mg-mono);transition:border-color .15s}
.mg-input::placeholder{color:#6f737b}.mg-input:hover:not(:focus){border-color:#45484e}.mg-input:focus{outline:none;border-color:#5d6168}
.mg-btn{height:40px;padding:0 18px;border:1px solid #050506;border-radius:999px;color:#d9dbe0;cursor:pointer;background:linear-gradient(180deg,#2a2c31,#1a1b1e);box-shadow:inset 0 1px 0 rgb(255 255 255 / .1),0 1px 2px rgb(0 0 0 / .6);font:510 13px/1 inherit;font-family:inherit;white-space:nowrap;transition:transform .15s cubic-bezier(.2,.8,.2,1),background .15s,color .15s}
.mg-btn:hover{color:#fff;background:linear-gradient(180deg,#33353b,#202125)}
.mg-btn-primary{border-color:#a9abb1;color:#0b0c0e;background:linear-gradient(180deg,#fff 0%,#eceef1 55%,#d9dbe0 100%);box-shadow:inset 0 1px 0 #fff,inset 0 -2px 3px rgb(0 0 0 / .1),0 1px 1px rgb(0 0 0 / .55),0 4px 10px -2px rgb(0 0 0 / .55)}
.mg-btn-primary:hover{color:#0b0c0e;transform:translateY(-1px);background:linear-gradient(180deg,#fff 0%,#f3f4f6 55%,#e1e3e7 100%)}
.mg-btn:active{transform:translateY(1px)}
.mg-link{padding:0;border:0;background:none;color:var(--mg-ink);font:inherit;text-decoration:underline;text-decoration-color:var(--mg-line2);text-underline-offset:3px;cursor:pointer}
.mg-find+p{margin-top:10px}
.mg-verdict{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin-top:18px;padding:12px 14px;border-radius:10px;font-size:14px}
.mg-verdict.mg-ok{background:color-mix(in srgb,var(--mg-ok) 9%,transparent)}.mg-verdict.mg-warn{background:color-mix(in srgb,var(--mg-warn) 10%,transparent)}.mg-verdict.mg-bad{background:color-mix(in srgb,var(--mg-bad) 11%,transparent)}
.mg-verdict span{color:var(--mg-muted)}
.mg-check{margin:10px 0 0;padding:0;list-style:none}
.mg-check li{display:flex;gap:12px;padding:14px 4px;border-top:1px solid var(--mg-line);color:var(--mg-ink2)}
.mg-check li:first-child{border-top:0}
.mg-check b{color:var(--mg-ink);font-weight:550}
.mg-ico{display:flex;flex:none;margin-top:1px;color:var(--mg-muted)}.mg-ok>.mg-ico{color:var(--mg-ok)}.mg-bad>.mg-ico{color:var(--mg-bad)}.mg-warn>.mg-ico{color:var(--mg-warn)}
.mg-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.mg-trial{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,132px),1fr));gap:12px;margin:14px 0;padding:12px;border:1px solid var(--mg-line);border-radius:10px}
.mg-trial dt{font-size:12px}
.mg-trial dd{margin:3px 0 0;color:var(--mg-ink);font-size:16px;font-weight:550;font-variant-numeric:tabular-nums}
.mg-trial-note{margin-top:6px;color:var(--mg-ink2)}
.mg-trial-foot{margin-top:10px;font-size:12px}
.mg-check li>div{flex:1;min-width:0}
.mg-detail{margin-top:2px;color:var(--mg-muted);font-size:13px}
.mg-fix{margin-top:8px;padding:10px 12px;border-left:2px solid var(--mg-bad);border-radius:0 8px 8px 0;background:rgb(255 255 255 / .025);font-size:13px}
.mg-warn .mg-fix,.mg-info .mg-fix{border-left-color:var(--mg-line2)}.mg-fix strong{color:var(--mg-ink)}
.mg-fix .mg-codewrap{margin-top:8px}
.mg-progress,.mg-meter{position:relative;height:6px;margin:8px 0 6px;max-width:320px;border-radius:3px;background:#1d1e21}
.mg-progress i,.mg-meter i{position:absolute;inset:0 auto 0 0;border-radius:3px;background:var(--mg-accent)}
.mg-ok .mg-progress i,.mg-ok .mg-meter i{background:var(--mg-ok)}.mg-bad .mg-meter i{background:var(--mg-bad)}
.mg-meter b{position:absolute;top:-4px;width:2px;height:14px;background:var(--mg-ink2)}
/* code */
.mg-codewrap{position:relative;margin-top:10px}
.mg-code{margin:0;padding:12px 64px 12px 14px;overflow-x:auto;border:1px solid var(--mg-line);border-radius:10px;background:#0b0c0d;color:var(--mg-ink2)}
.mg-copy{position:absolute;top:8px;right:8px;height:24px;padding:0 10px;border:1px solid #050506;border-radius:999px;background:linear-gradient(180deg,#2a2c31,#1a1b1e);box-shadow:inset 0 1px 0 rgb(255 255 255 / .1),0 1px 2px rgb(0 0 0 / .6);color:#d9dbe0;font:510 11.5px/1 inherit;font-family:inherit;cursor:pointer;transition:background .15s,color .15s}
.mg-copy:hover{color:#fff;background:linear-gradient(180deg,#33353b,#202125)}
/* steps */
.mg-status+.mg-steps{margin-top:14px}
.mg-steps{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;margin:0;padding:0;list-style:none}
.mg-steps li{display:flex;gap:16px;min-width:0}
.mg-num{display:grid;place-items:center;flex:none;width:28px;height:28px;border:1px solid #050506;border-radius:50%;background:linear-gradient(180deg,#2a2c31,#1a1b1e);box-shadow:inset 0 1px 0 rgb(255 255 255 / .1),0 1px 2px rgb(0 0 0 / .6);color:#d9dbe0;font-weight:550;font-size:12.5px;font-variant-numeric:tabular-nums}
.mg-stepbody{flex:1;min-width:0}.mg-stepbody>p{margin-top:2px}.mg-stepbody>p.mg-small{margin-top:8px}
/* timeline */
.mg-launch{display:flex;flex-wrap:wrap;justify-content:space-between;gap:16px}
.mg-launch span{display:block;font-size:12.5px}.mg-launch strong{display:block;color:var(--mg-ink);font-size:24px;font-weight:550;letter-spacing:-.03em}
.mg-count{display:block;color:var(--mg-accent);font-size:24px;font-weight:550;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.mg-timeline{position:relative;margin:20px 0 0;padding:0 0 0 28px;list-style:none}
.mg-timeline::before{content:'';position:absolute;left:6px;top:18px;bottom:18px;width:2px;border-radius:1px;background:var(--mg-line)}
.mg-timeline li{position:relative;display:grid;grid-template-columns:220px 1fr;gap:2px 24px;padding:9px 0;line-height:22px}
.mg-timeline li::before{content:'';position:absolute;left:-28px;top:14px;width:14px;height:14px;border-radius:50%;border:2px solid var(--mg-line2);background:#08090a;box-sizing:border-box}
.mg-timeline li>div>b{display:flex;flex-wrap:wrap;align-items:center;gap:8px;color:var(--mg-ink);font-weight:510}.mg-timeline .mg-tag{margin-left:0}
.mg-timeline li.past::before{background:var(--mg-line2)}.mg-timeline li.next::before{border-color:var(--mg-accent);background:var(--mg-accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--mg-accent) 20%,transparent)}
.mg-timeline time{color:var(--mg-ink);font-weight:550;font-variant-numeric:tabular-nums}.mg-timeline li.past time,.mg-timeline li.past b{color:var(--mg-muted)}
/* faq */
.mg-more>summary{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:4px 16px;padding:18px 48px 18px 20px;cursor:pointer;list-style:none;position:relative}
.mg-more>summary::-webkit-details-marker{display:none}.mg-more>summary .mg-muted{font-size:13px}
.mg-more>summary::after,.mg-faq summary::after{content:'';position:absolute;right:20px;top:50%;width:7px;height:7px;margin-top:-6px;border-right:1.5px solid var(--mg-muted);border-bottom:1.5px solid var(--mg-muted);transform:rotate(45deg);transition:transform .2s cubic-bezier(.2,.8,.2,1)}
.mg-more[open]>summary::after,.mg-faq details[open] summary::after{transform:rotate(225deg);margin-top:-2px}
.mg-more-body{padding:0 20px 20px}.mg-more-body .mg-scroll{margin:14px -20px 0}
.mg-faq{display:grid;gap:8px}
.mg-faq details{padding:0}
.mg-faq summary{position:relative;padding:15px 44px 15px 18px;color:var(--mg-ink);font-weight:510;cursor:pointer;list-style:none;border-radius:14px;transition:background-color .15s}
.mg-faq summary:hover{background:rgb(255 255 255 / .02)}
.mg-faq summary::-webkit-details-marker{display:none}

.mg-faq details p{padding:0 18px 16px;color:var(--mg-ink2);max-width:80ch}
@media (max-width:720px){
.mg-split{grid-template-columns:1fr;gap:0}.mg-node b{font-size:22px}
.mg-controls,.mg-controls .mg-sel{width:100%}
.mg-find{flex-direction:column}.mg-btn{width:100%}
.mg-timeline li{grid-template-columns:1fr}
.mg-table th,.mg-table td{padding:10px 14px}
.mg-cardhead{padding:16px 14px 10px}.mg-pad{padding:16px}
.mg-grid{grid-template-columns:1fr}}
@media (prefers-reduced-motion:reduce){.mg-caret{transition:none}}`;

  const RENDER = { pay: renderPay, rent: renderRent, pilot: renderPilot, pilotSummary: renderPilotSummary, stand: renderStand, setup: renderSetup, timeline: renderTimeline, faq: renderFaq };
  function mount(opts) {
    API = Object.assign({
      leaderboard: '/v1/subnet/leaderboard', capacity: '/v1/subnet/leaderboard?view=capacity',
      lookup: hk => '/v1/subnet/leaderboard?view=capacity&hotkey=' + encodeURIComponent(hk),
      hardware: hk => '/v1/subnet/hardware/' + encodeURIComponent(hk), economics: '/v1/subnet/economics', account: null,
    }, opts && opts.api);
    if (!document.getElementById('mg-style')) document.head.append(h('style', { id: 'mg-style' }, CSS));
    for (const el of document.querySelectorAll('[data-mg]')) {
      const f = RENDER[el.dataset.mg]; if (!f) continue;
      el.classList.add('mg');
      Promise.resolve(f(el)).catch(err => { console.error(err); el.replaceChildren(h('p', { class: 'mg-status mg-status-bad' }, 'This section could not load. Refresh to try again.')); });
    }
    // The subnet page feeds its existing 30-second snapshot. The provider
    // portal uses its same-origin proxy only while the guide is visible.
    if (pilotLabels.length && !opts?.externalBoard) {
      let pending = false;
      const refresh = async () => {
        if (pending || document.hidden || !pilotLabels.some(el => el.getClientRects().length)) return;
        pending = true;
        try { updateNetwork(await get(API.leaderboard)); }
        catch { updateNetwork(null); }
        finally { pending = false; }
      };
      refresh();
      setInterval(refresh, 30_000);
      addEventListener('hashchange', refresh);
      document.addEventListener('visibilitychange', refresh);
    }
  }
  // check(hotkey) fills every "Where do I stand?" widget on the page, e.g. from another hotkey form.
  window.KitaniMinerGuide = { mount, updateNetwork, isDeepSeek, deepSeekTitle, RULES, TIMELINE, check: hk => { if (HK.test(hk)) standers.forEach(f => f(hk)); } };
})();
