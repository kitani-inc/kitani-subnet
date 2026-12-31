import { expect, test } from 'bun:test';
import { agreement, greedy, minerEffort, minerRequest, probeBody, type Position } from '../src/verify';
import { SpotChecker, type SpotStore } from '../src/spot';
import { makeFingerprint, toyGenerate } from './fake-miner';

const gen = (seed: string, n = 8, noise = 0) => toyGenerate(seed, 'customer prompt', n, noise);

test('agreement: same weights agree, other weights do not', () => {
  expect(agreement(gen('real'), gen('real')).pass).toBe(true);
  expect(agreement(gen('real'), gen('real', 8, 0.2)).pass).toBe(true);
  expect(agreement(gen('real'), gen('cheap')).pass).toBe(false);
});
test('agreement: a sampled (non-greedy) token inside the top-5 is fine and ends comparison', () => {
  const miner = gen('real');
  miner[2] = { ...miner[2], token: miner[2].top[3].token };      // customer sampled the 4th candidate
  const a = agreement(gen('real'), miner);
  expect(a).toMatchObject({ pass: true, compared: 3, outside: 0 });
});
test('agreement: a token outside the trusted top-5 fails', () => {
  const miner = gen('real'); miner[1] = { ...miner[1], token: 'never-predicted' };
  expect(agreement(gen('real'), miner)).toMatchObject({ pass: false, reason: 'token_outside_top5' });
});
test('agreement: no logprobs fails', () => {
  expect(agreement([], gen('real')).pass).toBe(false);
  expect(agreement(gen('real'), []).pass).toBe(false);
});

// A hub stand-in: each hotkey "runs" a seed and returns OpenAI chunks with logprobs.
function fakeHub(seeds: Record<string, string | null>, peers: string[]) {
  const calls: string[] = [];
  return { calls, ownerOf: (h:string) => h, peers: () => [...peers], collectIdlePeer: async (h: string, _origin: string, _tier: string, body: any, positions: number) => {
    calls.push(h);
    const seed = seeds[h];
    if (seed === null) throw new Error('down');
    const prompt = body.messages.at(-1).content;
    return toyGenerate(seed, prompt, Math.min(positions, 64)).map(p => ({ choices: [{ logprobs: { content: [{ token: p.token, top_logprobs: p.top }] } }] }));
  } } as any;
}
function fakeStore(eligible = (_: string) => true) {
  const records: [string, string, boolean, string?][] = [], credits: string[] = [];
  const store: SpotStore = { eligible: async h => eligible(h), record: async (h, k, ok, _m, d) => { records.push([h, k, ok, d]); },
    credit: async h => { credits.push(h); } };
  return { store, records, credits };
}
const req = { messages: [{ role: 'user', content: 'customer prompt' }], temperature: 0.7 };
const fp = makeFingerprint('m', 'real', 8);
const asChunks = (ps: Position[]) => ps.map(p => ({ choices: [{ logprobs: { content: [{ token: p.token, top_logprobs: p.top }] } }] }));
const make = (hub: any, s: SpotStore, reference?: string, knownAnswerRate = 0) =>
  new SpotChecker({ hub, store: s, fingerprints: new Map([['m', fp]]), rate: 1, knownAnswerRate, random: () => 0.5,
    reference: reference ? async (b: any) => asChunks(toyGenerate(reference, b.messages.at(-1).content, b.max_tokens)) : undefined });

test('honest miner, honest verifier: agreed, verifier credited', async () => {
  const hub = fakeHub({ V1: 'real', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
  expect(await make(hub, s.store).check('m', req, 'M', 'open', gen('real'))).toBe('agreed');
  expect(s.records).toEqual([['M', 'spot', true, undefined]]); expect(s.credits).toHaveLength(1);
});
test('a repeated disagreement with an agreeing second verifier is inconclusive without a reference', async () => {
  const hub = fakeHub({ V1: 'garbage', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
  const c = make(hub, s.store); (c as any).random = () => 0.99;   // shuffle keeps order: V1 first
  expect(await c.check('m', req, 'M', 'open', gen('real'))).toBe('inconclusive');
  expect(hub.calls).toEqual(['V1', 'V1', 'V2']);
  expect(s.records).toEqual([['M', 'spot', true, undefined]]);
  expect(s.credits).toEqual(['V2']);
});
test('a repeated verifier mismatch can gate when the reference independently contradicts the retry', async () => {
  const hub = fakeHub({ V1: 'garbage', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
  const c = make(hub, s.store, 'real'); (c as any).random = () => 0.99;
  expect(await c.check('m', req, 'M', 'open', gen('real'))).toBe('verifier_lied');
  expect(hub.calls).toEqual(['V1', 'V1', 'V2']);
  expect(s.records).toEqual([['M', 'spot', true, undefined], ['V1', 'verifier', false, 'contradicted_by_reference']]);
  expect(s.credits).toEqual(['V2']);
});
test('a mismatch that passes or loses idle capacity on retry cannot gate a verifier', async () => {
  for (const retry of ['real', null]) {
    const seeds = { V1: 'garbage' as string | null, V2: 'real' };
    const hub = fakeHub(seeds, ['V1', 'V2']), s = fakeStore();
    const collect = hub.collectIdlePeer;
    hub.collectIdlePeer = async (hotkey: string, ...args: unknown[]) => {
      if (hotkey === 'V1' && hub.calls.includes('V1')) seeds.V1 = retry;
      return collect(hotkey, ...args);
    };
    const c = make(hub, s.store, 'real'); (c as any).random = () => 0.99;
    expect(await c.check('m', req, 'M', 'open', gen('real'))).toBe('agreed');
    expect(hub.calls).toEqual(retry ? ['V1', 'V1'] : ['V1', 'V1', 'V2']);
    expect(s.records).toEqual([['M', 'spot', true, undefined]]);
  }
});
test('cheating miner: both verifiers disagree, reference confirms, miner gated', async () => {
  const hub = fakeHub({ V1: 'real', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
  expect(await make(hub, s.store, 'real').check('m', req, 'M', 'open', gen('cheap'))).toBe('miner_caught');
  expect(s.records).toEqual([['M', 'spot', false, 'reference_confirmed_mismatch']]);
  expect(s.credits.sort()).toEqual(['V1', 'V2']);
});
test('two colluding verifiers cannot frame an honest miner when a reference exists', async () => {
  const hub = fakeHub({ V1: 'evil', V2: 'evil' }, ['V1', 'V2']), s = fakeStore();
  expect(await make(hub, s.store, 'real').check('m', req, 'M', 'open', gen('real'))).toBe('verifier_lied');
  expect(s.records.filter(r => r[2] === false).map(r => r[0]).sort()).toEqual(['V1', 'V2']);
  expect(s.records).toContainEqual(['M', 'spot', true, 'reference_cleared']);
});
test('without a reference, two verifiers that agree with each other catch the miner', async () => {
  const hub = fakeHub({ V1: 'real', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
  expect(await make(hub, s.store).check('m', req, 'M', 'open', gen('cheap'))).toBe('miner_caught');
  expect(s.records).toEqual([['M', 'spot', false, 'verifiers_confirmed_mismatch']]);
});
test('Qwen4 peer agreement without a reference does not gate the serving miner', async () => {
  const hub = fakeHub({V1: 'real', V2: 'real'}, ['V1', 'V2']), s = fakeStore();
  expect(await make(hub, s.store).check('qwen/qwen4-35b-a3b', req, 'M', 'open', gen('cheap'))).toBe('unconfirmed');
  expect(s.records).toEqual([]);
});
test('without a reference, verifiers that also disagree with each other penalise nobody', async () => {
  const hub = fakeHub({ V1: 'real', V2: 'other' }, ['V1', 'V2']), s = fakeStore();
  const c = make(hub, s.store); (c as any).random = () => 0.99;
  expect(await c.check('m', req, 'M', 'open', gen('cheap'))).toBe('unconfirmed');
  expect(s.records).toEqual([]);
});
test('with no verifier available, the reference checks the miner directly', async () => {
  const s = fakeStore();
  expect(await make(fakeHub({}, []), s.store, 'real').check('m', req, 'M', 'open', gen('cheap'))).toBe('miner_caught');
  expect(s.records).toEqual([['M', 'spot', false, 'reference_confirmed_mismatch']]);
  const t = fakeStore();
  expect(await make(fakeHub({}, []), t.store, 'real').check('m', req, 'M', 'open', gen('real'))).toBe('reference_agreed');
});
test('ineligible (new or flagged) hosts are never verifiers', async () => {
  const hub = fakeHub({ V1: 'real' }, ['V1']), s = fakeStore(() => false);
  expect(await make(hub, s.store).check('m', req, 'M', 'open', gen('real'))).toBe('no_verifier');
  expect(hub.calls).toEqual([]);
});
test('known-answer tasks grade verifiers against the fingerprint', async () => {
  for (const [seed, outcome, ok] of [['real', 'known_answer_passed', true], ['lazy', 'known_answer_failed', false]] as const) {
    const hub = fakeHub({ V1: seed }, ['V1']), s = fakeStore();
    expect(await make(hub, s.store, undefined, 1).check('m', req, 'M', 'open', gen('real'))).toBe(outcome);
    expect(s.records[0].slice(0, 3)).toEqual(['V1', 'verifier', ok]);
  }
});
test('a second distinct complete mismatch is required to gate a verifier', async () => {
  for (const retry of ['real', null, 'lazy']) {
    const hub = fakeHub({V1:'lazy'}, ['V1']), s = fakeStore();
    const prompts:string[] = [];
    hub.collectIdlePeer = async (_h:string,_o:string,_t:string,body:any,n:number) => {
      const prompt=body.messages.at(-1).content;
      prompts.push(prompt);
      expect(s.records).toHaveLength(0);
      if (prompts.length===2 && !retry) throw Error('busy');
      return asChunks(toyGenerate(prompts.length===1?'lazy':retry!,prompt,n));
    };
    const outcome=await make(hub,s.store,undefined,1).check('m',req,'M','open',gen('real'));
    expect(new Set(prompts).size).toBe(2);
    expect(outcome).toBe(retry==='lazy'?'known_answer_failed':'unconfirmed');
    expect(s.records).toEqual(retry==='lazy'?[['V1','verifier',false,'known_answer_confirmed']]:[]);
    expect(s.credits).toHaveLength(0);
  }
});
test('one available probe cannot corroborate itself',async()=>{
  const hub=fakeHub({V1:'lazy'},['V1']), s=fakeStore();
  const checker=new SpotChecker({hub,store:s.store,fingerprints:new Map([['m',{...fp,probes:fp.probes.slice(0,1)}]]),rate:1,knownAnswerRate:1});
  expect(await checker.check('m',req,'M','open',gen('real'))).toBe('unconfirmed');
  expect(s.records).toHaveLength(0);
});
test('a verifier that is down is skipped, not punished', async () => {
  const hub = fakeHub({ V1: null, V2: 'real' }, ['V1', 'V2']), s = fakeStore();
  const c = make(hub, s.store); (c as any).random = () => 0.99;
  expect(await c.check('m', req, 'M', 'open', gen('real'))).toBe('agreed');
  expect(s.records.some(r => r[0] === 'V1')).toBe(false);
});
test('the verifier re-runs the miner\'s request greedily, and is read only for the compared tokens', async () => {
  let seen: any, limit = 0;
  const hub = { ownerOf: (h:string) => h, peers: () => ['V1'], collectIdlePeer: async (_: string, _origin: string, _tier: string, b: any, n: number) => { seen = b; limit = n; return asChunks(gen('real')); } } as any;
  const minerGot = minerRequest({ ...req, model: 'm', user: 'cust-123', metadata: { x: 1 }, seed: 7, top_p: 0.9, presence_penalty: 0.5 }, 4096);
  await make(hub, fakeStore().store).check('m', minerGot, 'M', 'open', gen('real'));
  const { seed: _s, top_p: _p, ...same } = minerGot as any;
  expect(seen).toEqual({ ...same, temperature: 0 });                // penalties kept: they change the logits
  expect(seen.user).toBeUndefined(); expect(seen.metadata).toBeUndefined();
  expect(limit).toBe(8);
});
test('probes, verifier re-runs and customer traffic have the same fields', () => {
  const customer = minerRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0 }, 4096);
  const probe = probeBody(fp, fp.probes[0]);
  expect(Object.keys(probe)).toEqual(Object.keys(customer));
  expect(probe.stream_options).toEqual(customer.stream_options);
  expect(probe.max_tokens).toBeGreaterThanOrEqual(1024);
});
test('maybe() respects the sampling rate', async () => {
  const hub = fakeHub({ V1: 'real' }, ['V1']);
  const c = new SpotChecker({ hub, store: fakeStore().store, fingerprints: new Map(), rate: 0.03, knownAnswerRate: 0, random: () => 0.5 });
  c.maybe('m', req, 'M', 'open', gen('real')); await Bun.sleep(5);
  expect(hub.calls).toEqual([]);
});

test('miners only ever get a reasoning_effort their vLLM accepts', () => {
  const body = (reasoning_effort: unknown) => minerRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort }, 4096) as any;
  for (const ok of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) expect(body(ok).reasoning_effort).toBe(ok);
  expect(body('off').reasoning_effort).toBe('none');
  expect(body(false).reasoning_effort).toBe('none');
  expect(body('High').reasoning_effort).toBe('high');
  expect(body('on').reasoning_effort).toBe('medium');
  expect('reasoning_effort' in body('turbo')).toBe(false);
  expect('reasoning_effort' in body(null)).toBe(false);
  expect('reasoning_effort' in minerRequest({ model: 'm', messages: [] }, 4096)).toBe(false);
  expect(minerEffort(['high'])).toBe('high');
});

test('Qwen4 customer requests and verifier replays use the pinned runtime effort levels', () => {
  const cases: [unknown, string][] = [
    ['medium', 'low'], ['minimal', 'low'], ['low', 'low'], ['HIGH', 'high'], ['xhigh', 'xhigh'],
    ['max', 'xhigh'], [true, 'low'],
  ];
  for (const model of ['qwen/qwen4-35b-a3b', 'qwen/qwen4-35b-a3b-uncensored', 'qwen/qwen4-35b-a3b-abliterated']) {
    for (const [effort, expected] of cases) {
      const upstream = minerRequest({ model, reasoning_effort: effort }, 16);
      expect(upstream).toHaveProperty('reasoning_effort', expected);
      expect(minerRequest(greedy(upstream), 16)).toHaveProperty('reasoning_effort', expected);
    }
    for (const effort of [undefined, null, 'none', 'off', false, 'disabled', '0', 'turbo', 'constructor']) {
      expect(minerRequest({ model, reasoning_effort: effort }, 16)).not.toHaveProperty('reasoning_effort');
    }
  }
  expect(minerEffort('medium', 'qwen/qwen3.8-27b-uncensored')).toBe('medium');
});

test('an unavailable or truncated known-answer response records neither a gate nor credit', async () => {
  for (const response of [null, [], asChunks(gen('real', 2))]) {
    const hub = fakeHub({ V1: null }, ['V1']);
    if (response) hub.collectIdlePeer = async () => response;
    const s = fakeStore();
    expect(await make(hub, s.store, undefined, 1).check('m', req, 'M', 'open', gen('real'))).toBe('unconfirmed');
    expect(s.records).toEqual([]);
    expect(s.credits).toEqual([]);
  }
});

test('an empty reference response cannot convict a miner', async () => {
  const s = fakeStore();
  const checker = new SpotChecker({hub: fakeHub({}, []), store: s.store, fingerprints: new Map(),
    rate: 1, knownAnswerRate: 0, reference: async () => []});
  expect(await checker.check('m', req, 'M', 'open', gen('real'))).toBe('no_verifier');
  expect(s.records).toEqual([]);
});

test('two hotkeys with one chain owner cannot supply a two-verifier mismatch',async()=>{
  const hub = fakeHub({A:'other', B:'other'}, ['A','B']);
  hub.ownerOf = () => 'one-owner';
  const s = fakeStore();
  expect(await make(hub,s.store).check('m',req,'M','open',gen('real'))).toBe('unconfirmed');
  expect(hub.calls).toHaveLength(2);
  expect(new Set(hub.calls).size).toBe(1);
  expect(s.records).toEqual([]);
});

test('an honest miner on another GPU (distance ~0.43) is judged with calibrated cross-GPU limits, not the same-GPU defaults', async () => {
  const other = gen('real', 16, 1.8);
  expect(agreement(gen('real', 16), other).pass).toBe(false);        // the old comparison convicted this miner
  const hub = fakeHub({ V1: 'real', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
  expect(await make(hub, s.store).check('m', req, 'M', 'open', other)).toBe('agreed');
  expect(s.records).toEqual([['M', 'spot', true, undefined]]);
});
test('a reply that leaves the greedy path within a few tokens is inconclusive: no credit, no penalty', async () => {
  const miner = gen('real'); miner[1] = { ...miner[1], token: miner[1].top[2].token };   // sampled at position 1
  for (const reference of [undefined, 'real']) {
    const hub = fakeHub({ V1: 'real', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
    expect(await make(hub, s.store, reference).check('m', req, 'M', 'open', miner)).toBe('inconclusive');
    expect(s.records).toEqual([]); expect(s.credits).toEqual([]);
  }
});
test('matching top five with a sampled tail is inconclusive even with a reference', async () => {
  for (const reference of [undefined, 'real']) for (const temperature of [undefined, 0.7]) {
    const miner = gen('real'); miner[5].token = 'sampled-tail';
    const hub = fakeHub({ V1: 'real', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
    expect(await make(hub, s.store, reference).check('m', {...req, temperature}, 'M', 'open', miner)).toBe('inconclusive');
    expect(s.records).toEqual([]); expect(s.credits).toEqual([]);
  }
});
test('wide customer logprobs compare only the five most likely tokens', async () => {
  const miner = gen('real');
  for (const p of miner) for (let i=0; i<15; i++) p.top.unshift({token: 'extra'+i, logprob: -100});
  const hub = fakeHub({ V1: 'real' }, ['V1']), s = fakeStore();
  expect(await make(hub, s.store).check('m', {...req, top_logprobs:20}, 'M', 'open', miner)).toBe('agreed');
  expect(miner[0].top).toHaveLength(20);
});
test('wrong distributions still gate and record both retries without customer content', async () => {
  const hub = fakeHub({ V1: 'real', V2: 'real' }, ['V1','V2']), s = fakeStore(), events: any[] = [];
  const c = new SpotChecker({hub, store:s.store, fingerprints:new Map([['m',fp]]), rate:1, knownAnswerRate:0,
    log: event => events.push(event)});
  const miner = gen('cheap'); miner[0].token = 'secret-token';
  expect(await c.check('m', req, 'M', 'open', miner)).toBe('miner_caught');
  const retries = events.filter(e=>e.spot==='idle_verifier_retry');
  expect(retries).toHaveLength(2);
  for (const r of retries) expect(r).toMatchObject({first:{verdict:'fail'}, second:{verdict:'fail'}});
  expect(events.find(e=>e.spot==='comparison')).toMatchObject({reference:null, mutual:{verdict:'pass'}, sampled:true});
  expect(JSON.stringify(events)).not.toMatch(/secret-token|customer prompt/);
});
test('a greedy miner token outside the trusted top-5 fails even on the first position', async () => {
  const miner = gen('real'); miner[0] = { ...miner[0], token: 'never-predicted' };
  const hub = fakeHub({ V1: 'real', V2: 'real' }, ['V1', 'V2']), s = fakeStore();
  expect(await make(hub, s.store).check('m', {...req, temperature:0}, 'M', 'open', miner)).toBe('miner_caught');
});
test('replies too short to compare are not spot-checked', async () => {
  const hub = fakeHub({ V1: 'real' }, ['V1']);
  const c = new SpotChecker({ hub, store: fakeStore().store, fingerprints: new Map(), rate: 1, knownAnswerRate: 0, random: () => 0 });
  c.maybe('m', req, 'M', 'open', gen('real', 3)); await Bun.sleep(5);
  expect(hub.calls).toEqual([]);
});
test('greedy() drops sampling knobs and keeps everything else', () => {
  expect(greedy({ model: 'm', temperature: 1.3, top_p: 0.9, top_k: 40, min_p: 0.1, seed: 3, frequency_penalty: 0.2 }))
    .toEqual({ model: 'm', temperature: 0, frequency_penalty: 0.2 });
});

test('Qwen3.8 sampling boundary is auditable across restarts without retaining customer data',async()=>{
  const {SpotAudit}=await import('../src/spot-audit');
  const {Database}=await import('bun:sqlite');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const dir=mkdtempSync('/tmp/kitani-spot-'), path=dir+'/audit.sqlite';
  let now=Date.now();
  const audit=new SpotAudit(path,()=>now);
  try {
    const model='qwen/qwen3.8-27b-uncensored';
    const hub=fakeHub({V1:'real',V2:'real'},['V1','V2']);
    const s=fakeStore();
    const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,
      fingerprints:new Map([[model,{...fp,model,thresholds:{top1:.85,overlap:.85,distance:.25}}]]),
      audit:(trace,outcome)=>audit.record(123,trace,outcome)});
    // Two nearly tied alternatives swap at the fifth-place cutoff. All four
    // leading probabilities are unchanged, and the customer samples the fifth.
    const observed=gen('real');
    observed[0].top[4]={token:'private-fifth-choice',logprob:observed[0].top[4].logprob+.0001};
    observed[0].token=observed[0].top[4].token;
    expect(await checker.check(model,req,'M','open',observed)).toBe('inconclusive');
    expect(s.records).toEqual([]);
    expect(s.credits).toEqual([]);
    expect(await checker.check(model,req,'N','open',gen('cheap'))).toBe('miner_caught');
    expect(await checker.check(model,req,'P','open',gen('real'))).toBe('agreed');
    audit.close();
    const db=new Database(path,{readonly:true});
    const rows=db.query('SELECT miner,outcome,evidence FROM spot_audit ORDER BY id').all() as any[];
    db.close();
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toMatch(/private-fifth-choice|customer prompt|logprob|messages/);
    const result=JSON.parse(rows[0].evidence);
    expect(rows[0].outcome).toBe('inconclusive');
    expect(result.version).toBe(3);
    expect(result.thresholds.overlap).toBe(.82);
    expect(result.checks.filter((x:any)=>x.score?.sampledTailBoundary)).toHaveLength(4);
    expect(result.checks[0].score).toMatchObject({compared:1,overlap:4/6,distance:0,outside:1});
    expect(result.checks.at(-1)).toMatchObject({source:'mutual',score:{verdict:'pass'}});
    expect(JSON.parse(rows[1].evidence).checks.some((x:any)=>x.score?.sampledTailBoundary)).toBe(false);
    now+=15*86400000;
    new SpotAudit(path,()=>now).close();
    const reopened=new Database(path,{readonly:true});
    expect(reopened.query('SELECT count(*) n FROM spot_audit').get()).toEqual({n:0});
    reopened.close();
  } finally {rmSync(dir,{force:true,recursive:true});}
});

test('audit storage failure never changes a spot result or leaks the error',async()=>{
  const s=fakeStore(), events:unknown[]=[];
  const checker=new SpotChecker({hub:fakeHub({V1:'real'},['V1']),store:s.store,rate:1,knownAnswerRate:0,
    fingerprints:new Map(),audit:()=>{throw Error('private details')},log:e=>events.push(e)});
  expect(await checker.check('m',req,'M','open',gen('real'))).toBe('agreed');
  expect(events).toEqual([{spot:'audit_unavailable'}]);
});

test('Qwen3.8 isolated sampled cutoff is neutral with or without a reference',async()=>{
  const model='qwen/qwen3.8-27b-uncensored';
  for (const reference of [true,false]) {
    const hub=fakeHub({V1:'real',V2:'real'},['V1','V2']), s=fakeStore();
    let caught=0;
    const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,fingerprints:new Map(),
      reference:reference ? async()=>asChunks(gen('real')) : undefined,onCaught:()=>caught++});
    const observed=gen('real');
    observed[0].token=observed[0].top[4].token='tied-fifth';
    expect(await checker.check(model,req,'M','open',observed)).toBe('inconclusive');
    expect(caught).toBe(0);
    expect(s.records).toEqual([]);
    expect(s.credits).toEqual([]);
    expect(hub.calls).toHaveLength(4);
  }
});

test('sampled boundary exception never covers greedy, malformed or materially different output',async()=>{
  const model='qwen/qwen3.8-27b-uncensored';
  for(const scenario of ['greedy','top1','top4','duplicate','other-model','large-gap','different-leader','unrelated','missing']) {
    const hub=fakeHub({V1:'real',V2:'real'},['V1','V2']), s=fakeStore();
    const observed=gen('real'), first=observed[0];
    first.token=first.top[4].token='tied-fifth';
    if(scenario==='duplicate') first.top[3].token=first.top[2].token;
    if(scenario==='large-gap') first.top[4].logprob-=2;
    if(scenario==='different-leader') first.top[0].token='other';
    if(scenario==='unrelated') first.token='outside-both';
    if(scenario==='missing') first.top.pop();
    const request={...req,temperature:scenario==='greedy'?0:.7,top_k:scenario==='top1'?1:scenario==='top4'?4:10};
    const id=scenario==='other-model'?'m':model;
    const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,
      fingerprints:new Map([[id,{...fp,model:id,thresholds:{top1:.85,overlap:.85,distance:.25}}]])});
    expect(await checker.check(id,request,'M','open',observed),scenario).toBe('miner_caught');
    expect(s.records[0][2]).toBe(false);
  }
});

test('a contradictory reference still gates when peers saw only a cutoff disagreement',async()=>{
  const model='qwen/qwen3.8-27b-uncensored', observed=gen('real'), s=fakeStore();
  observed[0].token=observed[0].top[4].token='tied-fifth';
  const hub=fakeHub({V1:'real',V2:'real'},['V1','V2']);
  expect(await make(hub,s.store,'different').check(model,req,'M','open',observed)).toBe('miner_caught');
  expect(s.records[0][3]).toBe('reference_confirmed_mismatch');
});

test('no stop sequences are omitted without changing real stops',()=>{
  for(const stop of [null,[]]) expect(minerRequest({stop},512)).not.toHaveProperty('stop');
  for(const stop of ['\n',[' ', '🛑']]) expect(minerRequest({stop},512)).toMatchObject({stop});
});

test('Qwen3.8 independent review records conflicting evidence without changing enforcement', async () => {
  const model='qwen/qwen3.8-27b-uncensored';
  for (const mode of ['peer','reference','down','none','private','duplicate','ineligible','other']) {
    const hub=fakeHub({V1:'real',V2:'real',V3:'other'},['V1','V2','V3']);
    hub.sessionOwner=hub.ownerOf=(h:string)=>mode==='duplicate' && h==='V3'?'V1':h;
    hub.auditPeer=(h:string)=>mode==='none' && h==='V3'?'V2':h;
    const s=fakeStore(h=>mode!=='ineligible'||h!=='V3');
    let trace:any, caught=0, sent:any;
    const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,random:()=>.999,
      fingerprints:new Map(), audit:t=>trace=t,onCaught:()=>caught++,
      reviewReference:['reference','down','private','other'].includes(mode)?async body=>{
        sent=body;
        if(mode==='down') throw Error('offline');
        return asChunks(gen('other'));
      }:undefined});
    const id=mode==='other'?'m':model;
    expect(await checker.check(id,{...req,model:id,user:'secret'},'M',mode==='private'?'private':'open',gen('other'))).toBe('miner_caught');
    expect(caught).toBe(1);
    expect(s.credits).toEqual(['V1','V2']);
    expect(s.records).toEqual([['M','spot',false,'verifiers_confirmed_mismatch']]);
    if(mode==='reference'||mode==='down') {
      expect(sent.temperature).toBe(0);
      expect(sent.user).toBeUndefined();
    } else expect(sent).toBeUndefined();
    expect(hub.calls.includes('V3')).toBe(mode==='peer'||mode==='down');
    const review=trace.checks.find((x:any)=>['third_peer','independent_reference'].includes(x.source)&&x.score);
    if(['peer','reference','down'].includes(mode)) {
      expect(review.score.verdict).toBe('pass');
      expect(trace.checks.filter((c:any)=>c.source==='review_vs_peer'&&c.score?.verdict==='fail')).toHaveLength(2);
    } else expect(review).toBeUndefined();
  }
});

import { SpotAudit as ReliabilityAudit } from '../src/spot-audit';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const controlScore=(pass:boolean)=>({pass,compared:16,overlap:pass?1:0,distance:pass?0:2});
function control(a:ReliabilityAudit, pass:boolean, n:number, key='V1') {
  a.record(1,{model:'m',miner:'M',sampled:false,thresholds:fp.thresholds,checks:[
    {source:'control',verifier:key,probeTag:n.toString(16).padStart(16,'0'),score:controlScore(pass)}]},'control');
}
function split(a:ReliabilityAudit,fail=true) {
  a.reliability.observe('m',{checks:[
    {source:'peer',verifier:'V1',score:null},{source:'peer',verifier:'V2',score:null},
    {source:'mutual',score:{...controlScore(true),verdict:fail?'fail':'pass'}}]});
}
test('pair disagreement schedules control only, skips shorts and never attributes a vote to either side',()=>{
  const a=new ReliabilityAudit(':memory:');
  for(let i=0;i<19;i++) split(a,i<14);
  expect(a.reliability.status('m','V1').audit).toBe(false);
  split(a,false);
  for(let i=0;i<40;i++) split(a);
  for(const key of ['V1','V2']) expect(a.reliability.status('m',key)).toMatchObject({audit:true,suspended:false,review:false});
  expect(a.reliability.status('other','V1').audit).toBe(false);
  a.close();
});
test('temporary hold persists, expires only after cooldown and three distinct controls, never resets on restart',()=>{
  const dir=mkdtempSync(join(tmpdir(),'reliability-')), file=join(dir,'test.sqlite');
  let now=Date.now();
  const open=()=>new ReliabilityAudit(file,()=>now);
  let a=open();
  try {
    for(let i=0;i<20;i++) control(a,i>=14,i);
    expect(a.reliability.status('m','V1')).toMatchObject({review:true,suspended:false});
    for(let i=20;i<30;i++) control(a,false,i);
    expect(a.reliability.status('m','V1')).toMatchObject({suspended:true,audit:false});
    a.close(); now+=86400001; a=open();
    expect(a.reliability.status('m','V1')).toMatchObject({suspended:true,audit:true});
    control(a,true,1);control(a,true,1);control(a,true,2);
    expect(a.reliability.status('m','V1').suspended).toBe(true);
    control(a,false,3);
    expect(a.reliability.status('m','V1').audit).toBe(false);
    now+=86400001;
    for(let i=0;i<3;i++) control(a,true,i);
    a.close();a=open();
    expect(a.reliability.status('m','V1')).toMatchObject({suspended:false,review:false,controls:0});
  }finally{a.close();rmSync(dir,{recursive:true,force:true});}
});
test('a flagged verifier cannot clear a fraudulent response or supply the deciding vote',async()=>{
  for (const third of [true,false]) {
    const a=new ReliabilityAudit(':memory:');
    for(let i=0;i<20;i++) control(a,false,i);
    const hub=fakeHub({V1:'cheap',V2:'real',V3:'real'},third?['V1','V2','V3']:['V1','V2']);
    hub.auditPeer=(k:string)=>k;
    const s=fakeStore();
    const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,random:()=>.999,
      fingerprints:new Map(),reliability:a.reliability});
    expect(await checker.check('m',req,'M','open',gen('cheap'))).toBe(third?'miner_caught':'unconfirmed');
    expect(hub.calls).not.toContain('V1');
    expect(s.credits).toEqual(third?['V2','V3']:[]);
    a.close();
  }
});
test('owner rotation prefers independent alternatives but retains thin pool coverage',async()=>{
  const a=new ReliabilityAudit(':memory:');
  for(let i=0;i<40;i++) split(a,false);
  for(const keys of [['V1','V2','V3','V4'],['V1','V2']]) {
    const hub=fakeHub({V1:'real',V2:'real',V3:'real',V4:'real'},keys);
    hub.auditPeer=(k:string)=>k;
    const s=fakeStore();
    const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,random:()=>.999,
      fingerprints:new Map(),reliability:a.reliability});
    expect(await checker.check('m',req,'M','open',gen('cheap'))).toBe('miner_caught');
    expect(s.credits).toEqual(keys.slice(-2));
  }
  a.close();
});

test('supplemental controls are separate from customer work, never credit or penalize, and honor the tier',async()=>{
  const a=new ReliabilityAudit(':memory:');
  for(let i=0;i<20;i++) split(a);
  const hub=fakeHub({V1:'real'},['V1']);
  hub.peers=(_:string,__:string,tier:string,idle:boolean)=>tier==='private' && idle?['V1']:[];
  const s=fakeStore();
  const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,random:()=>0,
    fingerprints:new Map([['m',fp]]),reliability:a.reliability,
    audit:(trace,outcome)=>a.record(1,trace,outcome)});
  await (checker as any).extraControl('m','M','private');
  expect(a.reliability.status('m','V1').controls).toBe(1);
  expect(s.credits).toEqual([]);
  expect(s.records).toEqual([]);
  a.close();
});

test('rotation does not count retries, expired comparisons, or short traces as new evidence',()=>{
  let now=Date.now();
  const a=new ReliabilityAudit(':memory:',()=>now);
  for(let i=0;i<40;i++){
    split(a);
    a.reliability.observe('m',{checks:[
      {source:'peer',verifier:'V1',score:null},{source:'peer',verifier:'V2',score:null},
      {source:'mutual',score:{...controlScore(true),verdict:'short'}},
      {source:'known',verifier:'V2',score:controlScore(true)},
      {source:'known',verifier:'V2',score:controlScore(false)}]});
  }
  expect(a.reliability.status('m','V2')).toMatchObject({pairs:40,controls:40,review:false});
  expect(a.reliability.rotationCounts('m',()=> 'same').size).toBe(1);
  now+=7*86400000;
  expect(a.reliability.status('m','V2')).toMatchObject({pairs:0,controls:0,audit:false});
  expect(a.reliability.rotationCounts('m',()=> 'same').size).toBe(0);
  a.close();
});

test('saturated owner rotation chooses the least-used eligible pair and keeps IP separation',async()=>{
  const a=new ReliabilityAudit(':memory:');
  for(let i=0;i<99;i++) {
    const keys=i<44?['V1','V2']:i<79?['V1','V3']:['V2','V3'];
    a.reliability.observe('m',{checks:keys.map(verifier=>({source:'peer',verifier,score:null}))});
  }
  const hub=fakeHub({V1:'real',V2:'real',V3:'real'},['V1','V2','V3']);
  hub.auditPeer=(k:string)=>k;
  const s=fakeStore();
  const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,random:()=>.999,
    fingerprints:new Map(),reliability:a.reliability});
  expect(await checker.check('m',req,'M','open',gen('cheap'))).toBe('miner_caught');
  expect(s.credits).toEqual(['V3','V2']);
  hub.auditPeer=(k:string)=>k==='V2'?'V3':k;
  expect(await checker.check('m',req,'M','open',gen('cheap'))).toBe('miner_caught');
  expect(s.credits.slice(-2)).toEqual(['V3','V1']);
  a.close();
});

test('sampled first token needs both wider replays and a stable distribution, with no automatic credit',async()=>{
  for(const mode of ['confirmed','greedy','missing','contradiction','outside','restricted','reference','duplicate','leader','short','wrong-score']){
    const id='z-ai/glm-5.3-flash-uncensored';
    const s=fakeStore(), observed=gen('real',16);
    const fifth=observed[0].top[4].logprob;
    observed[0].top[4]={token:'alternate',logprob:fifth-.01};
    observed[0].token='alternate';
    let calls=0,wide=0;
    const hub=fakeHub({},['A','B']);
    hub.collectIdlePeer=async(h:string,_origin:string,_tier:string,body:any)=>{
      calls++;
      const out=gen('real',mode==='short'?8:16);
      if(body.top_logprobs===10){
        wide++;
        expect(JSON.stringify(body)).not.toContain('alternate');
        if(mode==='missing'&&h==='B')return [];
        const top=out[0].top;
        top.push({token:mode==='outside'||(mode==='contradiction'&&h==='B')?'other':'alternate',
          logprob:fifth-(mode==='wrong-score'?1:.01)});
        for(let i=0;i<4;i++)top.push({token:'extra'+i,logprob:fifth-2-i});
        if(mode==='duplicate')top[9].token=top[8].token;
        if(mode==='leader')top[0].token='different';
      }
      return asChunks(out);
    };
    const c=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,
      reference:mode==='reference'?async()=>asChunks(gen('real',16)):undefined,
      fingerprints:new Map([[id,{...fp,model:id,thresholds:{top1:.7,overlap:.75,distance:.5}}]])});
    const result=await c.check(id,{...req,temperature:mode==='greedy'?0:.7,top_k:mode==='restricted'?4:10},'M','open',observed);
    expect(result,mode).toBe(mode==='confirmed'?'inconclusive':'miner_caught');
    if(mode==='confirmed'){expect(calls).toBe(6);expect(s.records).toEqual([]);expect(s.credits).toEqual([]);}
    if(['greedy','reference','short'].includes(mode))expect(wide).toBe(0);
  }
});

test('Qwen3.8 low probability drift requires four complete matching prefixes and an independent clearance',async()=>{
  for(const mode of ['drift','wrong','changed','short','head','membership','duplicate','retry','denied','error','other','reference']){
    const model=mode==='other'?'another':'qwen/qwen3.8-27b-uncensored';
    const make=():Position[]=>Array.from({length:16},(_,i)=>({token:'a'+i,
      top:[-.1,-3,-5,-9,-10].map((logprob,j)=>({token:'abcde'[j]+i,logprob}))}));
    const observed=make(), s=fakeStore(), hub=fakeHub({},['A','B']);
    for(const v of observed.slice(0,10))v.top[4].token='rare';
    if(mode==='wrong') for(const v of observed)v.token='wrong';
    if(mode==='changed') observed[15].token=observed[15].top[1].token;
    if(mode==='short') observed.pop();
    if(mode==='head') observed[3].top[0].logprob=-1;
    if(mode==='membership') observed[4].top[4].logprob=-6;
    if(mode==='duplicate') observed[3].top[4].token=observed[3].top[3].token;
    let calls=0,checks=0;
    hub.collectIdlePeer=async()=>{const out=make();if(++calls===4 && mode==='retry')out[3].top[0].logprob=-1;return asChunks(out)};
    const c=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,
      reference:mode==='reference'?async()=>asChunks(make()):undefined,
      deferDrift:async()=>{checks++;if(mode==='error')throw Error('offline');return mode!=='denied'},
      fingerprints:new Map([[model,{...fp,model,thresholds:{top1:.85,overlap:.85,distance:.25}}]])});
    const result=await c.check(model,req,'M','open',observed);
    expect(result,mode).toBe(mode==='drift'?'inconclusive':'miner_caught');
    expect(checks,mode).toBe(['drift','denied','error'].includes(mode)?1:0);
    if(mode==='drift'){expect(calls).toBe(4);expect(s.credits).toEqual([]);expect(s.records).toEqual([])}
  }
});

test('Qwen3.8 deferral survives restart, key rotation and GPU reassignment',async()=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const dir=mkdtempSync('/tmp/kitani-drift-');
  let now=1_800_000_000_000;
  const open=()=>new ReliabilityAudit(dir+'/audit.sqlite',()=>now);
  let audit=open();
  try {
    expect(audit.claimDrift('m','o','gpu')).toBe(true);
    audit.close();audit=open();
    expect(audit.claimDrift('m','other','different')).toBe(false);
    expect(audit.claimDrift('new','o','different')).toBe(false);
    expect(audit.claimDrift('new','other','gpu')).toBe(false);
    now+=86_400_000;
    expect(audit.claimDrift('m','o','gpu')).toBe(true);
  } finally {audit.close();rmSync(dir,{recursive:true,force:true});}
});

test('GLM short greedy prefix needs positive evidence from two full, independent wide runs',async()=>{
  // Same shape as a 5-position mutual comparison and 4,3,3,4 shared
  // alternatives. Synthetic tokens only. Both original runs are complete.
  for(const mode of ['confirmed','outside-own-list','wrong-token','wrong-prob','disagree','missing','late-split',
      'truncated','short-first','short-customer','missing-prob','malformed','incomplete','moved','bad-leader','bias','same-owner',
      'same-ip','changed-ip','greedy','nucleus','rank','zero-temp','other','no-fp','reference-down','zdr']){
    const model=mode==='other'?'other':'z-ai/glm-5.3-flash-uncensored';
    const dist=(letters:string)=>[...letters].map(token=>({token,logprob:-1.2-.4*('abcdefghij'.indexOf(token))}));
    const observed=gen('real',mode==='short-customer'?12:16);
    const token=mode==='outside-own-list'?'j':'g';
    observed[0]={token,logprob:dist(token)[0].logprob,top:dist('abcdg')};
    if(mode==='wrong-prob'){ observed[0].logprob=-8; observed[0].top[4].logprob=-8; }
    if(mode==='missing-prob')delete observed[0].logprob;
    if(mode==='wrong-token'){observed[0].token='unknown';observed[0].top[4].token='unknown';}
    const s=fakeStore(), hub=fakeHub({},['A','B']);
    let original=0, wide=0, trace:any;
    const sent:any[]=[];
    hub.sessionOwner=(k:string)=>mode==='same-owner' && k==='A'?'B':k;
    hub.auditPeer=(k:string)=>mode==='same-ip' && k==='A'?'B':(mode==='changed-ip'&&wide || mode==='moved'&&original)&&k==='B'?'changed':k;
    hub.collectIdlePeer=async(h:string,_origin:string,_tier:string,body:any)=>{
      const out=gen('real',16);
      if(body.top_logprobs===10){
        wide++;
        sent.push(body);
        if(mode==='missing' && h==='B')return [];
        for(const p of out) for(let i=0;i<5;i++)p.top.push({token:'extra'+i,logprob:-6-i});
        out[0]={token:'a',top:dist('abcdefghij')};
        if(mode==='disagree' && h==='A')out[0].top[6].token='unsupported';
        if(mode==='malformed')out[9].top[8].token=out[9].top[9].token;
        if(mode==='truncated')out.pop();
        if(mode==='late-split' && h==='B') {
          out[15].token='split'; out[15].top[0].token='split';
        }
      }else{
        original++;
        out[0]={token:'a',top:dist([1,4].includes(original)?'abcde':'abcef')};
        if(mode==='short-first' && original===1)out.pop();
        if(mode==='bad-leader' && original===1)out[0].token='b';
        if(mode==='incomplete' && original===2)out[11].top=[];
        if(original===4){
          const [first,second]=out[4].top;
          [first.token,second.token]=[second.token,first.token];
          out[4].token=first.token;
        }
      }
      return asChunks(out);
    };
    const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,audit:t=>{trace=t;},
      reference:mode==='reference-down'?async()=>{throw Error('down');}:undefined,
      fingerprints:mode==='no-fp'?new Map():new Map([[model,{...fp,model,thresholds:{top1:.7,overlap:.75,distance:.5}}]])});
    const result=await checker.check(model,{...req,model,temperature:mode==='greedy'?0:mode==='zero-temp' ? .0001 : .9,
      top_p:mode==='nucleus' ? .4 : 1,top_k:mode==='rank'?6:10,...(mode==='bias'?{logit_bias:{'33':1}}:{})},
      'M',mode==='zdr'?'private':'open',observed);
    const confirmed=mode==='confirmed'||mode==='outside-own-list';
    expect(result,mode).toBe(confirmed?'inconclusive':'miner_caught');
    if(confirmed){
      expect(original).toBe(4); expect(wide).toBe(2);
      expect(trace.checks[5].score.compared).toBe(5);
      expect(trace.glmWideConfirmed).toBe(true);
      expect(s.credits).toEqual([]); expect(s.records).toEqual([]);
      for(const body of sent)expect(body).toEqual({model,messages:req.messages,temperature:0,top_logprobs:10});
    }else{
      expect(trace.glmWideConfirmed).not.toBe(true);
      expect(s.records).toEqual([['M','spot',false,'verifiers_confirmed_mismatch']]);
    }
    if(['other','same-owner','same-ip','zdr','greedy','reference-down','short-first','short-customer','bad-leader',
        'bias','no-fp','missing-prob','zero-temp','moved','incomplete'].includes(mode))expect(wide,mode).toBe(0);
  }
});

test('controlled greedy drift needs four complete replays, unchanged sessions and two fresh blind passes',async()=>{
  for(const mode of ['ok','eleven','bad-control','missing','timeout','same-prompt','mixed-profile','changed-session',
    'missing-control-call','denied','short','different-token','head','different-retry','weak-overlap','too-far',
    'other','private','reference','sampled','no-profile','malformed','moved-token','invalid-prob']){
    const model=mode==='other'?'other':'qwen/qwen3.8-27b-uncensored';
    const stable=(tag:string,n=16):Position[]=>Array.from({length:n},(_,i)=>({token:tag+i+'a',
      top:[-.1,-3,-5,-10,-12].map((logprob,j)=>({token:tag+i+'abcde'[j],logprob}))}));
    const profile=(tag:string)=>({...fp,model,hardware:'rtx5090',max_tokens:16,
      thresholds:{top1:.75,overlap:.82,distance:.5},probes:['one','two'].map(id=>({id,
        messages:[{role:'user',content:mode==='same-prompt'?'one':id}],positions:stable(tag+id)}))});
    const primary={...profile('base'),thresholds:{top1:.85,overlap:.85,distance:.25},
      variants:mode==='no-profile'?[]:[profile('gpu'),{...profile('other'),hardware:'rtx5090ref2'}]};
    const n=mode==='eleven'?11:16;
    const original=stable('reply',n);
    for(const p of original) for(const x of p.top.slice(3)) x.logprob-=mode==='too-far'?1.6:1.30;
    if(mode==='different-token')original[n-1].token=original[n-1].top[1].token;
    if(mode==='head')original[1].top[0].logprob=-.48;
    if(mode==='weak-overlap')for(const p of original)p.top[4].token='missing';
    if(mode==='malformed')original[4].top[4].token=original[4].top[3].token;
    if(mode==='moved-token')original[5].top[1].logprob=-7;
    if(mode==='invalid-prob')original[1].top[1].logprob=-.4;
    const s=fakeStore(), hub=fakeHub({},['V1','V2']);
    let calls=0, granted=false, bound=true, caught=false;
    const seen:string[]=[];
    hub.bindSpotSessions=()=>()=>bound;
    hub.collectIdlePeer=async()=>{
      const p=stable('reply',n);
      if(++calls===2 && mode==='short')p.pop();
      if(calls===2 && mode==='different-retry')p[4].top[2].logprob=-5.01;
      return asChunks(p);
    };
    hub.collect=async(key:string,body:any)=>{
      expect(key).toBe('M');
      const prompt=body.messages[0].content;
      seen.push(prompt);
      if(mode==='timeout')throw Error('timeout');
      if(mode==='changed-session')bound=false;
      return asChunks(stable((mode==='bad-control'||(mode==='mixed-profile'&&seen.length===2)?'other':'gpu')+prompt,
        mode==='missing'?15:16).map(p=>mode==='bad-control'?{...p,token:'x'}:p));
    };
    const checker=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,
      reference:mode==='reference'?async()=>asChunks(stable('reply',n)):undefined,
      onCaught:()=>{caught=true},
      deferDrift:async(_m,_v,controls)=>granted=!!controls && mode!=='denied' &&
        (mode==='missing-control-call'||await controls()),
      fingerprints:new Map([[model,primary]])});
    const result=await checker.check(model,{...req,model,temperature:mode==='sampled'?.5:0},
      'M',mode==='private'?'private':'open',original);
    if(mode==='ok'||mode==='eleven'){
      expect(result,mode).toBe('inconclusive');
      expect(calls).toBe(4);expect(granted).toBeTrue();expect(seen.sort()).toEqual(['one','two']);
      expect(s.credits).toEqual([]);expect(s.records).toEqual([]);expect(caught).toBeFalse();
    } else {
      expect(result,mode).toBe('miner_caught');
      expect(caught,mode).toBeTrue();
      if(['other','sampled','private','reference','different-retry','head','different-token','short'].includes(mode))
        expect(seen,mode).toHaveLength(0);
    }
  }
});

test('controlled review permits only one closely spaced second check on the same hardware and owner',()=>{
  let now=Date.now();
  const a=new ReliabilityAudit(':memory:',()=>now);
  const claim=(m='M',o='O',g='G')=>a.claimDrift(m,o,g,true);
  expect(claim()).toBeTrue();
  expect(claim('other')).toBeFalse();
  expect(claim('M','other')).toBeFalse();
  expect(claim('M','O','other')).toBeFalse();
  expect(a.claimDrift('M','O','G')).toBeFalse();
  now+=350000;
  expect(claim()).toBeTrue();
  expect(claim()).toBeFalse();
  now+=86400000;
  expect(claim()).toBeTrue();
  now+=600000;
  expect(claim()).toBeFalse();
  now+=86400000;
  expect(a.claimDrift('M','O','G')).toBeTrue();
  expect(claim()).toBeFalse();
  a.close();
});

test('Qwen3.8 rotation spreads repeated pairings without introducing ineligible reviewers',async()=>{
  const a=new ReliabilityAudit(':memory:'),model='qwen/qwen3.8-27b-uncensored';
  for(let i=0;i<25;i++)a.reliability.observe(model,{checks:['V1','V2'].map(verifier=>({source:'peer',verifier,score:null}))});
  for(const alternate of [true,false]) {
    const hub=fakeHub({V1:'real',V2:'real',V3:'real'},['V1','V2','V3']);
    hub.auditPeer=(k:string)=>k;
    const s=fakeStore(key=>alternate||key!=='V3');
    const c=new SpotChecker({hub,store:s.store,rate:1,knownAnswerRate:0,random:()=>.999,
      fingerprints:new Map(),reliability:a.reliability});
    expect(await c.check(model,req,'M','open',gen('cheap'))).toBe('miner_caught');
    expect(s.credits).toEqual(['V1',alternate?'V3':'V2']);
  }
  a.close();
});

test('Qwen3.8 uses supported effort levels for dispatch and verification', () => {
  const model = 'qwen/qwen3.8-27b-uncensored';
  for (const [value,expected] of Object.entries({
    minimal:'low',low:'low',medium:'medium',high:'medium',' HIGH ':'medium',xhigh:'xhigh',max:'xhigh'
  })) {
    const request = minerRequest({model,reasoning_effort:value},64);
    expect(request).toHaveProperty('reasoning_effort',expected);
    expect(minerRequest(greedy(request),64)).toHaveProperty('reasoning_effort',expected);
    expect(request.logprobs).toBe(true);
  }
  for (const value of ['none','disabled',false,null,undefined,'invalid']) {
    expect(minerRequest({model,reasoning_effort:value},64)).not.toHaveProperty('reasoning_effort');
  }
  expect(minerEffort('high','z-ai/glm-5.3-flash-uncensored')).toBe('high');
});
