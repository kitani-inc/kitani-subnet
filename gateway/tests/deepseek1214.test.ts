import {expect, test} from 'bun:test';
import {DS1214, validHardware, validClass} from '../src/deepseek1214';
import {minerRequest} from '../src/verify';
import {provenUnits} from '../src/load-test';
import {Hub} from '../src/hub';

test('1214 requires four or eight distinct 96GB PRO 6000 cards',()=>{
  const cards=Array.from({length:8},(_,i)=>({class:'rtxpro6000',uuid:'gpu-'+i,memory_gib:95.5}));
  expect(validHardware(cards)).toBe(true);
  expect(validHardware(cards.slice(0,4))).toBe(true);
  for (const count of [1,2,3,5,6,7]) expect(validHardware(cards.slice(0,count))).toBe(false);
  expect(validClass(cards.slice(0,4).map(c=>c.class).join(','))).toBe(true);
  expect(validClass(cards.map(c=>c.class).join(','))).toBe(true);
  expect(validClass('rtxpro6000,rtxpro6000,rtxpro6000,rtx5090')).toBe(false);
  expect(validClass(null)).toBe(false);
  expect(validHardware([...cards.slice(1),cards[1]])).toBe(false);
  expect(validHardware([...cards.slice(1),{...cards[0],memory_gib:48}])).toBe(false);
  expect(validHardware([...cards.slice(1),{...cards[0],class:'rtx5090'}])).toBe(false);
  expect(provenUnits(DS1214,8,16)).toBe(8);
});
test('pilot routing and load tests require SSH eligibility and honor effective context',()=>{
  let ready=false;
  const hub=new Hub({deepSeekReady:()=>ready} as any);
  (hub as any).byHotkey.set('pilot',{hello:{hotkey:'pilot',gpu_work_devices:8,models:[{id:DS1214,max_model_len:8192}]},
    state:'serving',tier:'open',models:new Map([[DS1214,{verified:true,max:8,active:0}]])});
  const pick=(tokens:number)=>hub.pick(DS1214,new Set(['open']),undefined,undefined,undefined,false,undefined,undefined,tokens);
  expect(pick(1)).toBeNull();
  expect(hub.loadTestView()[0]!.models[0]!.verified).toBe(false);
  ready=true;
  expect(pick(8192)).toBe('pilot');
  expect(pick(8193)).toBeNull();
  expect(hub.loadTestView()[0]!.models[0]!.verified).toBe(true);
});
test('1214 template defaults to chat for ledger probes and preserves tool definitions',()=>{
  const tools=[{type:'function',function:{name:'clock'}}];
  expect(minerRequest({model:DS1214},96)).toMatchObject({chat_template_kwargs:{thinking:false,reasoning_effort:'none'}});
  const r=minerRequest({model:DS1214,tools,reasoning_effort:'high'},512);
  expect(r).toMatchObject({tools,chat_template_kwargs:{thinking:true,reasoning_effort:'high'}});
  expect(r).not.toHaveProperty('reasoning_effort');
});

test('emergency list is optional, deny wins and lockdown explicitly requires an allow',async()=>{
  const {operatorPolicy}=await import('../src/deepseek1214');
  expect(operatorPolicy('legacy')('new')).toBe(true);
  expect(operatorPolicy('allow-only,+first,legacy')('first')).toBe(true);
  expect(operatorPolicy('allow-only,+first,legacy')('legacy')).toBe(true);
  expect(operatorPolicy('allow-only,+first')('other')).toBe(false);
  expect(operatorPolicy('+first,-first')('first')).toBe(false);
});
