import {test, expect} from 'bun:test';
import {createApp, type Deps} from '../src/app';

function fetchRoster(gateway: Deps['gateway']) {
  const app = createApp({gateway,baseUrl:'https://provider.test'} as Deps);
  return app.fetch(new Request('https://provider.test/api/roster'));
}

test('returns provisional unfilled counts without sharing qualification records',async()=>{
  const response = await fetchRoster(async path => {
    expect(path).toBe('/v1/subnet/leaderboard?view=capacity');
    return {active:null, preview_frozen:false, preview:{members:[{hotkey:'example'}],
      models:[{model:'glm',primary:4,reserve:1,filledPrimary:2,filledReserve:1}]}};
  });
  expect(await response.json()).toEqual({active:false,label:'Provisional preview',models:[{model:'glm',primary:2,reserve:0}]});
});

test('reports unavailable when the gateway has no preview or assignment',async()=>{
  expect((await fetchRoster(async()=>({}))).status).toBe(503);
  expect((await fetchRoster(async()=>{throw Error('offline')})).status).toBe(503);
});
