import { expect, test, spyOn } from 'bun:test';
import { AdmissionComparison } from '../src/admission-comparison';
import { qwen38 } from '../src/qwen38-drift';
import type { Fingerprint, Position } from '../src/verify';

const fp:Fingerprint={model:qwen38,max_tokens:16,thresholds:{top1:.85,overlap:.85,distance:.25},
  probes:['first','second','third','fourth'].map(id=>({id,messages:[],positions:[]}))};
function run(tag='private'):Position[] {
  return Array.from({length:16},()=>({token:tag+'0',top:[0,1,2,3,4].map(i=>({token:tag+i,logprob:-1-i}))}));
}

test('synthetic comparison records aggregate drift only and forgets old sessions',()=>{
  const info=spyOn(console,'info').mockImplementation(()=>{});
  try {
    const monitor=new AdmissionComparison();
    const a=new Map(fp.probes.map(p=>[p.id,run()]));
    const b=new Map(fp.probes.map(p=>[p.id,run()]));
    b.set('first',run('different'));
    for(const p of b.get('second')!) p.top[4].token='changed';
    for(const p of b.get('third')!) for(const t of p.top) t.logprob-=.6;
    monitor.observe('a',fp,a);
    monitor.observe('b',fp,b);
    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.parse(info.mock.calls[0][0])).toEqual({event:'qwen38_admission_comparison',
      key:'b',other:'a',compared:3,identical:1,lowOverlap:1,highDistance:1,disjointFirst:1});
    monitor.forget('a');
    monitor.observe('b',fp,b);
    monitor.observe('c',{...fp,model:'other'},a);
    monitor.observe('d',fp,new Map());
    expect(info).toHaveBeenCalledTimes(1);
  } finally { info.mockRestore(); }
});
