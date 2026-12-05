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
  expect(events).toEqual(['gpu_access_observed','shared_gpu_access']);
  expect(calls.length).toBe(2);expect(new Set(calls).size).toBe(2);
  now+=60_001;
  await pilot.challenge(b,'b','other',live);
  await pilot.observe(b,[{}],live);
  expect(events.at(-1)).toBe('gpu_access_observed');
  now+=60_001;
  await pilot.challenge(b,'b','model',live);
  approved.clear();
  await pilot.observe(b,[{}],live);
  expect(events.length).toBe(3);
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
