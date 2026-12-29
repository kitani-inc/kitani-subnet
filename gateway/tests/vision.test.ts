import {test,expect} from 'bun:test';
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
 const slot={verified:true,active:0,visionUntil:Date.now()+60000};
 (hub as any).byHotkey.set('test',{state:'serving',models:new Map([[glm,slot]])});
 let request:any;
 (hub as any).collectFrom=async(_:unknown,body:any)=>{request=body;throw Error('miner_error:upstream_400');};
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
