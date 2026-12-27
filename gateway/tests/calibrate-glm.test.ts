import { expect, test } from 'bun:test';
import { captureGlm, repo, revision, validateGlm, validateInventory } from '../src/calibrate-glm';
import { GLM_FLASH } from '../src/glm-first';
import { scoreAny } from '../src/verify';
import { toyGenerate } from './fake-miner';

const make=(seed='trusted')=>({
  model:GLM_FLASH,max_tokens:16,thresholds:{top1:.7,overlap:.75,distance:.45},source:{repo,revision},
  probes:Array.from({length:16},(_,i)=>({id:'p'+i,messages:[{role:'user',content:'task'+i}],
    positions:toyGenerate(seed,'task'+i,16)})),
});
const host=(machine:string,port:number)=>({machine,endpoint:'http://127.0.0.1:'+port,repo,revision,image:'sha256:'+'a'.repeat(64)});
const inventory=(ports=[8001,8002,8003])=>({
  primary:host('a',ports[0]),independent:host('b',ports[1]),
  control:{...host('c',ports[2]),repo:'control/wrong',revision:'b'.repeat(40)},
});

test('GLM enforces distinct trusted targets, matching images, pinned weights and a wrong checkpoint',()=>{
  validateInventory(inventory());
  for(const patch of [{machine:'A'},{machine:''},{endpoint:'http://127.0.0.1:8001'},
    {endpoint:'https://example.com:8080'},{revision:'d'.repeat(40)},{image:'sha256:'+'0'.repeat(64)}]) {
    const inv=inventory();
    Object.assign(inv.independent,patch);
    expect(()=>validateInventory(inv)).toThrow();
  }
  expect(()=>validateInventory({...inventory(),control:host('c',8003)})).toThrow();
});

test('GLM rejects even one unstable probe or one accepted wrong-model probe',()=>{
  const baseline=make(), bad=make('other'), repeat=make(), one=make('other');
  repeat.probes[0]=bad.probes[0];
  expect(scoreAny(baseline,new Map(repeat.probes.map(p=>[p.id,p.positions]))).pass).toBe(true);
  expect(()=>validateGlm(baseline,make(),repeat,make(),bad)).toThrow('Unstable probe');
  one.probes[2]=baseline.probes[2];
  expect(()=>validateGlm(baseline,make(),make(),make(),one)).toThrow('Wrong-model');
  expect(validateGlm(baseline,make(),make(),make(),bad).thresholds).toEqual(baseline.thresholds);
});

test('GLM never carries legacy non-greedy choices, bad data, changed prompts or weaker limits into a candidate',()=>{
  const baseline=make(), other=make('wrong');
  const p=baseline.probes[0].positions[0];
  p.token=p.top[1].token;
  expect(validateGlm(baseline,make(),make(),make(),other).probes[0].positions[0].token).toBe(p.top[0].token);
  for (const mutate of [
    (f:ReturnType<typeof make>)=>f.probes.reverse(),
    (f:ReturnType<typeof make>)=>f.probes[0].positions.pop(),
    (f:ReturnType<typeof make>)=>f.probes[1].positions[1].top[1].logprob=NaN,
    (f:ReturnType<typeof make>)=>f.probes[0].positions[0]=p,
    (f:ReturnType<typeof make>)=>f.probes[0].positions[0].top.pop(),
  ]) {
    const f=make();mutate(f);
    expect(()=>validateGlm(baseline,make(),make(),f,other)).toThrow('Incomplete');
  }
  baseline.thresholds.top1=.1;
  expect(()=>validateGlm(baseline,make(),make(),make(),other)).toThrow('baseline');
});

test('GLM runs all private preflights before any traffic, captures 4 streams per probe, and pins source',async()=>{
  const count=[0,0,0];
  let version='0.27.1', truncated=false;
  const servers=count.map((_,i)=>Bun.serve({
    hostname:'127.0.0.1',port:0,
    async fetch(req) {
      const path=new URL(req.url).pathname;
      if(path==='/version')return Response.json({version:i===2?version:'0.35.0'});
      if(path==='/v1/models')return Response.json({data:[{id:GLM_FLASH,root:i===2?'control/wrong':repo}]});
      if(path!=='/v1/chat/completions')return new Response('',{status:404});
      const b=await req.json() as any;
      if(b.temperature!==0 || !b.stream_options?.include_usage || !b.logprobs || b.top_logprobs!==5 ||
         b.model!==GLM_FLASH || b.max_tokens<1024) return new Response('',{status:400});
      count[i]++;
      const content=toyGenerate(i===2?'other':'trusted',b.messages[0].content,truncated?15:16)
        .map(p=>({token:p.token,top_logprobs:p.top}));
      return new Response('data: '+JSON.stringify({choices:[{logprobs:{content}}]})+'\n\ndata: [DONE]\n\n');
    },
  }));
  try {
    const inv=inventory(servers.map(s=>s.port!));
    await expect(captureGlm(make(),inv,[])).rejects.toThrow('0.35.0');
    version='0.35.0';
    const fake=make();fake.source.revision='bad';
    await expect(captureGlm(fake,inv,[])).rejects.toThrow('baseline');
    expect(count).toEqual([0,0,0]);
    const result=await captureGlm(make(),inv,[]);
    expect(count).toEqual([32,16,16]);
    expect(result.source.captured_with).toBe('vLLM 0.35.0');
    expect(result.probes).toEqual(make().probes);
    truncated=true;
    await expect(captureGlm(make(),inv,[])).rejects.toThrow('Truncated');
  } finally { for (const server of servers) server.stop(true); }
});
