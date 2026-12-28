import { expect, test } from 'bun:test';
import { Hub, OPEN, PRIVATE } from '../src/hub';
import type { Tier, Hello } from '../src/identity';

const model = 'test/model';

function setup(tier: Tier = 'open') {
  let seed = 132;
  const hub = new Hub({
    random: () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    },
    attestationTtlMs: 60_000, attestor: null, fingerprints: new Map(),
    isRegistered: () => true, events: { check() {} },
  });
  // Insert already-admitted sessions. Every session uses the same NAT address.
  function add(hotkey: string, owner: string, max = 1) {
    const slot = { max, active: 0, verified: true };
    const hello: Hello = { type: 'hello', hotkey, session_key: '', models: [{ id: model, max_concurrency: max }], tier, version: '0.2.4', signature: '' };
    hub['byHotkey'].set(hotkey, {
      owner, hello, state: 'serving', tier, models: new Map([[model, slot]]),
      ip: '127.0.0.1', nonce: '', socket: { send() {}, close() {} },
    });
    return slot;
  }
  function sample(count = 5000, fastest = false) {
    const picks = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      const picked = hub.pick(model, tier === 'open' ? OPEN : PRIVATE, undefined, undefined, undefined, fastest);
      if (!picked) throw new Error('Expected an eligible miner');
      picks.set(picked, (picks.get(picked) ?? 0) + 1);
    }
    return picks;
  }
  return { hub, add, sample };
}

test('without a capacity profile, eight open hotkeys get identical picks under one or eight coldkeys', () => {
  for (const fastest of [false, true]) {
    function replay(sharedOwner: boolean) {
      const { add, sample } = setup();
      for (let i = 0; i < 8; i++) add('miner' + i, sharedOwner ? 'owner' : 'owner' + i);
      add('peer-a', 'another-owner');
      add('peer-b', 'another-owner');
      return sample(10_000, fastest);
    }
    const picks = replay(true);
    expect(picks).toEqual(replay(false));
    expect(picks.size).toBe(10);
    for (const count of picks.values()) expect(count / 10_000).toBeCloseTo(0.1, 1);
    const peerShare = (picks.get('peer-a')! + picks.get('peer-b')!) / 10_000;
    expect(peerShare).toBeGreaterThan(0.18);
    expect(peerShare).toBeLessThan(0.22);
  }
});

test('free slots count independently for each eligible hotkey before a profile qualifies', () => {
  const { add, sample } = setup();
  add('large', 'a', 4);
  add('small', 'a', 1);
  add('peer', 'b', 4);
  const picks = sample(10_000);
  expect(picks.get('peer')! / 10_000).toBeCloseTo(0.43, 1);
  expect(picks.get('large')! / 10_000).toBeCloseTo(0.43, 1);
  expect(picks.get('small')! / 10_000).toBeCloseTo(0.13, 1);
});

test('one owner may fill all its eligible slots; degradation and explicit filters still apply per key', () => {
  const { hub, add } = setup();
  const a = add('a', 'owner');
  add('b', 'owner');
  const peer = add('peer', 'other');
  peer.active = 1;
  a.active = 1;
  expect(hub.pick(model, OPEN)).toBe('b');
  expect(hub.pick(model, OPEN, new Set(['b']))).toBeNull();
  expect(hub.pick(model, OPEN, undefined, new Set(['a']))).toBeNull();
  a.active = 0;
  for (let i = 0; i < 5; i++) hub['routeHealth'].record('b|' + model, true);
  for (let i = 0; i < 20; i++) expect(hub.pick(model, OPEN)).toBe('a');
  expect(hub.pick(model, OPEN, undefined, new Set(['b']))).toBe('b');
});

test('private sessions remain independently routable', () => {
  const { add, sample } = setup('private');
  for (let i = 0; i < 10; i++) add('private' + i, 'owner');
  add('peer', 'other');
  const picks = sample(5000);
  expect(picks.get('peer')! / 5000).toBeGreaterThan(0.07);
  expect(picks.get('peer')! / 5000).toBeLessThan(0.12);
});

test('only paid requests advance qualification trials', () => {
  const { hub, add } = setup();
  add('candidate', 'new-owner');
  let picks = 0;
  hub['o'].qualificationPick = () => { picks++; return 'candidate'; };
  for (let i = 0; i < 20; i++) hub.pick(model, OPEN, undefined, undefined, undefined, false, undefined, {free: () => true});
  expect(picks).toBe(0);
  expect(hub.pick(model, OPEN, undefined, undefined, undefined, false, undefined, 'paid')).toBe('candidate');
  expect(picks).toBe(1);
  const tiers:boolean[]=[];
  hub['o'].qualificationPick=(_model,_available,zdr)=>{tiers.push(zdr);return 'candidate';};
  hub.pick(model, OPEN, undefined, new Set(['candidate']), 'thread', false, undefined, 'paid');
  hub.pick(model, OPEN, undefined, new Set(['candidate']), 'thread', false, undefined, 'paid');
  hub.pick(model, OPEN, undefined, undefined, undefined, true, undefined, 'paid');
  expect(tiers).toEqual([true]);
});

test('a dropped gateway send frees its slot and cannot charge the miner',async()=>{
  const {hub,add}=setup();
  const slot=add('a','owner');
  hub['byHotkey'].get('a')!.socket.send=()=>0;
  const stream=hub.serve('a',{model},undefined,{promptTokens:1,first(){},draining:()=>false},'paid');
  await expect(stream.next()).rejects.toThrow('gateway_send');
  expect(slot.active).toBe(0);
  expect(hub.qualificationQuality('a',model).attempts).toBe(0);
});

test('recovery slots are charged on successful sends, released on drops and held for queued writes',async()=>{
  for(const result of [0,'throw',10,-1,'queued-response'] as const) {
    const {hub,add}=setup();
    add('a','owner');
    const s=hub['byHotkey'].get('a')!;
    const settlements:(number|undefined)[]=[];
    const abort=new AbortController();
    s.socket.send=frame=>{
      const f=JSON.parse(frame);
      if (f.type!=='serve') return 1;
      if(result==='throw') throw new Error('send');
      if(result==='queued-response') {
        queueMicrotask(()=>hub['streamFrame'](s,{type:'done',id:f.id},1));
        return -1;
      }
      return result;
    };
    const stream=hub.serve('a',{model},abort.signal,{promptTokens:1,first(){},draining:()=>false,
      recovery:{reserve:()=>at=>{settlements.push(at);}}},'paid');
    const pending=stream.next();
    if(result==='queued-response') await pending;
    else {
      if(result===-1 || result===10) {
        expect(settlements.length).toBe(result===10?1:0);
        abort.abort();
      }
      await expect(pending).rejects.toThrow();
    }
    expect(settlements).toEqual([result===10 || result==='queued-response'?expect.any(Number):undefined]);
  }
});

function busySession() {
  const {hub,add}=setup();
  const slot=add('a','owner',4);
  const session=hub['byHotkey'].get('a')!;
  hub['sessions'].set(session.socket,session);
  const ids:string[]=[];
  session.socket.send=raw=>{
    const message=JSON.parse(raw);
    if(message.type==='serve') ids.push(message.id);
    return 100;
  };
  const start=()=>hub.serve('a',{model},undefined,{promptTokens:1,first(){},draining:()=>false},'paid').next();
  return {hub,slot,session,ids,start};
}

test('a spot eviction fails concurrent streams without a second qualification penalty or successful attempt',async()=>{
  const {hub,session,slot,start,ids}=busySession();
  const b=start(), c=start();
  expect(ids).toHaveLength(2);
  // The generator can be suspended at a yield when the socket closes.
  const other=hub.serve('a',{model},undefined,{promptTokens:1,first(){},draining:()=>false},'paid');
  const first=other.next();
  hub['streamFrame'](session,{type:'chunk',id:ids[2],data:{}},1);
  await first;
  hub['streamFrame'](session,{type:'error',id:ids[0],message:'upstream_503'},1);
  session.socket.close=()=>hub.close(session.socket);
  hub.penalize('a',model,'spot_check_failed');
  const results=await Promise.allSettled([b,c,other.next()]);
  expect(results.map(r=>r.status==='rejected' ? r.reason.message : 'success')).toEqual([
    'miner_error:upstream_503','miner_disconnected','miner_disconnected',
  ]);
  expect(slot.active).toBe(0);
  expect(slot.verified).toBe(false);
  expect(hub.pick(model,OPEN)).toBeNull();
  expect(hub.qualificationQuality('a',model)).toMatchObject({attempts:1,failed:1});
  expect(hub['routeHealth'].summary('a|'+model)).toMatchObject({attempts:3,errors:3});
});

test('disconnects, other denials and claimed spot errors still count against qualification',async()=>{
  for(const cause of ['ordinary','other','spoof','second-model']) {
    const {hub,session,start,ids}=busySession();
    const pending=start();
    if(cause==='spoof') hub['streamFrame'](session,{type:'error',id:ids[0],message:'spot_check_failed'},1);
    else if(cause==='other') hub.penalize('a',model,'missing_logprobs');
    else if(cause==='second-model'){
      session.models.set('other',{active:0,verified:true,max:1});
      hub.penalize('a','other','spot_check_failed');
      expect(session.state).toBe('serving');
    }
    hub.close(session.socket);
    await expect(pending).rejects.toThrow(cause==='spoof'?'miner_error:spot_check_failed':'miner_disconnected');
    expect(hub.qualificationQuality('a',model)).toMatchObject({attempts:1,failed:1});
  }
});

test('a delayed close from an older socket cannot take down a replacement hotkey stream',async()=>{
  const {hub,session,start,ids}=busySession();
  const old={...session,socket:{send(){},close(){}}};
  hub['sessions'].set(old.socket,old);
  const pending=start();
  hub['streamFrame'](old,{type:'error',id:ids[0],message:'upstream_503'},1);
  hub.close(old.socket);
  hub['streamFrame'](session,{type:'done',id:ids[0]},1);
  expect((await pending).done).toBe(true);
  expect(hub.qualificationQuality('a',model)).toMatchObject({attempts:1,failed:0});
});
