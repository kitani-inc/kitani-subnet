import {test,expect,spyOn} from 'bun:test';
import {challenges,prepareImages,grids} from '../src/vision';
import {Hub} from '../src/hub';
const model='qwen/qwen4-35b-a3b';
test('vision normalizes pixels, rejects untrusted input and excludes encoded bytes',async()=>{
 for(const [name,grid] of grids){
   const {messages}=challenges()[0];
   expect(await prepareImages({model:name,messages})).toBe((224/grid)**2);
   expect(messages[0].content[0].image_url?.url.startsWith('data:image/jpeg;base64,')).toBe(true);
 }
 const {messages}=challenges()[0];
 await expect(prepareImages({model:'unknown',messages})).rejects.toMatchObject({status:422});
 await expect(prepareImages({model,messages:Array(5).fill(messages[0])})).rejects.toMatchObject({status:422});
 for(const url of ['https://example.com/x','file:///bad','data:image/jpeg;base64,AAAA']){
   const body={model,messages:[{role:'user',content:[{type:'image_url',image_url:{url}}]}]};
   await expect(prepareImages(body)).rejects.toMatchObject({status:422});
 }
});
test('text qualification alone, lease expiry and reconnect cannot grant vision',()=>{
 const h=new Hub({} as any), slot={verified:true,visionUntil:0};
 const sessions=(h as any).byHotkey;
 sessions.set('a',{state:'serving',models:new Map([[model,slot]])});
 expect(h.visionReady('a',model)).toBe(false);
 slot.visionUntil=Date.now()+60000;
 expect(h.visionReady('a',model)).toBe(true);
 expect(h.visionReady('a',model+'-uncensored')).toBe(false);
 sessions.set('a',{state:'serving',models:new Map([[model,{verified:true}]])});
 expect(h.visionReady('a',model)).toBe(false);
});

import {chat} from '../src/app';
test('image billing clamps forged usage and dispatch intersects ZDR with session proof',async()=>{
 let candidates:string[]=[];
 const hub={launchEnabled:()=>false,models:()=>[model],hotkeys:()=>['a','b','c'],
    sessionOwner:(key:string)=>key,linkedHotkeys:()=>new Set(),visionReady:(key:string)=>key!=='c',
    pick:(_:string,tiers:any,skip:any,allowed:Set<string>)=>{candidates=[...allowed];return candidates[0]},
    tierOf:()=> 'open',penalize:()=>{},isLaunch:()=>false,
    async *serve(){yield {choices:[{index:0,delta:{content:'blue'},finish_reason:'stop'}],usage:{prompt_tokens:9999999,completion_tokens:1}}}
 };
 const deps={internalKey:'test',hub,epochs:{recordServed:async()=>{},recordCheck:async()=>{}},
   context:{checkContext:async()=>32},zdrPolicy:{approvedHotkeys:async()=>new Set(['a','c'])},
   tokenizers:new Map([[model,{count:()=>7}]])};
 const req=new Request('http://localhost/internal/v1/zdr/chat/completions',{method:'POST',
   headers:{authorization:'Bearer test','x-kitani-job-id':'test','x-kitani-input-reserved':'10000'},
   body:JSON.stringify({model,messages:challenges()[0].messages,max_tokens:32})});
 const freeRequest=()=>new Request('http://localhost/internal/v1/free/zdr/chat/completions',{method:'POST',
   headers:{authorization:'Bearer test','x-kitani-job-id':'test','x-kitani-input-reserved':'10000'},
   body:JSON.stringify({model,messages:challenges()[0].messages,max_tokens:32})});
 await expect(chat(deps as any,freeRequest(),true,true)).rejects.toMatchObject({status:503});
 await expect(chat({...deps,moderateFreeImage:async()=>true} as any,freeRequest(),true,true)).rejects.toMatchObject({status:403});
 expect(candidates).toEqual([]);
 const freeResponse=await chat({...deps,moderateFreeImage:async(url:string)=>{
   expect(url.startsWith('data:image/jpeg;base64,')).toBe(true);
   return false;
 },epochs:{recordServed:()=>{throw Error('Free requests cannot earn rewards')}}} as any,freeRequest(),true,true);
 expect(freeResponse.status).toBe(200);
 expect(candidates).toEqual(['a']);
 await freeResponse.text();
 const res=await chat(deps as any,req,true);
 expect(candidates).toEqual(['a']);
 expect((await res.json() as any).usage.prompt_tokens).toBe(56);
});

import {visionFailure} from '../src/vision';

test('GLM probe grades only complete final content with image usage and logprobs',()=>{
 const reasoning={choices:[{delta:{reasoning_content:'red'}}]};
 const answer={choices:[{delta:{content:'Red.'},finish_reason:'stop',logprobs:{content:[{token:'Red',logprob:-0.1}]}}]};
 const usage={usage:{prompt_tokens:110}};
 expect(visionFailure([reasoning,answer,usage],'red',64)).toBeNull();
 expect(visionFailure([reasoning,usage],'red',64)).toBe('no_final_answer');
 expect(visionFailure([reasoning,answer,usage],'blue',64)).toBe('wrong_answer');
 expect(visionFailure([answer,{usage:{prompt_tokens:78}}],'red',64)).toBe('invalid_usage');
 expect(visionFailure([{choices:[{delta:{content:'red'}}]},usage],'red',64)).toBe('missing_logprobs');
 expect(visionFailure([answer,{choices:[{finish_reason:'length'}]},usage],'red',64)).toBe('truncated');
});
test('GLM uses supported low effort with bounded headroom and fails closed on a rejection',async()=>{
 const glm='z-ai/glm-5.3-flash-uncensored';
 const hub=new Hub({} as any);
 const slot={verified:true,max:1,active:0,visionUntil:Date.now()+60000};
 (hub as any).byHotkey.set('test',{state:'serving',models:new Map([[glm,slot]])});
 let request:any;
 (hub as any).collectFrom=async(_:unknown,body:any)=>{request??=body;throw Error('miner_error:upstream_400');};
 await hub.probeVision();
 expect(request).toMatchObject({model:glm,reasoning_effort:'low',max_tokens:256,logprobs:true,temperature:0});
 expect(hub.visionReady('test',glm)).toBe(false);
 expect(slot.verified).toBe(true);
});

test('free images enforce the smaller budget across the entire conversation',async()=>{
  const messages=challenges()[0].messages;
  await expect(prepareImages({model,messages:[...messages,...challenges()[1].messages]},true)).rejects.toMatchObject({status:422});
  const big='data:image/png;base64,'+Buffer.alloc(5242881).toString('base64');
  await expect(prepareImages({model,messages:[{role:'user',content:[{type:'image_url',image_url:{url:big}}]}]},true)).rejects.toMatchObject({status:422});
});

import * as vision from '../src/vision';

function rig(active=0,max=2) {
  const clock={now:100_000};
  const hub=new Hub({now:()=>clock.now} as any);
  const frames:any[]=[];
  const socket={send(raw:string){frames.push(JSON.parse(raw));return 1;}};
  const slot={active,max,verified:true,holding:false,visionUntil:0,nextVision:0};
  const session={state:'serving',models:new Map([[model,slot]]),socket,hello:{hotkey:'peer'}};
  hub['sessions'].set(socket as any,session as any);
  hub['byHotkey'].set('peer',session as any);
  const reply=(data:any)=>hub.message(socket as any,JSON.stringify(data));
  return {hub,clock,slot,session,frames,reply};
}

function success(color:string) {
  return [{choices:[{delta:{content:color},finish_reason:'stop',
    logprobs:{content:[{token:color,logprob:-0.1}]}}],usage:{prompt_tokens:100}}];
}

test('busy session renews with one spare slot only after three complete checks; expiry stays fixed',async()=>{
  const {hub,slot,clock}=rig(4,5);
  const samples=challenges();
  const mock=spyOn(vision,'challenges').mockReturnValue(samples);
  let calls=0;
  try {
    (hub as any).collectFrom=async()=>{
      expect(hub.visionReady('peer',model)).toBe(false);
      return success(samples[calls++].answer);
    };
    await hub.probeVision();
    expect(calls).toBe(3);
    expect(slot.nextVision).toBe(clock.now+45*60_000);
    expect(slot.visionUntil).toBe(clock.now+65*60_000);
    expect(hub.visionReady('peer',model)).toBe(true);
    clock.now=slot.nextVision;
    slot.active=5;
    await hub.probeVision();
    expect(calls).toBe(3);
    clock.now=slot.visionUntil;
    expect(hub.visionReady('peer',model)).toBe(false);
  } finally {mock.mockRestore();}
});

test('paid dispatch reclaims a vision slot, cancels first and never extends the existing proof',async()=>{
  const {hub,slot,frames,reply,clock}=rig(1,2);
  const expiry=slot.visionUntil=clock.now+10_000;
  const pending=hub.probeVision();
  for(let i=0;i<100&&!frames.length;i++)await Bun.sleep(2);
  expect(slot.active).toBe(2);
  await hub.probeVision();
  expect(frames.length).toBe(1);
  const paid=hub.serve('peer',{model},undefined,undefined,'paid').next();
  expect(frames.map(f=>f.type)).toEqual(['serve','cancel','serve']);
  expect(frames[1].id).toBe(frames[0].id);
  await reply({type:'done',id:frames[2].id});
  await paid;await pending;
  expect(slot.active).toBe(1);
  expect(slot.visionUntil).toBe(expiry);
  expect(slot.nextVision).toBe(clock.now+60_000);
  clock.now=expiry;
  expect(hub.visionReady('peer',model)).toBe(false);
});

test('holds, spot checks, audits, draining and a saturated model prevent probe dispatch',async()=>{
  const {hub,slot,session,frames}=rig();
  slot.holding=true;await hub.probeVision();slot.holding=false;
  for(const flag of ['spotReplay','essayAudit','draining']){
    (session as any)[flag]=true;await hub.probeVision();delete (session as any)[flag];
  }
  slot.active=slot.max;await hub.probeVision();
  expect(slot.nextVision).toBe(0);
  expect(frames).toHaveLength(0);
});

test('a wire error cannot impersonate local preemption or excuse a failed renewal',async()=>{
  const {hub,slot,reply,frames,clock}=rig(1,2);
  slot.visionUntil=clock.now+60_000;
  const pending=hub.probeVision();
  for(let i=0;i<100&&!frames.length;i++)await Bun.sleep(2);
  await reply({type:'error',id:frames[0].id,message:'free_preempted'});
  await pending;
  expect(slot.visionUntil).toBe(0);
  expect(slot.nextVision).toBe(clock.now+15*60_000);
});

test('400 diagnostics use only synthetic text once, redact labels and never grant a pass',async()=>{
  const {hub,slot,clock}=rig();
  slot.visionUntil=clock.now+60_000;
  const sent:any[]=[];
  const logs:string[]=[];
  const log=spyOn(console,'info').mockImplementation((s)=>logs.push(s));
  try{
    (hub as any).collectFrom=async(_:unknown,body:any)=>{
      sent.push(body);
      if(!vision.hasImages(body))return success('green');
      throw Object.assign(Error('miner_error:upstream_400'),{rejection:{reason:'unsupported',parameter:'DO_NOT_LOG'}});
    };
    await hub.probeVision();
    expect(sent.length).toBe(2);
    expect(sent[1].messages[0].content).toEqual([sent[0].messages[0].content[1]]);
    expect(slot.visionUntil).toBe(0);
    clock.now=slot.nextVision;await hub.probeVision();
    expect(sent.length).toBe(3);
    expect(JSON.parse(logs[0])).toMatchObject({reason:'upstream_400',textControl:'generated',detail:{reason:'unsupported',parameter:'unknown'}});
    expect(logs.join('')).not.toMatch(/DO_NOT_LOG|base64|square/);
  }finally{log.mockRestore();}
});

test('a new session never inherits an in-flight check or partial proof',async()=>{
  const {hub,slot,session}=rig();
  const samples=challenges();
  const mock=spyOn(vision,'challenges').mockReturnValue(samples);
  const next={...slot};
  let count=0;
  try {
    (hub as any).collectFrom=async()=>{
      if(count===2)hub['byHotkey'].set('peer',{...session,models:new Map([[model,next]])} as any);
      return success(samples[count++].answer);
    };
    await hub.probeVision();
    expect(count).toBe(3);
    expect(slot.visionUntil).toBe(0);
    expect(next.visionUntil).toBe(0);
    expect(hub.visionReady('peer',model)).toBe(false);
  } finally {mock.mockRestore();}
});

test('a real rejection already received cannot be replaced by simultaneous paid preemption',async()=>{
  const {hub,slot,frames,reply,clock}=rig(1,2);
  slot.visionUntil=clock.now+60_000;
  const pending=hub.probeVision();
  for(let i=0;i<100&&!frames.length;i++)await Bun.sleep(2);
  const error=reply({type:'error',id:frames[0].id,message:'upstream_400'});
  const paid=hub.serve('peer',{model},undefined,undefined,'paid').next();
  await reply({type:'done',id:frames.at(-1).id});
  await Promise.all([paid,pending,error]);
  expect(slot.active).toBe(1);
  expect(slot.visionUntil).toBe(0);
  expect(slot.nextVision).toBe(clock.now+15*60_000);
});
