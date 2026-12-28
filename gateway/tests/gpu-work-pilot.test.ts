import {expect, test} from 'bun:test';
import {sr25519PairFromSeed, sr25519Sign, encodeAddress} from '@polkadot/util-crypto';
import {u8aToHex} from '@polkadot/util';
import {GpuWorkPilot, configureGpuWork, summarizeGpuWork, type GpuRoundReport} from '../src/gpu-work-pilot';
import {GPU_WORK_BATCH, GPU_WORK_MAX_PRODUCTS} from '../src/gpu-work';
import {ready, verifyHello, helloMessage, type Hello} from '../src/identity';
import {LivenessSchedule} from '../src/liveness-schedule';
import {Hub,OPEN} from '../src/hub';

function rig() {
  const checks: boolean[] = [];
  const reports: GpuRoundReport[] = [];
  const pilot = new GpuWorkPilot('m', r => reports.push(r));
  const hub = new Hub({gpuWorkPilot: pilot, attestor: null, fingerprints: new Map(), attestationTtlMs: 1000,
    isRegistered: () => true, events: {check(_,kind,ok) { if (kind === 'liveness') checks.push(ok); }}});
  function session(hotkey: string, opts = true, active = 0, version = '0.2.5') {
    const frames: Record<string, any>[] = [];
    const socket = {send(data: string) {frames.push(JSON.parse(data)); return data.length;}, close() {}};
    hub.open(socket);
    const s = hub['sessions'].get(socket)!;
    s.hello = {type:'hello', hotkey, session_key:'', models:[{id:'m',max_concurrency:4}], tier:'open',
      signature:'', version, gpu_work_v1: opts};
    s.tier = 'open';
    s.state = 'serving';
    s.models.set('m', {max:4,active,verified:true});
    hub['byHotkey'].set(hotkey, s);
    return {socket, frames};
  }
  return {hub,pilot,reports,session,checks};
}

for (const release of ['0.2.6','0.2.7']) test(release+' miners participate alongside 0.2.5 without accepting unknown versions', () => {
  const {hub, session} = rig();
  const a = session('baseline'), b = session('updated', true, 0, release);
  const future = session('future', true, 0, '0.2.8');
  expect(hub.idleCapacitySlots().map(s => s.hotkey).sort()).toEqual(['baseline','updated']);
  hub.sampleGpuWork();
  expect(a.frames[1]?.type).toBe('gpu_work_challenge');
  expect(b.frames[1]?.type).toBe('gpu_work_challenge');
  expect(future.frames).toHaveLength(1);
  hub.close(b.socket);
});

test('pilot starts capable sessions together, records coverage and drops the comparison when a peer disconnects', () => {
  const {hub, reports, session} = rig();
  const a = session('a'), b = session('b'), old = session('old', true, 0, '0.2.4');
  session('connector-only', false);
  hub.sampleGpuWork();
  hub.sampleGpuWork();
  expect(a.frames.map(f => f.type)).toEqual(['challenge', 'gpu_work_challenge']);
  expect(b.frames[1].nonce).not.toBe(a.frames[1].nonce);
  expect(old.frames).toHaveLength(1);
  hub.close(b.socket);
  expect(a.frames.at(-1)).toMatchObject({type:'gpu_work_cancel', nonce:a.frames[1].nonce});
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({eligible:3, target_version:'0.2.5', missing_native_capability:1, tested:2, reason:'serving_or_session_changed', status:'inconclusive'});
  expect(reports[0].samples.every(s => s.share_of_tested_work === null && s.products === null)).toBe(true);
});

test('busy miners are left alone and missing proof never earns a share', async () => {
  const {hub,reports,session} = rig();
  hub.sampleGpuWork();
  expect(reports.at(-1)?.reason).toBe('no_capable_sessions');
  const busy = session('a', true, 1);
  hub.sampleGpuWork();
  expect(busy.frames).toHaveLength(1);
  expect(reports.at(-1)?.reason).toBe('cohort_busy');
  hub.close(busy.socket);
  const solo = session('b');
  hub.sampleGpuWork();
  await hub.message(solo.socket, JSON.stringify({type:'gpu_work_unavailable',nonce:solo.frames[1].nonce}));
  expect(reports.at(-1)?.reason).toBe('incomplete_proofs');
});

test('large networks get a bounded concurrent sample with explicit coverage', () => {
  const {hub,reports,session} = rig();
  const idle = Array.from({length:40}, (_, i) => session('idle'+i));
  const busy = session('busy', true, 1), older = session('older', false);
  hub.sampleGpuWork();
  const selected = idle.filter(s => s.frames.some(f => f.type === 'gpu_work_challenge'));
  expect(selected).toHaveLength(32);
  expect(busy.frames).toHaveLength(1);
  expect(older.frames).toHaveLength(1);
  hub.close(selected[0].socket);
  expect(reports.at(-1)).toMatchObject({eligible:42, capable:41, idle_capable:40, tested:32, status:'inconclusive'});
});

test('a confirmed customer dispatch interrupts the trial immediately after a successful write', async () => {
  const {hub,reports,session} = rig();
  const {socket,frames} = session('a');
  hub.sampleGpuWork();
  const stream = hub.serve('a',{model:'m'},undefined,{promptTokens:1,first() {},draining:()=>false},'paid');
  const first = stream.next();
  expect(frames.slice(-2).map(f=>f.type)).toEqual(['serve','gpu_work_cancel']);
  await hub.message(socket, JSON.stringify({type:'done',id:frames.at(-2)!.id}));
  expect((await first).done).toBe(true);
  expect(reports.at(-1)?.reason).toBe('serving_or_session_changed');
});

test('inference comparisons reserve a serving slot and use the priority marker only on capable clients', async () => {
  const {hub,session} = rig();
  session('pre-pilot', true, 0, '0.2.4');
  const modern = session('modern'), legacy = session('legacy', false);
  hub['sessions'].get(modern.socket)!.hello!.serving_probe_v1 = true;
  const privateMiner = session('private');
  hub['sessions'].get(privateMiner.socket)!.tier = 'private';
  const loaded = session('loaded');
  hub['sessions'].get(loaded.socket)!.models.set('other',{max:2, active:1, verified:true});
  const single = session('single');
  hub['sessions'].get(single.socket)!.models.get('m')!.max = 1;
  expect(hub.idleCapacitySlots().filter(s=>s.model==='m').map(s=>s.hotkey).sort()).toEqual(['legacy','modern']);
  const signal = new AbortController().signal;
  expect(() => hub.serveCapacityProbe('pre-pilot', {model:'m'}, signal)).toThrow('miner_unavailable');
  for (const [key, peer] of [['modern',modern],['legacy',legacy]] as const) {
    const stream = hub.serveCapacityProbe(key, {model:'m'}, signal), first = stream.next();
    const frame = peer.frames.at(-1)!;
    expect(frame.type).toBe('serve');
    expect(frame.capacity_probe).toBe(key === 'modern' ? true : undefined);
    expect(frame.body).toEqual({model:'m'});
    await hub.message(peer.socket, JSON.stringify({type:'done',id:frame.id}));
    await first;
  }
  await expect(hub.serveCapacityProbe('single',{model:'m'},signal).next()).rejects.toThrow('miner_busy');
  const actual = hub.serve('modern',{model:'m'}), first = actual.next();
  const paid = modern.frames.at(-1)!;
  expect(paid.capacity_probe).toBeUndefined();
  await hub.message(modern.socket,JSON.stringify({type:'done',id:paid.id}));
  await first;
});

test('a capable older pair drains existing streams and resumes ordinary routing after its audit', async () => {
  const {hub,session} = rig();
  const a=session('a',false,0,'0.2.2'), b=session('b',false,0,'0.2.2');
  session('alternative');
  for (const peer of [a,b]) {
    const s=hub['sessions'].get(peer.socket)!;
    s.ip='shared';
    s.hello!.serving_probe_v1=true;
  }
  const active=hub.serve('a',{model:'m'}), pending=active.next();
  const original=a.frames.at(-1)!.id;
  const audit=new AbortController();
  const idle=hub.reserveEssayPair(['a','b'],'m',audit);
  if (typeof idle==='string') throw Error(idle);
  expect(idle()).toBe(false);
  expect(hub.pick('m',OPEN,undefined,undefined,'cached-conversation')).toBe('alternative');
  expect(a.frames.some(f=>f.type==='cancel')).toBe(false);
  await hub.message(a.socket,JSON.stringify({type:'done',id:original}));
  await pending;
  expect(idle()).toBe(true);
  const probe=hub.serveCapacityProbe('a',{model:'m'},audit.signal,audit.signal), result=probe.next();
  const frame=a.frames.at(-1)!;
  expect(frame.capacity_probe).toBe(true);
  await hub.message(a.socket,JSON.stringify({type:'done',id:frame.id}));
  await result;
  audit.abort('finished');
  expect(hub.pick('m',OPEN,undefined,new Set(['a']))).toBe('a');
  expect(hub.pick('m',OPEN,undefined,new Set(['b']))).toBe('b');
});

test('only a confirmed short-check referral may audit across addresses and both connectors must yield to customers', () => {
  const {hub,session} = rig();
  const a=session('a'), b=session('b');
  for (const [key,p] of [['a',a],['b',b]] as const) {
    const s=hub['sessions'].get(p.socket)!;
    s.ip=key;
    s.hello!.serving_probe_v1=true;
  }
  const audit=new AbortController();
  expect(hub.reserveEssayPair(['a','b'],'m',audit)).toBe('offline_or_peer_group_changed');
  hub['sessions'].get(a.socket)!.hello!.serving_probe_v1=false;
  expect(hub.reserveEssayPair(['a','b'],'m',audit,'confirmed_short_checks')).toBe('preemptible_probe_unavailable');
  hub['sessions'].get(a.socket)!.hello!.serving_probe_v1=true;
  expect(typeof hub.reserveEssayPair(['a','b'],'m',audit,'confirmed_short_checks')).toBe('function');
  audit.abort();
  for (const p of [a,b]) expect(hub['sessions'].get(p.socket)!.essayAudit).toBeUndefined();
});

test('held pair yields synchronously when it is the only allowed route; unsupported clients never acquire a hold', () => {
  const {hub,session}=rig();
  const a=session('a',false,0,'0.2.2'), b=session('b',false,0,'0.2.2');
  for (const p of [a,b]) hub['sessions'].get(p.socket)!.ip='shared';
  const audit=new AbortController();
  expect(hub.reserveEssayPair(['a','b'],'m',audit)).toBe('preemptible_probe_unavailable');
  for (const p of [a,b]) expect(hub['sessions'].get(p.socket)!.essayAudit).toBeUndefined();
  for (const p of [a,b]) hub['sessions'].get(p.socket)!.hello!.serving_probe_v1=true;
  expect(typeof hub.reserveEssayPair(['a','b'],'m',audit)).toBe('function');
  expect(hub.pick('m',OPEN,undefined,new Set(['b']))).toBe('b');
  expect(audit.signal.reason).toBe('customer_needs_route');
  for (const p of [a,b]) expect(hub['sessions'].get(p.socket)!.essayAudit).toBeUndefined();
});

test('stock miner pair returns a same-stream measurement, releases routing and sends zero audit frames',async()=>{
  const {hub,session}=rig();
  const a=session('a',false,0,'0.2.2'), b=session('b',false,0,'0.2.2');
  session('alternative',false,0,'0.2.2');
  for(const p of [a,b]) hub['sessions'].get(p.socket)!.ip='shared';
  const observation=hub.observeStreamPair(['a','b'],'m');
  const timing=(meter:()=>number)=>({first(){},draining:()=>false,promptTokens:32,passiveTokens:meter});
  let count=2;
  const stream=hub.serve('a',{model:'m'},undefined,timing(()=>count)); let next=stream.next();
  const id=a.frames.at(-1)!.id;
  const chunk=(id:string)=>JSON.stringify({type:'chunk',id,data:{choices:[{delta:{content:'output'}}]}});
  await hub.message(a.socket,chunk(id)); await next; next=stream.next();
  await Bun.sleep(800);
  count=82;await hub.message(a.socket,chunk(id));await next;next=stream.next();
  const peer=hub.serve('b',{model:'m'},undefined,timing(()=>3)); let pn=peer.next();
  const pid=b.frames.at(-1)!.id;
  expect(hub.pick('m',OPEN)).toBe('alternative');
  await hub.message(b.socket,chunk(pid)); await pn; pn=peer.next();
  await Bun.sleep(800);
  count=114;await hub.message(a.socket,chunk(id));await next;next=stream.next();
  await hub.message(b.socket,chunk(pid));await pn;pn=peer.next();
  await hub.message(b.socket,JSON.stringify({type:'done',id:pid}));await pn;
  await Bun.sleep(800);
  count=194;await hub.message(a.socket,chunk(id));await next;next=stream.next();
  const measured=await observation;
  expect(measured).toMatchObject({status:'measured',before:{tokens:80},during:{tokens:32},after:{tokens:80}});
  expect(hub.pick('m',OPEN,undefined,new Set(['b']))).toBe('b');
  await hub.message(a.socket,JSON.stringify({type:'done',id}));await next;
  for(const p of [a,b]){
    expect(p.frames.filter(f=>f.type==='serve')).toHaveLength(1);
    expect(p.frames.some(f=>f.capacity_probe || f.type==='cancel')).toBe(false);
    expect(hub['sessions'].get(p.socket)!.observers).toBeUndefined();
  }
});

test('watching is read-only until overlap and operator cancellation and disconnect release every reference',async()=>{
  const {hub,session}=rig();
  const a=session('a',false,0,'0.2.2'),b=session('b',false,0,'0.2.2');
  for(const p of [a,b]) hub['sessions'].get(p.socket)!.ip='shared';
  const operator=new AbortController(), first=hub.observeStreamPair(['a','b'],'m',operator.signal);
  expect(hub.pick('m',OPEN,undefined,new Set(['a']))).toBe('a');
  operator.abort();
  expect((await first).status).toBe('operator_cancelled');
  const second=hub.observeStreamPair(['a','b'],'m');hub.close(b.socket);
  expect((await second).status).toBe('session_changed');
  expect(hub['sessions'].get(a.socket)!.observers).toBeUndefined();
});

test('two overlapping pairs can hold only one pair and the last eligible customer route releases it immediately',async()=>{
  const {hub,session}=rig(), keys=['a','b','c','d'];
  const nodes=keys.map((key,i)=>{
    const node=session(key,false,0,'0.2.2');
    hub['sessions'].get(node.socket)!.ip=i<2?'first-site':'second-site';
    return node;
  });
  const operator=new AbortController();
  const first=hub.observeStreamPair(['a','b'],'m',operator.signal);
  const second=hub.observeStreamPair(['c','d'],'m',operator.signal);
  let count=1;
  const streams=nodes.map((_,i)=>hub.serve(keys[i],{model:'m'},undefined,
    {promptTokens:1,first(){},draining:()=>false,passiveTokens:()=>count}));
  const pending=new Map<number,ReturnType<typeof streams[number]['next']>>();
  const start=(i:number)=>pending.set(i,streams[i].next());
  const output=async(i:number)=>{
    await hub.message(nodes[i].socket,JSON.stringify({type:'chunk',id:nodes[i].frames.at(-1)!.id,data:{choices:[{delta:{content:'x'}}]}}));
    await pending.get(i); pending.set(i,streams[i].next());
  };
  start(0);start(2);await output(0);await output(2);await Bun.sleep(800);count=41;
  start(1);start(3);
  expect(nodes.map(n=>!!hub['sessions'].get(n.socket)!.essayAudit?.pauseRouting)).toEqual([true,true,false,false]);
  expect(hub.pick('m',OPEN,undefined,new Set(['b']))).toBe('b');
  expect((await first).status).toBe('customer_needs_route');
  expect(nodes.some(n=>hub['sessions'].get(n.socket)!.essayAudit?.pauseRouting)).toBe(false);
  operator.abort();expect((await second).status).toBe('operator_cancelled');
  for(let i=0;i<nodes.length;i++){
    await hub.message(nodes[i].socket,JSON.stringify({type:'done',id:nodes[i].frames.at(-1)!.id}));
    await pending.get(i);
  }
});

test('capability opt-in is signed and old transcripts remain compatible', async () => {
  await ready;
  const pair = sr25519PairFromSeed(new Uint8Array(32).fill(23)), nonce='c'.repeat(64);
  const hello: Hello = {type:'hello',hotkey:encodeAddress(pair.publicKey),session_key:'d'.repeat(64),models:[{id:'m',max_concurrency:1}],
    tier:'open',version:'test',signature:''};
  hello.signature = u8aToHex(sr25519Sign(helloMessage(nonce,hello),pair));
  expect(await verifyHello(nonce,hello)).toBe(true);
  hello.serving_probe_v1 = true;
  expect(await verifyHello(nonce,hello)).toBe(false);
  hello.signature = u8aToHex(sr25519Sign(helloMessage(nonce,hello),pair));
  expect(await verifyHello(nonce,hello)).toBe(true);
  hello.gpu_work_v1 = true;
  expect(await verifyHello(nonce,hello)).toBe(false);
  hello.signature = u8aToHex(sr25519Sign(helloMessage(nonce,hello),pair));
  expect(await verifyHello(nonce,hello)).toBe(true);
  hello.gpu_work_devices = 2;
  expect(await verifyHello(nonce,hello)).toBe(false);
  hello.signature = u8aToHex(sr25519Sign(helloMessage(nonce,hello),pair));
  expect(await verifyHello(nonce,hello)).toBe(true);
  delete hello.gpu_work_v1;
  expect(await verifyHello(nonce,hello)).toBe(false);
});

test('pilot configuration cannot enable automatic penalties', () => {
  expect(configureGpuWork({})).toBeUndefined();
  expect(() => configureGpuWork({KITANI_GPU_WORK_MODE:'enforce'})).toThrow();
  expect(() => configureGpuWork({KITANI_GPU_WORK_MODE:'observe'})).toThrow();
  expect(configureGpuWork({KITANI_GPU_WORK_MODE:'observe',KITANI_GPU_WORK_MODEL:'m'})).toBe('m');
});

test('dividing fixed completed work over ten keys or signing a larger device count adds no measured share', () => {
  const sample = (hotkey:string, products:number, declaredDevices:number) => ({
    hotkey, declaredDevices, result:{nonce:'a'.repeat(64), status:'verified' as const, elapsedMs:3000, batch:GPU_WORK_BATCH, products},
  });
  const split = Array.from({length:10}, (_, i) => sample(String(i), 3, 8));
  const report = summarizeGpuWork([...split, sample('one', 30, 1), sample('dual', 60, 2)]);
  expect(report.reason).toBe('completed');
  expect(report.samples.slice(0, 10).reduce((sum, row) => sum + row.share_of_tested_work!, 0)).toBeCloseTo(0.25);
  expect(report.samples[10].share_of_tested_work).toBe(0.25);
  expect(report.samples[11].share_of_tested_work).toBe(0.5);
  const clipped = summarizeGpuWork([sample('one', 30, 1), sample('fast', GPU_WORK_MAX_PRODUCTS, 1)]);
  expect(clipped.reason).toBe('measurement_ceiling');
  expect(clipped.samples.every(s => s.share_of_tested_work === null)).toBe(true);
});

test('sampling distinguishes paid traffic from active free work and synthetic checks',async()=>{
  const {hub,pilot,session}=rig();
  const timing={promptTokens:100,first:()=>{},draining:()=>false};
  const busy:string[][]=[];
  const unpaid:string[][]=[];
  pilot.start=cs=>{
    busy.push(cs.filter(c=>c.paidBusy).map(c=>c.hotkey));
    unpaid.push(cs.filter(c=>c.unpaidBusy).map(c=>c.hotkey));
  };
  for(const name of ['paid','free','probe']){
    const {socket,frames}=session(name);
    const stream=hub.serve(name,{model:'m'},undefined,name==='probe'?undefined:timing,
      name==='paid'?'paid':name==='free'?{free:()=>true}:undefined);
    const first=stream.next();
    hub.sampleGpuWork();
    await hub.message(socket,JSON.stringify({type:'done',id:frames.at(-1)!.id}));
    await first;
  }
  hub.sampleGpuWork();
  expect(busy).toEqual([['paid'],[],[],[]]);
  expect(unpaid).toEqual([[],['free'],['probe'],[]]);
});

test('unpaid overlap requires a recent live dispatch on the same session, never a hold or slot count', async()=>{
  const {hub,pilot,session}=rig();
  let now=1000;
  hub['now']=()=>now;
  const {socket,frames}=session('a');
  session('busy',true,1);
  hub['sessions'].get(socket)!.models.get('m')!.holding=true;
  const overlaps:string[][]=[];
  pilot.start=cs=>{ overlaps.push(cs.filter(c=>c.unpaidBusy).map(c=>c.hotkey)); };
  hub.sampleGpuWork();
  const ctrl=new AbortController();
  const load=hub.serveLoadTest('a',{model:'m'},ctrl.signal).next();
  hub.sampleGpuWork();
  now+=15_000;
  hub.sampleGpuWork();
  await hub.message(socket,JSON.stringify({type:'done',id:frames.at(-1)!.id}));
  await load;
  const probe=hub.serveCapacityProbe('a',{model:'m'},ctrl.signal).next();
  hub.sampleGpuWork();
  ctrl.abort();
  hub.sampleGpuWork();
  await expect(probe).rejects.toThrow('cancelled');
  const pending=hub.collect('a',{model:'m'});
  session('a');
  hub.sampleGpuWork();
  await hub.message(socket,JSON.stringify({type:'done',id:frames.at(-1)!.id}));
  await pending;
  expect(overlaps).toEqual([[],['a'],[],['a'],[],[]]);
});

test('spot replay interrupts as unpaid only after a positive send',async()=>{
  for(const result of [0,-1,1]){
    const {hub,pilot,session}=rig();
    session('origin');
    const {socket,frames}=session('peer');
    const calls:boolean[]=[];
    pilot.interrupt=(_,paid,unpaid)=>{
      expect(frames.at(-1)?.type).toBe('serve');
      expect(paid).toBe(false);
      calls.push(!!unpaid);
    };
    socket.send=data=>{frames.push(JSON.parse(data));return result;};
    const pending=hub.collectIdlePeer('peer','origin','open',{model:'m'},10);
    pilot.start=cs=>{expect(cs.some(c=>c.unpaidBusy)).toBe(result>0);};
    hub.sampleGpuWork();
    if(result===0) await expect(pending).rejects.toThrow('gateway_send');
    else {
      await hub.message(socket,JSON.stringify({type:'done',id:frames.at(-1)!.id}));
      await pending;
    }
    expect(calls).toEqual(result===0?[]:[result>0]);
  }
});

test('failed or backpressured paid writes cannot excuse a round',async()=>{
  for(const result of [0,-1,1]){
    const {hub,pilot,session}=rig();
    const {socket,frames}=session('peer');
    const calls:boolean[]=[];
    pilot.interrupt=(_,paid)=>{calls.push(!!paid);};
    socket.send=data=>{frames.push(JSON.parse(data));return result;};
    const pending=hub.serve('peer',{model:'m'},undefined,{promptTokens:1,first(){},draining:()=>false},'paid').next();
    pilot.start=cs=>{expect(cs.some(c=>c.paidBusy)).toBe(result>0);};
    hub.sampleGpuWork();
    if(result===0) await expect(pending).rejects.toThrow('gateway_send');
    else {
      await hub.message(socket,JSON.stringify({type:'done',id:frames.at(-1)!.id}));
      await pending;
    }
    expect(calls).toEqual(result===0?[]:[result>0]);
  }
});

test('confirmed paid saturation defers until a real liveness probe fits in the same slot', async () => {
  const {hub,session,checks}=rig();
  const {socket,frames}=session('peer');
  const timing={promptTokens:1,first(){},draining:()=>false};
  const requests=Array.from({length:4},()=>hub.serve('peer',{model:'m'},undefined,timing,'paid').next());
  const ids=frames.filter(f=>f.type==='serve').map(f=>f.id);
  expect(ids).toHaveLength(4);
  let now=0;
  const schedule=new LivenessSchedule(300_000,()=>now,()=>0);
  let pending:ReturnType<Hub['liveness']>|undefined;
  const tick=()=>schedule.tick(()=>['peer'],async()=>[],key=>pending=hub.liveness(key));
  await tick();
  expect(await pending).toBe('held');
  expect(checks).toEqual([]);
  expect(frames.filter(f=>f.type==='serve')).toHaveLength(4);
  const finish=(id:string)=>hub.message(socket,JSON.stringify({type:'done',id}));
  await finish(ids[0]); await requests[0];
  now=10_000;
  await tick();
  const probe=frames.at(-1)!;
  expect(ids).not.toContain(probe.id);
  await hub.message(socket,JSON.stringify({type:'chunk',id:probe.id,data:{choices:[{delta:{content:'ok'}}]}}));
  await pending;
  now=15_000;
  await tick();
  expect(checks).toEqual([true]);
  expect(frames.filter(f=>f.type==='serve')).toHaveLength(5);
  for (const id of ids.slice(1)) await finish(id);
  await Promise.all(requests);
});

test('unpaid, queued, untimed and other-model streams cannot qualify a full slot for paid deferral', async () => {
  for (const mode of ['free','queued','untimed','other']) {
    const {hub,session,checks}=rig();
    const {socket,frames}=session('peer');
    const s=hub['sessions'].get(socket)!;
    s.models.get('m')!.max=2;
    const timing={promptTokens:1,first(){},draining:()=>false};
    const first=hub.serve('peer',{model:'m'},undefined,timing,'paid').next();
    if (mode==='queued') socket.send=data=>{frames.push(JSON.parse(data));return -1;};
    const second=hub.serve('peer',{model:'m'},undefined,mode==='untimed'?undefined:timing,
      mode==='free'||mode==='other'?{free:()=>true}:'paid').next();
    const all=[first,second];
    if (mode==='other') {
      s.models.set('other',{max:1,active:0,verified:true});
      all.push(hub.serve('peer',{model:'other'},undefined,timing,'paid').next());
    }
    expect(await hub.liveness('peer')).toBe('recorded');
    expect(checks).toEqual([false]);
    for (const f of frames.filter(f=>f.type==='serve')) await hub.message(socket,JSON.stringify({type:'done',id:f.id}));
    await Promise.all(all);
  }
});
