import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { GLM_FLASH } from './glm-first';
import { narrowGreedy, qwen38 } from './qwen38-drift';
import { borderlineFirst } from './sampled-first';
import type { SQL } from 'bun';
import type { SpotTrace } from './spot-audit';

export const driftModel = qwen38;
type Incident = {model:string; epoch:number; miner:string; at_ms:number; evidence:string};
type Source = (start:number,end:number)=>Incident[];
// Settlement uses a transaction client distinct from the roster reader. Both use the same gateway audit.
let source:Source|undefined;
type KnownSource = (model:string,epoch:number,at:number)=>Pick<Incident,'miner'|'evidence'>|undefined;
let knownSource:KnownSource|undefined;
export function registerSpotEvidence(read?:Source,known?:KnownSource) { source=read; knownSource=known; }

// Two calibrated RTX 5090 profiles failed with 16 identical tokens and mean
// distance 0.684498. This is a limit for reviewing vesting, never a pass bar.
// A 16-position comparison establishes a common prefix through position 15.
export function isolatedSpread(evidence:string, miner:string) {
  try {
    const trace:SpotTrace & {version:number}=JSON.parse(evidence);
    if ((trace.version!==2 && trace.version!==3) || trace.sampled!==true || trace.thresholds.overlap!==0.82 ||
        trace.thresholds.distance!==0.5 || trace.thresholds.top1!==0.75) return false;
    const c=trace.checks;
    if (c.map(x=>x.source).join(',')!=='peer,retry,peer,retry,reference,mutual' || c[4].score!==null) return false;
    if (!c[0].verifier || !c[2].verifier || new Set([miner,c[0].verifier,c[2].verifier]).size!==3 ||
        c[0].verifier!==c[1].verifier || c[2].verifier!==c[3].verifier) return false;
    const mutual=c[5].score;
    return mutual?.verdict==='pass' && mutual.compared===16 && mutual.distance===0 &&
      mutual.overlap===1 && mutual.outside===0 && c.slice(0,4).every(({score:s})=>
        s?.verdict==='fail' && s.compared===16 && s.outside===0 && s.sampledTailBoundary===false &&
        typeof s.distance==='number' && s.distance>0.5 && s.distance<=0.6845 &&
        typeof s.overlap==='number' && s.overlap>=0.82 && s.overlap<=1 &&
        s.distance===c[0].score?.distance && s.overlap===c[0].score?.overlap);
  } catch { return false; }
}

// Read-only join of private gateway audit and signed history. Never edit a
// check or award credits for the failed epoch. Missing evidence keeps the gate.
async function reviewSpreadHistory(sql:SQL,start:number,end:number,
  signed:Map<number,Record<string,{uptime:number;gated:boolean}>>, ids:string[]) {
  const read=source;
  if (!read) return;
  // V2 did not record the expanded check. Require later real spot and
  // hardware passes as well as the normal clean history and model rechecks.
  // Never apply this historical rule to a failed live expanded check.
  const incidents=read(start,end).flatMap(r=>{
    const stat=signed.get(r.epoch)?.[r.miner];
    if (!stat?.gated || stat.uptime!==1) return [];
    const {model,epoch,miner,at_ms}=r;
    try {
      const trace=JSON.parse(r.evidence);
      const legacy=trace.version===2 && borderlineFirst(trace,miner);
      if (legacy || (model===driftModel && isolatedSpread(r.evidence,miner)))
        return [{model,epoch,miner,at_ms,legacy}];
    } catch { /* ignore incomplete evidence */ }
    return [];
  });
  if (!incidents.length) return;
  const results=await sql`
    SELECT c.id,c.hotkey,c.epoch FROM jsonb_to_recordset(${JSON.stringify(incidents)}::text::jsonb)
      AS a(epoch bigint,miner text,at_ms bigint,model text,legacy boolean)
    JOIN subnet_checks c ON c.epoch=a.epoch AND c.hotkey=a.miner
    WHERE c.kind='spot' AND NOT c.ok AND c.model=a.model
      AND c.detail='verifiers_confirmed_mismatch'
      AND abs(extract(epoch FROM c.created_at)*1000-a.at_ms)<=2000
      AND NOT EXISTS (SELECT 1 FROM subnet_checks bad WHERE bad.hotkey=c.hotkey AND NOT bad.ok
        AND bad.id<>c.id AND (bad.epoch=c.epoch OR
        bad.created_at BETWEEN c.created_at-interval '7 days' AND c.created_at+interval '1 hour'))
      AND EXISTS (SELECT 1 FROM subnet_hardware_results h WHERE h.hotkey=c.hotkey AND h.ok
        AND h.mode='active' AND h.checked_at BETWEEN c.created_at-interval '6 hours' AND c.created_at
        AND ((NOT a.legacy AND jsonb_array_length(h.gpus)=1 AND h.gpus->0->>'class'='rtx5090')
          OR (a.legacy AND jsonb_array_length(h.gpus)>0)))
      AND (NOT a.legacy OR (
        EXISTS (SELECT 1 FROM subnet_checks follow WHERE follow.hotkey=c.hotkey AND follow.ok
          AND follow.kind='spot' AND follow.model=c.model AND follow.created_at>c.created_at
          AND follow.created_at<=c.created_at+interval '6 hours')
        AND EXISTS (SELECT 1 FROM subnet_hardware_results hw WHERE hw.hotkey=c.hotkey AND hw.ok
          AND hw.mode='active' AND hw.checked_at>c.created_at AND hw.checked_at<=c.created_at+interval '6 hours')
      ))
      AND EXISTS (SELECT 1 FROM subnet_checks prev WHERE prev.hotkey=c.hotkey AND prev.ok
        AND prev.kind='spot' AND prev.model=c.model
        AND prev.created_at BETWEEN c.created_at-interval '7 days' AND c.created_at)
      AND EXISTS (SELECT 1 FROM subnet_checks good WHERE good.hotkey=c.hotkey AND good.ok
        AND good.kind='verify' AND good.model=c.model AND coalesce(good.detail,'') NOT LIKE 'admission:%'
        AND good.created_at>c.created_at AND good.created_at<=c.created_at+interval '6 hours'
        GROUP BY good.hotkey HAVING count(*)>=3 AND max(good.created_at)-min(good.created_at)>=interval '1 hour')`;
  for(const row of results) {
    const stat=signed.get(Number(row.epoch))?.[row.hotkey];
    if (stat) { stat.gated=false; ids.push(String(row.id)); }
  }
}

// Operator adjudication is distinct from automatic drift detection. This
// directory is mounted read-only, separately from the gateway's audit DB.
type GlmAppeal = {checkId:string; epoch:number; miner:string; auditMs:number; digest:string; reason:string};
function readGlmAppeal(verifier:boolean):GlmAppeal|undefined {
  const file=verifier?'glm-verifier-appeal.json':'glm-appeal.json';
  try { return JSON.parse(readFileSync('/run/kitani-capacity/'+file,'utf8')); }
  catch (err:any) { if(err?.code!=='ENOENT') console.warn('invalid_glm_appeal'); }
}

function matchesKnownAppeal(a:GlmAppeal) {
  // Historical operator decision only. A later pair or a failed customer
  // replay must never inherit it, even on the same miner or same epoch.
  if (a.auditMs>=Date.parse('2026-12-27T20:21:03Z')) return false;
  const row=knownSource?.(GLM_FLASH,a.epoch,a.auditMs);
  if (!row || row.miner===a.miner || createHash('sha256').update(row.evidence).digest('hex')!==a.digest) return false;
  const t:SpotTrace & {version:number}=JSON.parse(row.evidence);
  return t.version===3 && t.checks.length===2 && t.checks.every(({source,verifier,score:s})=>
    source==='known' && verifier===a.miner && s?.pass===false && s.compared>0 && s.compared<=16 &&
    s.overlap>=.75 && s.overlap<=1 && s.distance!==null && s.distance>=0 && s.distance<=.51);
}

function matchesCustomerAppeal(a:GlmAppeal) {
  if (!source) return false;
  const row=source(a.epoch,a.epoch+1).find(r=>r.epoch===a.epoch && r.miner===a.miner &&
    r.model===GLM_FLASH && r.at_ms===a.auditMs && createHash('sha256').update(r.evidence).digest('hex')===a.digest);
  if (!row) return false;
  const t:SpotTrace & {version:number}=JSON.parse(row.evidence);
  return row.at_ms<Date.parse('2026-12-27T07:08:27Z') && t.version===3 && t.sampled===true &&
    t.tailConfirmed===undefined && t.glmWideConfirmed===undefined &&
    t.checks.map(c=>c.source).join(',')==='peer,retry,peer,retry,reference,mutual' &&
    t.checks[4].score===null && t.checks[5].score?.verdict==='pass' &&
    t.checks.slice(0,4).every(({score:s})=>s?.verdict==='fail' && s.compared===1 && s.outside===1);
}

async function reviewedGlmCheck(sql:SQL, a:GlmAppeal, verifier:boolean) {
  if (!Number.isSafeInteger(a.epoch) || !Number.isSafeInteger(a.auditMs) ||
      typeof a.checkId!=='string' || !/^[1-9][0-9]{0,17}$/.test(a.checkId) ||
      typeof a.reason!=='string' || !a.reason.trim() || a.reason.length>500 ||
      typeof a.miner!=='string' || typeof a.digest!=='string') return;
  if (!(verifier ? matchesKnownAppeal(a) : matchesCustomerAppeal(a))) return;
  const [check]=await sql`SELECT c.id FROM subnet_checks c
    WHERE c.id=${a.checkId}::bigint AND c.epoch=${a.epoch} AND c.hotkey=${a.miner}
      AND c.model=${GLM_FLASH} AND NOT c.ok AND c.kind=${verifier?'verifier':'spot'}
      AND c.detail=${verifier?'known_answer_confirmed':'verifiers_confirmed_mismatch'}
      AND abs(extract(epoch FROM c.created_at)*1000-${a.auditMs}::bigint)<=2000
      AND NOT EXISTS (SELECT FROM subnet_checks b WHERE b.hotkey=c.hotkey AND b.epoch=c.epoch
        AND NOT b.ok AND b.id<>c.id)
      AND EXISTS (SELECT FROM subnet_hardware_results h WHERE h.hotkey=c.hotkey AND h.mode='active'
        AND h.ok AND h.checked_at BETWEEN c.created_at-interval '24 hours' AND c.created_at)
      AND EXISTS (SELECT FROM subnet_hardware_results h WHERE h.hotkey=c.hotkey AND h.mode='active'
        AND h.ok AND h.checked_at>c.created_at AND h.checked_at<=c.created_at+interval '6 hours')
      AND EXISTS (SELECT FROM subnet_checks s WHERE s.hotkey=c.hotkey AND s.ok AND s.model=c.model
        AND s.kind='spot' AND coalesce(s.detail,'') NOT LIKE 'admission:%'
        AND s.created_at>c.created_at AND s.created_at<=c.created_at+
          CASE WHEN ${verifier}::boolean THEN interval '12 hours' ELSE interval '6 hours' END)
      AND EXISTS (SELECT FROM subnet_checks x WHERE x.hotkey=c.hotkey AND x.ok AND x.model=c.model
        AND x.kind='verify' AND coalesce(x.detail,'') NOT LIKE 'admission:%'
        AND x.created_at>c.created_at AND x.created_at<=c.created_at+interval '6 hours'
        GROUP BY x.hotkey HAVING count(*)>=3 AND max(x.created_at)-min(x.created_at)>=interval '1 hour')`;
  return check && String(check.id);
}

// A bounded, operator-reviewed historical pair. There are no stored customer
// tokens from which to reconstruct the new live proof. Never infer a waiver by
// searching for nearby scores alone, and never remove just one half of a pair.
type QwenReview={miner:string;epoch:number;reason:string;checks:{checkId:string;auditMs:number;digest:string}[]};
function readQwenReviews():QwenReview[] {
  try {
    const reviews=JSON.parse(readFileSync('/run/kitani-capacity/qwen38-reviews.json','utf8'));
    if (Array.isArray(reviews)) return reviews;
    throw Error('invalid_qwen_reviews');
  } catch(e:any) {
    if(e?.code!=='ENOENT') console.warn('invalid_qwen_reviews');
    return [];
  }
}

async function reviewedQwenPair(sql:SQL,r:QwenReview) {
  if (!source || !Number.isSafeInteger(r.epoch) || !r.miner || typeof r.reason!=='string' ||
      !r.reason.trim() || r.reason.length>500 || !Array.isArray(r.checks) || r.checks.length!==2) return;
  const [one,two]=r.checks;
  if (two.auditMs>=Date.parse('2026-12-27T21:45:00Z') || one.auditMs>=two.auditMs ||
      two.auditMs-one.auditMs>600000 || one.checkId===two.checkId) return;
  const rows=source(r.epoch,r.epoch+1).filter(x=>x.epoch===r.epoch && x.model===qwen38 && x.miner===r.miner);
  if(rows.length!==2) return;
  let voters:string[]|undefined;
  for (const a of r.checks) {
    if (!Number.isSafeInteger(a.auditMs) || typeof a.checkId!=='string' || !/^[1-9][0-9]{0,17}$/.test(a.checkId)) return;
    const row=rows.find(x=>x.at_ms===a.auditMs);
    if (!row || createHash('sha256').update(row.evidence).digest('hex')!==a.digest) return;
    const trace=JSON.parse(row.evidence);
    if (trace.version!==3 || trace.greedyControls!==undefined || trace.driftDeferred!==undefined || !narrowGreedy({...trace,model:qwen38,miner:r.miner})) return;
    const keys=[trace.checks[0].verifier,trace.checks[2].verifier].sort();
    if (voters && (voters[0]!==keys[0] || voters[1]!==keys[1])) return;
    voters=keys;
  }
  if (!voters) return;
  const [ok]=await sql`
    WITH incident AS (
      SELECT a.hotkey,a.created_at AS first_at,b.created_at AS last_at
      FROM subnet_checks a JOIN subnet_checks b ON b.hotkey=a.hotkey AND b.epoch=a.epoch
      WHERE a.id=${one.checkId}::bigint AND b.id=${two.checkId}::bigint AND a.epoch=${r.epoch} AND a.hotkey=${r.miner}
        AND NOT a.ok AND NOT b.ok AND a.model=${qwen38} AND b.model=a.model AND a.kind='spot' AND b.kind=a.kind
        AND a.detail='verifiers_confirmed_mismatch' AND b.detail=a.detail AND b.created_at>a.created_at
        AND abs(extract(epoch FROM a.created_at)*1000-${one.auditMs}::bigint)<=2000
        AND abs(extract(epoch FROM b.created_at)*1000-${two.auditMs}::bigint)<=2000
    ), hardware AS (
      SELECT k.key,lower(h.gpus->0->>'uuid') gpu
      FROM incident i CROSS JOIN jsonb_array_elements_text(${JSON.stringify([r.miner,...voters])}::text::jsonb) k(key)
      CROSS JOIN LATERAL (SELECT ok,gpus FROM subnet_hardware_results
        WHERE hotkey=k.key AND mode='active' AND checked_at BETWEEN i.first_at-interval '6 hours' AND i.first_at
        ORDER BY checked_at DESC,id DESC LIMIT 1) h
      WHERE h.ok AND jsonb_array_length(h.gpus)=1 AND h.gpus->0->>'class'='rtx5090'
    )
    SELECT 1 FROM incident i WHERE (SELECT count(DISTINCT nullif(gpu,'')) FROM hardware)=3
      AND NOT EXISTS (SELECT FROM subnet_checks c WHERE c.hotkey=i.hotkey AND NOT c.ok
        AND c.id NOT IN (${one.checkId}::bigint,${two.checkId}::bigint)
        AND (c.epoch=${r.epoch} OR c.created_at BETWEEN i.first_at-interval '72 hours' AND i.last_at+interval '6 hours'))
      AND NOT EXISTS (SELECT FROM subnet_hardware_results h WHERE h.hotkey=i.hotkey AND mode='active'
        AND h.checked_at BETWEEN i.first_at AND i.last_at+interval '6 hours'
        AND (NOT h.ok OR jsonb_array_length(h.gpus)<>1 OR h.gpus->0->>'class' IS DISTINCT FROM 'rtx5090'
          OR lower(h.gpus->0->>'uuid') IS DISTINCT FROM (SELECT gpu FROM hardware WHERE key=i.hotkey)))
      AND EXISTS (SELECT FROM subnet_hardware_results h WHERE h.hotkey=i.hotkey AND mode='active' AND h.ok
        AND h.checked_at BETWEEN i.last_at AND i.last_at+interval '6 hours'
        AND jsonb_array_length(h.gpus)=1 AND h.gpus->0->>'class'='rtx5090'
        AND lower(h.gpus->0->>'uuid')=(SELECT gpu FROM hardware WHERE key=i.hotkey))
      AND EXISTS (SELECT FROM subnet_checks c WHERE c.hotkey=i.hotkey AND c.model=${qwen38} AND c.ok
        AND c.kind='verify' AND coalesce(c.detail,'') NOT LIKE 'admission:%'
        AND c.created_at BETWEEN i.last_at AND i.last_at+interval '6 hours'
        GROUP BY c.hotkey HAVING count(*)>=6 AND max(c.created_at)-min(c.created_at)>=interval '3 hours')`;
  return ok && [one.checkId,two.checkId];
}

// The same review decides vesting continuity and the exact failed rows
// excluded from roster selection. Never infer clearance from a streak alone.
export async function applyVerificationReviews(sql:SQL,start:number,epoch:number,
  signed:Map<number,Record<string,{uptime:number;gated:boolean}>>, customerAppeal=readGlmAppeal(false),
  verifierAppeal=readGlmAppeal(true), qwenReviews=readQwenReviews()) {
  const ids:string[]=[];
  const manual = await sql`SELECT c.id,c.epoch,c.hotkey FROM subnet_verifier_reviews r JOIN subnet_checks c ON c.id=r.check_id
    WHERE r.restore_vesting AND NOT c.ok AND (
      (c.kind='verifier' AND c.detail IN ('disagreed_with_majority','known_answer_failed'))
      OR (c.kind='hardware' AND c.detail='hardware:gpu_claimed_by_another_hotkey'
        AND EXISTS (SELECT FROM subnet_checks pass WHERE pass.hotkey=c.hotkey AND pass.epoch=c.epoch
          AND pass.kind='hardware' AND pass.ok AND pass.detail='hardware:pass' AND pass.created_at>c.created_at)))
      AND c.epoch>=${start} AND c.epoch<${epoch}
      AND NOT EXISTS (
        SELECT 1 FROM subnet_checks bad WHERE bad.epoch=c.epoch AND bad.hotkey=c.hotkey AND bad.id<>c.id AND NOT bad.ok
          AND bad.kind NOT IN ('liveness','admission') AND coalesce(bad.detail,'') NOT LIKE 'admission:%'
          AND NOT EXISTS (SELECT 1 FROM subnet_verifier_reviews other WHERE other.check_id=bad.id AND other.restore_vesting
            AND bad.kind='verifier' AND bad.detail IN ('disagreed_with_majority','known_answer_failed'))
      )`;
  for (const r of manual) {
    const stat=signed.get(Number(r.epoch))?.[r.hotkey];
    if(stat?.gated) ids.push(String(r.id));
  }
  for(const r of manual) {
    const stat=signed.get(Number(r.epoch))?.[r.hotkey];
    if(stat?.gated) stat.gated=false;
  }
  try { await reviewSpreadHistory(sql,start,epoch,signed,ids); }
  catch { console.warn('spot_vesting_review_unavailable'); }
  for (const [appeal,verifier] of [[customerAppeal,false],[verifierAppeal,true]] as const) {
    if (!appeal || appeal.epoch<start || appeal.epoch>=epoch) continue;
    const stat=signed.get(appeal.epoch)?.[appeal.miner];
    if (stat?.gated && stat.uptime===1) {
      try {
        const id=await reviewedGlmCheck(sql,appeal,verifier);
        if (id) { stat.gated=false; ids.push(id); }
      } catch { console.warn('glm_appeal_unavailable'); }
    }
  }
  for (const r of qwenReviews) {
    if (!r || r.epoch<start || r.epoch>=epoch) continue;
    const stat=signed.get(r.epoch)?.[r.miner];
    if (!stat?.gated || stat.uptime!==1) continue;
    try {
      const pair=await reviewedQwenPair(sql,r);
      if (pair) { stat.gated=false; ids.push(...pair); }
    } catch { console.warn('qwen_review_unavailable'); }
  }
  return ids;
}

// One batch per refresh. Limit the indexed scan to recent signed epochs.
// A late publication may include older checks, which are already outside
// the roster window. A missing epoch or audit cannot create an exemption.
export async function rosterReviewIds(sql:SQL,now:number) {
  const signed=new Map<number,Record<string,{uptime:number;gated:boolean}>>();
  const rows=await sql`SELECT epoch,payload FROM (
    SELECT epoch,payload,created_at FROM subnet_epochs ORDER BY epoch DESC LIMIT 96
  ) recent WHERE created_at>=${new Date(now-86_400_000)} AND created_at<=${new Date(now)}`;
  for(const row of rows) signed.set(Number(row.epoch),JSON.parse(row.payload).stats??{});
  if(!signed.size) return '[]';
  const ids=await applyVerificationReviews(sql,Math.min(...signed.keys()),Math.max(...signed.keys())+1,signed);
  return JSON.stringify(ids);
}
