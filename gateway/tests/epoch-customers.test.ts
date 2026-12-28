import { afterAll, beforeEach, expect, test } from 'bun:test';
import { Epochs } from '../src/scoring';
import { initializeTestDatabase, testDatabase } from './db';

const sql = testDatabase(), start = Date.UTC(2026, 11, 2);
let now = start;
beforeEach(async () => { now = start; await initializeTestDatabase(sql); });
afterAll(() => sql.close());

test('the customer cap applies per billing account: one user splitting traffic over many keys is still one customer', async () => {
  const e = new Epochs(sql, '44'.repeat(32), 132, 360, 'OWNER', () => now), epoch = e.current();
  await sql`INSERT INTO api_keys(id,user_id) VALUES ('w1','whale'),('w2','whale'),('w3','whale'),('w4','whale'),('a','u1'),('b','u2'),('c','u3'),('solo',NULL)`;
  const jobs: [string, string, string, number][] = [
    ['j1', 'SELF', 'w1', 25], ['j2', 'SELF', 'w2', 25], ['j3', 'SELF', 'w3', 25], ['j4', 'SELF', 'w4', 25],
    ['j5', 'HONEST', 'a', 5], ['j6', 'HONEST', 'b', 5], ['j7', 'HONEST', 'c', 5], ['j8', 'HONEST', 'solo', 5]];
  for (const [job, hotkey, key, usd] of jobs) {
    await e.recordServed(job, hotkey, 'm');
    await sql`INSERT INTO jobs(id,status,charged_cost_usd,api_key_id) VALUES(${job},'completed',${usd},${key})`;
  }
  for (const h of ['SELF', 'HONEST']) for (let i = 0; i < 13; i++) await e.recordCheck(h, 'liveness', true);
  now += 360 * 12 * 1000;
  const { stats } = JSON.parse((await e.close(epoch)).payload);
  // Four keys of one user: 100 of 120 paid, counted as a quarter of the total, not as four uncapped customers.
  expect(stats.SELF.usd / (stats.SELF.usd + stats.HONEST.usd)).toBeCloseTo(0.25);
  expect(stats.HONEST.usd).toBeCloseTo(20);
});

test('one legacy mismatch cannot gate an epoch, confirmed pairs and unrelated integrity failures still gate', async()=>{
  const e=new Epochs(sql,'44'.repeat(32),132,360,'OWNER',()=>now), epoch=e.current();
  for(const h of ['one','two','confirmed','other']) await e.recordCheck(h,'liveness',true);
  for(const h of ['one','two','two']) await e.recordCheck(h,'verifier',false,'m','known_answer_failed');
  await e.recordCheck('confirmed','verifier',false,'m','known_answer_confirmed');
  await e.recordCheck('other','spot',false,'m','missing_logprobs');
  now+=360*12000;
  const signed=await e.close(epoch), stats=JSON.parse(signed.payload).stats;
  expect(stats.one.gated).toBe(false);
  for(const h of ['two','confirmed','other']) expect(stats[h].gated).toBe(true);
  expect((await e.close(epoch)).payload).toBe(signed.payload);
});

test('explicit vesting review covers an isolated legacy mismatch only and preserves signed data', async()=>{
  const {readVestingHistory}=await import('../src/roster-v2');
  const epoch=416047;
  const payload=JSON.stringify({stats:{miner:{uptime:1,gated:true}}});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},'x')`;
  const [row]=await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail)
    VALUES(${epoch},'miner','verifier',false,'known_answer_failed') RETURNING id`;
  const blocked=async()=> (await readVestingHistory(sql,epoch+1,1))[0]?.miner.gated;
  expect(await blocked()).toBe(true);
  await sql`INSERT INTO subnet_verifier_reviews(check_id,reason,restore_vesting) VALUES(${row.id},'reviewed isolated probe',true)`;
  expect(await blocked()).toBe(false);
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail) VALUES(${epoch},'miner','verifier',false,'known_answer_confirmed')`;
  expect(await blocked()).toBe(true);
  expect((await sql`SELECT payload FROM subnet_epochs WHERE epoch=${epoch}`)[0].payload).toBe(payload);
});

test('reviewed rental conflict restores only vesting after a same-epoch hardware pass',async()=>{
  const {readVestingHistory}=await import('../src/roster-v2');
  const epoch=420000;
  const payload=JSON.stringify({stats:{miner:{uptime:1,gated:true}}});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},'x')`;
  const [row]=await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail,created_at)
    VALUES(${epoch},'miner','hardware',false,'hardware:gpu_claimed_by_another_hotkey',now()-interval '2 minutes') RETURNING id`;
  const blocked=async()=> (await readVestingHistory(sql,epoch+1,1))[0]?.miner.gated;
  await sql`INSERT INTO subnet_verifier_reviews(check_id,reason,restore_vesting) VALUES(${row.id},'reviewed stale rental',true)`;
  expect(await blocked()).toBe(true);
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail) VALUES(${epoch},'miner','hardware',true,'hardware:pass')`;
  expect(await blocked()).toBe(false);
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail) VALUES(${epoch},'miner','verify',false,'spread_mismatch')`;
  expect(await blocked()).toBe(true);
  expect((await sql`SELECT payload FROM subnet_epochs WHERE epoch=${epoch}`)[0].payload).toBe(payload);
});

test('restart liveness gap holds an existing challenge without credit or eligibility',async()=>{
  const {restartProbePending}=await import('../src/roster-v2');
  const {advanceChallenges}=await import('../src/emissions-v2');
  const minute=60_000, boot=start+12*minute, key='model|open|miner';
  const check=(at:number,ok:boolean)=>sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,created_at)
    VALUES(1,'miner','liveness',${ok},${new Date(at)})`;
  await check(start,true);
  const gap=boot+7*minute;
  expect(await restartProbePending(sql,'miner',boot,gap)).toBe(true);
  expect(await restartProbePending(sql,'offline',boot,gap)).toBe(false);
  expect(await restartProbePending(sql,'miner',boot,boot+10*minute)).toBe(false);
  expect(await restartProbePending(sql,'miner',start+28*minute,start+31*minute)).toBe(false);
  const held=advanceChallenges(new Map([[key,start]]),new Map(),new Set(),new Set([key]),gap);
  expect(held.ready.size).toBe(0);
  expect(held.pauses.get(key)).toBe(gap);
  await check(gap+1,true);
  expect(await restartProbePending(sql,'miner',boot,gap+2)).toBe(false);
  const resumed=advanceChallenges(held.clocks,held.pauses,new Set([key]),new Set(),gap+5*minute);
  expect(resumed.clocks.get(key)).toBe(start+5*minute);
  await check(gap+3,false);
  expect(await restartProbePending(sql,'miner',boot,gap+4)).toBe(false);
});

test('restart reviews preserve only clean, reviewed streaks and leave signed uptime untouched',async()=>{
  const {readVestingHistory}=await import('../src/roster-v2');
  const {cleanStreak}=await import('../src/emissions-v2');
  const epoch=420100,keys=['clean','failed','gate','absent','unreviewed','few','single'];
  const stats=Object.fromEntries(keys.map(k=>[k,{uptime:k==='absent'?.5:.75,gated:k==='gate'}]));
  const payload=JSON.stringify({stats});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},'x')`;
  const ids:string[]=[];
  for(const key of keys){
    const rows=await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok)
      SELECT ${epoch},${key},'liveness',true FROM generate_series(1,${key==='few'?8:9}::int) RETURNING id`;
    if(key!=='unreviewed') ids.push(String(rows[0].id));
    await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail)
      SELECT ${epoch},${key},'verify',true,'admission:pass' FROM generate_series(1,${key==='single'?1:4}::int)`;
  }
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok) VALUES(${epoch},'failed','liveness',false)`;
  expect((await readVestingHistory(sql,epoch+1,1))[0]?.clean.uptime).toBe(.75);
  expect((await readVestingHistory(sql,epoch+1,1,{epoch:epoch-1,checkIds:ids}))[0]?.clean.uptime).toBe(.75);
  const [reviewed]=await readVestingHistory(sql,epoch+1,1,{epoch,checkIds:ids});
  for(const k of keys) expect(cleanStreak(k,reviewed!,[])).toBe(k==='clean'?1:0);
  expect((await sql`SELECT payload FROM subnet_epochs WHERE epoch=${epoch}`)[0].payload).toBe(payload);
});

test('isolated sampled spread restores only vesting after independent evidence and repeated recovery', async()=>{
  const {readVestingHistory}=await import('../src/roster-v2');
  const {registerSpotEvidence,isolatedSpread,driftModel}=await import('../src/spot-vesting');
  const {SpotAudit}=await import('../src/spot-audit');
  const epoch=420000, at=Date.now()-3*3600000, audit=new SpotAudit(':memory:',()=>at);
  const score={verdict:'fail' as const,compared:16,overlap:.8333,distance:.6303,outside:0,sampledTailBoundary:false};
  const trace={model:driftModel,miner:'miner',sampled:true,thresholds:{top1:.75,overlap:.82,distance:.5},
    checks:[...['x','y'].flatMap(verifier=>[{source:'peer' as const,verifier,score},{source:'retry' as const,verifier,score}]),
      {source:'reference' as const,score:null},
      {source:'mutual' as const,score:{...score,verdict:'pass' as const,overlap:1,distance:0}}]};
  audit.record(epoch,trace,'miner_caught');
  const rows=()=>audit.spreadIncidents(driftModel,epoch,epoch+1);
  const evidence=JSON.parse(rows()[0].evidence);
  expect(isolatedSpread(rows()[0].evidence,'miner')).toBe(true);
  for(const patch of [{distance:.69},{overlap:.8},{outside:1},{compared:15},{distance:null},{verdict:'short'}]){
    const copy=structuredClone(evidence);
    for(const c of copy.checks.slice(0,4))Object.assign(c.score,patch);
    expect(isolatedSpread(JSON.stringify(copy),'miner')).toBe(false);
  }
  for(const edit of [(x:any)=>x.sampled=false,(x:any)=>x.checks.push({source:'third_peer',score}),
    (x:any)=>x.checks[4].score=score,(x:any)=>x.checks[5].score.distance=.01,(x:any)=>x.checks[0].verifier='y']){
    const copy=structuredClone(evidence);edit(copy);
    expect(isolatedSpread(JSON.stringify(copy),'miner')).toBe(false);
  }
  const payload=JSON.stringify({stats:{miner:{uptime:1,gated:true}}});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},'x')`;
  const check=async(kind:string,detail:string,minutes:number,ok=true)=>sql`INSERT INTO subnet_checks
    (epoch,hotkey,kind,ok,detail,model,created_at) VALUES(${epoch},'miner',${kind},${ok},${detail},${driftModel},${new Date(at+minutes*60000)})`;
  await check('spot','pass',-30);
  await check('spot','verifiers_confirmed_mismatch',0,false);
  const gated=async()=>sql.begin(async tx=>(await readVestingHistory(tx,epoch+1,1))[0]?.miner.gated);
  registerSpotEvidence(rows);
  try{
    await check('verify','admission:pass',1);
    await check('verify','pass',5);await check('verify','pass',30);
    expect(await gated()).toBe(true);
    await check('verify','pass',70);
    expect(await gated()).toBe(true);
    await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger,checked_at)
      VALUES('miner','active',true,'[{"class":"rtx5090"}]','test',${new Date(at-60000)})`;
    expect(await gated()).toBe(false);
    await check('spot','verifiers_confirmed_mismatch',4,false);
    expect(await gated()).toBe(true);
    expect((await sql`SELECT payload FROM subnet_epochs WHERE epoch=${epoch}`)[0].payload).toBe(payload);
  }finally{registerSpotEvidence();audit.close();}
});

test('historical one-position correction requires clean follow-ups and cannot excuse a new failed wide replay',async()=>{
  const {readVestingHistory}=await import('../src/roster-v2');
  const {registerSpotEvidence}=await import('../src/spot-vesting');
  const miner='5'+'M'.repeat(47);
  const epoch=420000,at=Date.now()-3*3600000, model='glm';
  const score={verdict:'fail',compared:1,overlap:4/6,distance:.28,outside:1};
  const evidence={version:2,sampled:true,thresholds:{top1:.7,overlap:.75,distance:.5},
    checks:[...['x','y'].flatMap(verifier=>[{source:'peer',verifier,score},{source:'retry',verifier,score}]),
      {source:'reference',score:null},{source:'mutual',score:{verdict:'pass',compared:16,overlap:.81,distance:.31,outside:0}}]};
  const payload=JSON.stringify({stats:{[miner]:{uptime:1,gated:true}}});
  await sql`INSERT INTO subnet_epochs(epoch,payload,signature) VALUES(${epoch},${payload},'x')`;
  const check=async(kind:string,minutes:number,ok=true)=>sql`INSERT INTO subnet_checks
    (epoch,hotkey,kind,ok,detail,model,created_at) VALUES(${epoch},${miner},${kind},${ok},${ok?'pass':'verifiers_confirmed_mismatch'},${model},${new Date(at+minutes*60000)})`;
  const hw=async(minutes:number)=>sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger,checked_at)
      VALUES(${miner},'active',true,'[{"class":"rtxpro6000"}]','test',${new Date(at+minutes*60000)})`;
  await check('spot',-30);await check('spot',0,false);await hw(-10);
  for(const m of [5,30,70])await check('verify',m);
  const gated=async()=> (await readVestingHistory(sql,epoch+1,1))[0]?.[miner].gated;
  const {rosterCandidatesV2}=await import('../src/roster-v2');
  const {rosterCandidates}=await import('../src/paid-roster');
  await sql`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,inference_port,signed_at,signature,registered_at)
    VALUES (${miner},'test',22,'user',8000,now(),'test',${new Date(at-3600000)})`;
  await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok)
    VALUES (${epoch+1},${miner},'liveness',true)`;
  // Seed the legacy roster's identity snapshot after the insert trigger.
  await sql`UPDATE subnet_checks SET capacity_identity_eligible=true WHERE kind='liveness' AND hotkey=${miner}`;
  const blocked=async(expected:boolean)=>{
    const live=[{hotkey:miner,owner:'5'+'B'.repeat(47),models:[model]}],now=Date.now()+1000;
    const a=new Map<string,string>(),b=new Map<string,string>();
    await rosterCandidates(sql,live,now,a);
    await rosterCandidatesV2(sql,live,now,b,{livenessSeconds:900});
    for(const progress of [a,b])
      expect(progress.get(miner)?.includes('failed verification'),progress.get(miner)).toBe(expected);
  };
  await blocked(true);
  registerSpotEvidence(()=>[{epoch,miner,model,at_ms:at,evidence:JSON.stringify(evidence)}]);
  try{
    expect(await gated()).toBe(true);
    await check('spot',45);expect(await gated()).toBe(true);
    await blocked(true);
    await hw(80);expect(await gated()).toBe(false);await blocked(false);
    evidence.version=3;await blocked(true);expect(await gated()).toBe(true);
    evidence.version=2;score.overlap=3/7;expect(await gated()).toBe(true);
    score.overlap=4/6;score.distance=.4;expect(await gated()).toBe(true);
    score.distance=.28;
    await sql`INSERT INTO subnet_checks(epoch,hotkey,kind,ok,detail)
      VALUES (${epoch+1},${miner},'verify',false,'model_mismatch')`;
    expect(await gated()).toBe(false);await blocked(true);
    await check('spot',-90,false);expect(await gated()).toBe(true);
  }finally{registerSpotEvidence();}
});

test('drift review requires verified devices, routine model evidence and no recent penalty',async()=>{
  const {driftHardware}=await import('../src/qwen38-drift');
  const keys=['A','B','C'].map(x=>x.repeat(48)), h=keys[0];
  const review=()=>driftHardware(sql,'model',h,keys.slice(1));
  for(const key of keys){
    await sql`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,inference_port,signed_at,signature)
      VALUES (${key},'test',22,'user',8000,now(),'test')`;
    await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,gpus,trigger) VALUES
      (${key},'active',true,${JSON.stringify([{uuid:key,class:'rtx5090'}])}::text::jsonb,'test')`;
  }
  expect(await review()).toBeUndefined();
  await sql`INSERT INTO subnet_checks(epoch,hotkey,model,kind,ok) VALUES (1,${h},'model','verify',true)`;
  expect(await review()).toBe(h.toLowerCase());
  await sql`INSERT INTO subnet_checks(epoch,hotkey,model,kind,ok) VALUES (1,${h},'model','spot',false)`;
  expect(await review()).toBeUndefined();
  await sql`UPDATE subnet_checks SET created_at=now()-interval '25 hours' WHERE kind='spot'`;
  expect(await review()).toBe(h.toLowerCase());
  await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,trigger) VALUES (${keys[1]},'active',false,'test')`;
  expect(await review()).toBeUndefined();
});

test('operator GLM appeal binds a single prior audit, check and clean signed epoch',async()=>{
  const {registerSpotEvidence,applyVerificationReviews}=await import('../src/spot-vesting');
  const {createHash}=await import('node:crypto');
  const {GLM_FLASH:model}=await import('../src/glm-first');
  const at=Date.UTC(2026,11,26), epoch=420100, miner='test';
  const incident={epoch,miner,model,at_ms:at,evidence:JSON.stringify({version:3,sampled:true,checks:[
    ...['peer','retry','peer','retry'].map(source=>({source,score:{verdict:'fail',compared:1,outside:1}})),
    {source:'reference',score:null},{source:'mutual',score:{verdict:'pass'}}]})};
  const add=async(kind:string,minutes:number,ok=true)=>sql`INSERT INTO subnet_checks
    (epoch,hotkey,kind,ok,detail,model,created_at) VALUES(${epoch},${miner},${kind},${ok},
    ${ok?'pass':'verifiers_confirmed_mismatch'},${model},${new Date(at+minutes*60000)}) RETURNING id`;
  const [check]=await add('spot',0,false);
  const appeal={checkId:String(check.id),epoch,miner,auditMs:at,reason:'Operator decision',
    digest:createHash('sha256').update(incident.evidence).digest('hex')};
  async function review(patch:Partial<typeof appeal>={}, uptime=1) {
    const stat={uptime,gated:true};
    const ids=await applyVerificationReviews(sql,epoch,epoch+1,new Map([[epoch,{test:stat}]]),{...appeal,...patch});
    expect(stat.gated).toBe(!ids.length);
    return ids;
  }
  registerSpotEvidence(()=>[incident]);
  try {
    await add('verify',2); await add('verify',25); await add('verify',80);
    await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,trigger,checked_at)
      VALUES('test','active',true,'test',${new Date(at-60000)}),('test','active',true,'test',${new Date(at+60000)})`;
    expect(await review()).toEqual([]);
    await add('spot',5);
    expect(await review()).toEqual([appeal.checkId]);
    expect(await review({},.99)).toEqual([]);
    for (const patch of [{digest:'wrong'},{checkId:'0'},{auditMs:at+1},{miner:'other'},{epoch:epoch+1},{reason:''}])
      expect(await review(patch)).toEqual([]);
    const original=incident.evidence;
    incident.evidence=JSON.stringify({...JSON.parse(original),glmWideConfirmed:false});
    expect(await review({digest:createHash('sha256').update(incident.evidence).digest('hex')})).toEqual([]);
    incident.evidence=original;
    await add('spot',10,false);
    expect(await review()).toEqual([]);
  } finally { registerSpotEvidence(); }
});

test('known-answer appeal matches the graded verifier, leaves originals and cannot waive another failure',async()=>{
  const {SpotAudit}=await import('../src/spot-audit');
  const {registerSpotEvidence,applyVerificationReviews}=await import('../src/spot-vesting');
  const {createHash}=await import('node:crypto');
  const {GLM_FLASH:model}=await import('../src/glm-first');
  const at=Date.UTC(2026,11,26), epoch=420100, miner='5'+'G'.repeat(47);
  const audit=new SpotAudit(':memory:',()=>at);
  const add=(kind:string,minutes:number,ok=true)=>sql`INSERT INTO subnet_checks
    (epoch,hotkey,kind,ok,detail,model,created_at) VALUES(${epoch},${miner},${kind},${ok},
    ${ok?'pass':'known_answer_confirmed'},${model},${new Date(at+minutes*60000)}) RETURNING id`;
  const [check]=await add('verifier',0,false);
  const trace={model,miner:'customer-origin',sampled:false,thresholds:{top1:.7,overlap:.75,distance:.45},
    checks:[8,3].map(compared=>({source:'known' as const,verifier:miner,score:{compared,overlap:.9,distance:.2,pass:false}}))};
  audit.record(epoch,trace,'known_answer_failed');
  const read=(m:string,e:number,t:number)=>audit.knownAnswerIncident(m,e,t);
  const row=read(model,epoch,at)!;
  expect(row.miner).toBe('customer-origin');
  expect(audit.spreadIncidents(model,epoch,epoch+1)).toEqual([]);
  const appeal={checkId:String(check.id),epoch,miner,auditMs:at,reason:'reviewed',
    digest:createHash('sha256').update(row.evidence).digest('hex')};
  const review=async(patch:Partial<typeof appeal>={},uptime=1)=>{
    const stat={uptime,gated:true};
    const ids=await applyVerificationReviews(sql,epoch,epoch+1,new Map([[epoch,{[miner]:stat}]]),undefined,{...appeal,...patch});
    expect(stat.gated).toBe(!ids.length);
    return ids;
  };
  try {
    registerSpotEvidence(()=>[],read);
    await add('verify',1);await add('verify',15);await add('verify',70);
    await sql`INSERT INTO subnet_hardware_results(hotkey,mode,ok,trigger,checked_at)
      VALUES(${miner},'active',true,'test',${new Date(at-60000)}),(${miner},'active',true,'test',${new Date(at+90000)})`;
    expect(await review()).toEqual([]);
    await add('spot',450);
    expect(await review()).toEqual([appeal.checkId]);
    expect(await review({},.99)).toEqual([]);
    for(const patch of [{digest:'wrong'},{checkId:'0'},{auditMs:at+1},{miner:'customer-origin'},{epoch:epoch+1},{reason:''}])
      expect(await review(patch)).toEqual([]);
    for(const change of [{verifier:'another'},{source:'peer'},{score:{...trace.checks[0].score,pass:true}}]){
      const evidence=JSON.stringify({...JSON.parse(row.evidence),checks:[trace.checks[0],{...trace.checks[1],...change}]});
      registerSpotEvidence(()=>[],()=>({...row,evidence}));
      expect(await review({digest:createHash('sha256').update(evidence).digest('hex')})).toEqual([]);
    }
    registerSpotEvidence(()=>[],read);
    // The reviewed ID must also count as a blocking failure for a temporary
    // vacancy. Match the real prior / missed / upcoming term sequence.
    const {planRosterV2}=await import('../src/emissions-v2');
    const {lockedSeats,reviewedVacancies}=await import('../src/seat-protection');
    const ms=4_320_000, first=Math.floor(at/ms)+21, prep=at+3_600_000;
    const targets=[{model,tier:'open' as const,primary:3,reserve:3,slots:8,gpuUnits:4,p99:8,peak:16}];
    const candidate={hotkey:miner,owner:'owner',model,gpus:['g1','g2','g3','g4'],zdr:false,
      observedSlots:16,provenSlots:16,ceilingUnits:8,requests:200,success:1,p95Seconds:20,
      uptime7d:1,sshPassRate:1,gpuWorkRate:.8,ttftP95Ms:1000,ttftMedianMs:600,latencyBasis:'us' as const};
    const active=planRosterV2(first,targets,[],{now:prep});
    for(const offset of [-1,20]) {
      const plan=planRosterV2(first+offset,targets,[candidate],{now:prep+Math.sign(offset)*20*ms});
      await sql`INSERT INTO subnet_paid_rosters VALUES(${plan.epoch},${new Date(plan.preparedAt)},${JSON.stringify(plan)}::text::jsonb)`;
    }
    await sql`INSERT INTO subnet_hardware_hosts(hotkey,host,port,login,inference_port,signed_at,signature,registered_at)
      VALUES (${miner},'test',22,'test',8000,now(),'test',${new Date(at-30*ms)})`;
    for(const mode of ['live','settle'] as const) {
      const locked=await lockedSeats(sql,active,first,ms,first,()=>true,first*ms+(mode==='live'?0:ms),mode);
      expect(locked?.keys).toEqual([miner]);
      const fill=(ids:string[])=>reviewedVacancies(sql,active,locked!,new Set(ids),ms);
      expect(await fill([String(Number(check.id)+1)])).toEqual([]);
      expect(await fill(await review())).toMatchObject([{hotkey:miner,units:8,temporary:true,until_epoch:first+20}]);
    }
    // A single legacy control miss still cannot create an assignment.
    const locked=await lockedSeats(sql,active,first,ms,first,()=>true,first*ms,'live');
    await sql`UPDATE subnet_checks SET detail='known_answer_failed' WHERE id=${check.id}`;
    expect(await reviewedVacancies(sql,active,locked!,new Set([appeal.checkId]),ms)).toEqual([]);
    await sql`UPDATE subnet_checks SET detail='known_answer_confirmed' WHERE id=${check.id}`;
    await add('spot',4,false);
    expect(await review()).toEqual([]);
    expect((await sql`SELECT ok,detail FROM subnet_checks WHERE id=${check.id}`)[0])
      .toMatchObject({ok:false,detail:'known_answer_confirmed'});
    audit.record(epoch,trace,'known_answer_failed');
    expect(read(model,epoch,at)).toBeUndefined();
  } finally {registerSpotEvidence();audit.close();}
});

test('Qwen3.8 historical review requires the exact pair, same hardware and no unrelated failures',async()=>{
  const {registerSpotEvidence,applyVerificationReviews,driftModel:model}=await import('../src/spot-vesting');
  const {createHash}=await import('node:crypto');
  const miner='test-q38',epoch=411111,at=Date.UTC(2026,11,27,4);
  const add=async(kind:string,minutes:number,ok=true)=>sql`INSERT INTO subnet_checks
    (epoch,hotkey,kind,ok,detail,model,created_at) VALUES(${epoch},${miner},${kind},${ok},
    ${ok?'pass':'verifiers_confirmed_mismatch'},${model},${new Date(at+minutes*60000)}) RETURNING id`;
  const hardware=async(key:string,gpu:string,minutes:number)=>sql`INSERT INTO subnet_hardware_results
    (hotkey,mode,ok,trigger,checked_at,gpus) VALUES(${key},'active',true,'test',${new Date(at+minutes*60000)},
    ${JSON.stringify([{class:'rtx5090',uuid:gpu}])}::text::jsonb)`;
  const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
  const incidents=[11,16].map((compared,i)=>({miner,model,epoch,at_ms:at+i*300000,
    evidence:JSON.stringify({version:3,sampled:false,thresholds:{top1:.75,overlap:.82,distance:.5},
      checks:[...['peer','retry','peer','retry'].map((source,j)=>({source,verifier:j<2?'a':'b',
        score:{verdict:'fail',compared,overlap:.85,distance:.53,outside:0,sampledTailBoundary:false}})),
        {source:'reference',score:null},{source:'mutual',score:{verdict:'pass',compared,overlap:1,distance:0,outside:0}}]})}));
  const failed=[(await add('spot',0,false))[0],(await add('spot',5,false))[0]];
  const checks=incidents.map((inc,i)=>({checkId:String(failed[i].id),auditMs:inc.at_ms,digest:digest(inc.evidence)}));
  const review=async(items=checks,uptime=1)=>{
    const stat={uptime,gated:true};
    const selected=await applyVerificationReviews(sql,epoch,epoch+1,new Map([[epoch,{[miner]:stat}]]),
      undefined,undefined,[{miner,epoch,reason:'operator review',checks:items}]);
    expect(stat.gated).toBe(!selected.length);
    return selected;
  };
  registerSpotEvidence(()=>incidents);
  try {
    for(const key of [miner,'a','b'])await hardware(key,key,-30);
    for(const minutes of [10,40,75,100,140,205])await add('verify',minutes);
    await hardware(miner,'different',30);
    expect(await review()).toEqual([]);
    await hardware(miner,miner,40);
    expect(await review()).toEqual([]);
    await sql`DELETE FROM subnet_hardware_results WHERE hotkey=${miner} AND gpus->0->>'uuid'='different'`;
    expect(await review()).toEqual(checks.map(c=>c.checkId));
    expect(await review(checks,.99)).toEqual([]);
    expect(await review(checks.slice(0,1))).toEqual([]);
    for(const patch of [{auditMs:at-1},{checkId:checks[1].checkId},{digest:'bad'}])
      expect(await review([{...checks[0],...patch},checks[1]])).toEqual([]);
    const original=incidents[0].evidence;
    for(const change of [{overlap:.81},{outside:1},{distance:.56},{compared:3},{verdict:'pass'}]){
      const ev=JSON.parse(original);
      for(const item of ev.checks.slice(0,4))Object.assign(item.score,change);
      incidents[0].evidence=JSON.stringify(ev);
      expect(await review([{...checks[0],digest:digest(incidents[0].evidence)},checks[1]])).toEqual([]);
    }
    incidents[0].evidence=original;
    await add('spot',6,false);
    expect(await review()).toEqual([]);
    const [n]=await sql`SELECT count(*) n FROM subnet_checks WHERE hotkey=${miner} AND NOT ok`;
    expect(Number(n.n)).toBe(3);
  }finally{registerSpotEvidence();}
});
