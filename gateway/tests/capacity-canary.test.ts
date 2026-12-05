import { expect, test } from 'bun:test';
import { compareCapacity } from '../src/capacity-canary';
import { computeWeights } from '../src/scoring';

test('five full-uptime keys split fixed customer and verifier work', () => {
  const run = (count:number, fair:boolean) => {
    const keys = Array.from({length:count}, (_,i) => 'key'+i);
    const all = [...keys,'peer'];
    const checks = all.map(hotkey=>({hotkey,kind:'liveness',ok:true}));
    const served = all.map(hotkey=>({hotkey, customer:'payer', usd:hotkey==='peer'?100:100/count}));
    const work = all.map(hotkey=>({hotkey,n:hotkey==='peer'?10:10/count}));
    return computeWeights(checks, served, '', work, fair).weights.filter(w=>keys.includes(w.hotkey)).reduce((n,w)=>n+w.weight,0);
  };
  expect(run(5,false)).toBeGreaterThan(run(1,false));
  expect(run(5,true)).toBeCloseTo(run(1,true),12);
});

test('overlap ratio measures successful useful tokens per wall second across all streams', async()=>{
  const keys=['a','b','c','d','e'];
  let clock=0;
  const r=await compareCapacity(keys,2,()=>true,async()=>({completed:true,tokens:10,first_content_ms:2,elapsed_ms:10}),true,()=>++clock);
  expect(r.runs.map(x=>x.samples.length)).toEqual([10,2,2,2,2,2]);
  expect(r.ratio).toBe(1);
});
test('busy slots and unsuccessful probes leave capacity unknown',async()=>{
  let calls=0;
  const probe=async()=>({completed:false,tokens:null,first_content_ms:null,elapsed_ms:12});
  const keys=['a','b'];
  expect((await compareCapacity(keys,1,()=>++calls<2,probe,false)).status).toBe('interrupted');
  expect((await compareCapacity(keys,1,()=>true,probe,false)).ratio).toBeNull();
});

test('within-target throughput excludes late responses and leaves unmeasured timing unknown', async()=>{
  let clock=0;
  const measure=(decode:number|null)=>compareCapacity(['a','b'],1,()=>true,
    async key=>({completed:true,tokens:20,first_content_ms:key==='a'?10:300,elapsed_ms:100,decode_ms_per_token:decode}),
    true,()=>clock+=100,{firstMs:100,perTokenMs:5});
  expect((await measure(2)).runs[0].within_target_tokens_per_wall_second).toBe(200);
  expect((await measure(8)).runs[0].within_target_tokens_per_wall_second).toBe(0);
  expect((await measure(null)).runs[0].within_target_tokens_per_wall_second).toBeNull();
});

test('a fast endpoint keeps its own throughput when its peer slows down',async()=>{
 let calls=0;
 const result=await compareCapacity(['a','b'],2,()=>true,async key=>{
   const overlapping=++calls>4;
   return {completed:true,tokens:10,first_content_ms:1,elapsed_ms:overlapping && key==='a'?200:100};
 },false);
 expect(result.retained_rates).toEqual([0.5,1]);
});
