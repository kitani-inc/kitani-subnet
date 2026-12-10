import {expect,test} from 'bun:test';
import {compareTraffic} from '../tools/audit-traffic-overlap';

const members=['a','b'].map((hotkey,uid)=>({uid,hotkey,coldkey:'owner',models:['model']}));
const job=(hotkey:string,start:number,ms:number,model='model')=>({hotkey,model,start,end:start+ms,prompt:64,output:100});

test('ordinary completed traffic produces estimates across matching time and size strata',()=>{
  const jobs=[];
  for (let period=0;period<3;period++) for (let i=0;i<8;i++) {
    const t=period*7_200_000+i*20_000;
    jobs.push(job('a',t,1000),job('b',t+5000,3000),job('a',t+5200,2000));
  }
  const [result]=compareTraffic(members,jobs,0);
  expect(result).toMatchObject({status:'estimated',matched_per_condition:24,time_blocks:3,idle_elapsed_tps:100,busy_elapsed_tps:50,change_percent:-50});
});

test('tied timestamps, same-hotkey queueing and a different peer model cannot establish exposure',()=>{
  const jobs=[job('a',1000,1000),job('b',1000,1000),job('a',1100,1000),job('b',5000,4000,'other'),job('a',5500,1000)];
  const [result]=compareTraffic(members,jobs,0);
  expect(result).toMatchObject({status:'insufficient_data',idle_count:0,busy_count:0,change_percent:null});
});

test('peer starting later leaves target in the idle-at-start condition; sparse history stays inconclusive',()=>{
  const [result]=compareTraffic(members,[job('a',2000,2000),job('b',2100,1000)],0);
  expect(result).toMatchObject({idle_count:1,busy_count:0,status:'insufficient_data',change_percent:null});
});

test('historically shared routes remain identifiable after a model rotation',()=>{
  const history=[job('a',1000,1000,'old'),job('b',1100,1000,'old')];
  const archived=compareTraffic(members,history,0).filter(x=>x.model==='old');
  expect(archived).toHaveLength(2);
  expect(archived.every(x=>!x.currently_shared && x.status==='insufficient_data')).toBe(true);
});
