import {expect,test} from 'bun:test';
import {OpenDevicePilot} from '../src/open-device-pilot';

test('approved volunteers: single use, session-bound challenges and expiring device observations', async()=>{
  let now=12345, approved=new Set(['a','b']);
  const events:string[]=[], calls:string[]=[];
  const socket=()=>({send:(_frame:string)=>{},close:()=>{}});
  const pilot=new OpenDevicePilot(new Set(['a','b']), async()=>approved, async nonce=>{
    calls.push(nonce); return 'a'.repeat(64);
  },(_h,_m,outcome)=>events.push(outcome),()=>now);
  const a=socket(), b=socket(), live=()=>true;
  await pilot.challenge(a,'a','model',live);
  await pilot.observe(b,[{}],live);
  await pilot.observe(a,[{}],live);
  await pilot.observe(a,[{}],live);
  await pilot.challenge(b,'b','model',live);
  await pilot.observe(b,[{}],live);
  expect(events).toEqual(['challenge_sent','gpu_access_observed','challenge_sent','shared_gpu_access']);
  expect(calls.length).toBe(2);expect(new Set(calls).size).toBe(2);
  now+=60_001;
  await pilot.challenge(b,'b','other',live);
  await pilot.observe(b,[{}],live);
  expect(events.at(-1)).toBe('gpu_access_observed');
  now+=60_001;
  await pilot.challenge(b,'b','model',live);
  approved.clear();
  await pilot.observe(b,[{}],live);
  expect(events.filter(e=>e!=='challenge_sent').length).toBe(3);
  await pilot.challenge(a,'unlisted','model',live);
  await pilot.observe(a,[{}],live);
  expect(calls.length).toBe(4);
  approved=new Set(['b']); now+=900_001;
  await pilot.challenge(b,'b','model',live);
  await pilot.observe(b,[{}],live);
  expect(events.at(-1)).toBe('gpu_access_observed');
  now+=60_001;await pilot.challenge(b,'b','model',live);
  now+=60_001;await pilot.observe(b,[{}],live);
  expect(calls.length).toBe(5);
});

test('all-approved observations distinguish missing evidence and verifier outages', async () => {
  const events: string[] = [];
  const pilot = new OpenDevicePilot(null, async () => new Set(['a','b']), async () => { throw Error('offline'); },
    (_h,_m,event) => events.push(event));
  const socket = {send: (_s:string)=>{}, close:()=>{}};
  await pilot.challenge(socket,'not-approved','model',()=>true);
  expect(events).toEqual([]);
  await pilot.challenge(socket,'a','model',()=>true);
  await pilot.observe(socket,[],()=>true);
  await pilot.challenge(socket,'b','model',()=>true);
  await pilot.observe(socket,[{}],()=>true);
  expect(events).toEqual(['challenge_sent','single_gpu_evidence_unavailable','challenge_sent','verifier_unavailable']);
});

test('reassigned rental after disconnect has no concurrent device conflict',async()=>{
  const outcomes:string[]=[];
  const p=new OpenDevicePilot(null,async()=>new Set(['a','b']),async()=>'a'.repeat(64),
    (_k,_m,outcome)=>outcomes.push(outcome));
  let active=true;
  for (const [key,live] of [['a',()=>active],['b',()=>true]] as const) {
    const socket={send:()=>{},close:()=>{}};
    await p.challenge(socket,key,'m',live);
    await p.observe(socket,[{}],live);
    active=false;
  }
  expect(outcomes.filter(o=>o==='gpu_access_observed')).toHaveLength(2);
  expect(outcomes).not.toContain('shared_gpu_access');
});

test('reconfirmation requires fresh matching evidence from both active hotkeys',async()=>{
  let now=0;
  const outcomes:string[]=[];
  const p=new OpenDevicePilot(null,async()=>new Set(['a','b']),async()=>'c'.repeat(64),
    (_key,_model,event)=>outcomes.push(event),()=>now);
  const sockets={a:{send:()=>{},close:()=>{}},b:{send:()=>{},close:()=>{}}};
  for (const key of ['a','b','a','b'] as const) {
    now+=61_000;
    await p.challenge(sockets[key],key,'m',()=>true);
    await p.observe(sockets[key],[{}],()=>true);
  }
  expect(outcomes.filter(x=>x!=='challenge_sent')).toEqual([
    'gpu_access_observed','shared_gpu_access','shared_gpu_access','shared_gpu_access_reconfirmed'
  ]);
});

test('only allowlisted miner-reported reasons accompany unavailable outcomes',async()=>{
  const events:{event:string;reason?:string}[]=[];
  const p=new OpenDevicePilot(null,async()=>new Set(['a','b']),async()=>{throw Error('unexpected');},
    (_key,_model,event,reason)=>events.push({event,reason}));
  for(const [key,reason] of [['a','corelib_unsupported_arch'],['b','shared_gpu_access']]){
    const socket={send:()=>{},close:()=>{}};
    await p.challenge(socket,key,'m',()=>true);
    await p.observe(socket,[],()=>true,reason);
  }
  expect(events.filter(e=>e.event!=='challenge_sent')).toEqual([
    {event:'single_gpu_evidence_unavailable',reason:'corelib_unsupported_arch'},
    {event:'single_gpu_evidence_unavailable',reason:undefined}]);
});
