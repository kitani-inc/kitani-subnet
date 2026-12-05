import {test,expect} from 'bun:test';
import {candidatePairs,PairChecks} from '../src/pair-checks';
test('pair nomination requires matching address and model without exposing the address',()=>{
 const slots=['a','b','c'].map(hotkey=>({hotkey,peer:hotkey==='c'?'other':'shared',model:'m'}));
 expect(candidatePairs([...slots,{...slots[0],model:'other'}])).toEqual([{model:'m',keys:['a','b']}]);
 expect(candidatePairs(Array.from({length:9},(_,i)=>({...slots[0],hotkey:String(i)})))).toEqual([]);
});
test('independent pairs need three completed low ratios; failures never become zero',()=>{
 let now=0;const scheduler=new PairChecks(()=>now);
 const pairs=candidatePairs(['a','b','c','d'].map((hotkey,i)=>({hotkey,model:'m',peer:i<2?'first':'second'})));
 for(let i=0;i<3;i++){
  const a=scheduler.select(pairs)!;expect(a.keys).toEqual(['a','b']);
  expect(scheduler.record(a,0.55,[0.55,0.55])).toBe(i===2?'capacity_review':'measured');
  const b=scheduler.select(pairs)!;expect(b.keys).toEqual(['c','d']);
  expect(scheduler.record(b,null,null)).toBe('inconclusive');
  expect(scheduler.select(pairs)).toBeUndefined();now+=1800_000;
 }
 now+=86400_000;expect(scheduler.record(scheduler.select(pairs)!,0.50,[0.50,0.50])).toBe('measured');
});

test('one constrained endpoint and inconclusive rounds break the review streak',()=>{
 let now=0; const scheduler=new PairChecks(()=>now);
 const pairs=candidatePairs(['a','b'].map(hotkey=>({hotkey,model:'m',peer:'shared'})));
 const record=(retained:number[]|null)=>{
   const pair=scheduler.select(pairs)!; now+=1800_000;
   return scheduler.record(pair,0.55,retained);
 };
 expect(record([0.50,0.53])).toBe('measured');
 expect(record([0.50,0.53])).toBe('measured');
 expect(record([0.46,0.99])).toBe('unconfirmed_pair_contention');
 expect(record([0.50,0.53])).toBe('measured');
 expect(record(null)).toBe('inconclusive');
 for(const expected of ['measured','measured','capacity_review'])
   expect(record([0.50,0.53])).toBe(expected);
});
