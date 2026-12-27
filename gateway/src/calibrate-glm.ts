// Operator-only, run offline from the deployed gateway. The inventory comes
// from trusted hosts; the vLLM API cannot attest weights or GPU ownership.
import { readFileSync, writeFileSync } from 'node:fs';
import { GLM_FLASH } from './glm-first';
import { sseEvents } from './lib/sse';
import { probeBody, chunkPositions, type Position } from './verify';
import { sameProbes, scoreAny, seededThresholds, SEED_BOUNDS, type Fingerprint } from './verify';

export const repo='dealignai/GLM-5.3-Flash-UNCENSORED-NVFP4';
export const revision='745aac2ff0f10acf961f396df3f9418598aa7327';
const version='0.35.0';
const required={top1:.70,overlap:.75,distance:.45};
type Host={endpoint:string; machine:string; repo:string; revision:string; image:string};
type Inventory={primary:Host; independent:Host; control:Host};

function requireCheck(ok:unknown, message:string):asserts ok {
  if (!ok) throw Error(message);
}

export function validateInventory({primary,independent,control}:Inventory) {
  const all=[primary,independent,control];
  for (const h of all) {
    const u=new URL(h.endpoint);
    requireCheck(u.origin===h.endpoint && u.protocol==='http:' && u.hostname==='127.0.0.1' &&
      u.port && typeof h.machine==='string' && /^[a-z0-9_-]{1,80}$/i.test(h.machine) && /^[a-f0-9]{40}$/.test(h.revision) &&
      /^sha256:[a-f0-9]{64}$/.test(h.image),'Invalid trusted host inventory');
  }
  requireCheck(new Set(all.map(x=>x.endpoint)).size===3 && new Set(all.map(x=>x.machine.toLowerCase())).size===3,
    'Use distinct private endpoints and machines');
  requireCheck([primary,independent].every(h=>h.repo===repo && h.revision===revision) &&
    primary.image===independent.image,'Reference checkpoint or runtime image mismatch');
  requireCheck(!!control.repo && control.repo!==repo && control.revision!==revision,'Wrong-weight control required');
}

async function preflight(host:Host, key:string) {
  const get=async(path:string)=>{
    const r=await fetch(host.endpoint+path,{redirect:'error',signal:AbortSignal.timeout(10000),
      headers:key?{authorization:'Bearer '+key}:{}});
    requireCheck(r.ok,'Private reference unavailable');
    return await r.json() as {version?:string;data?:{id:string;root:string}[]};
  };
  requireCheck((await get('/version')).version===version,'Expected stock vLLM 0.35.0');
  const models=(await get('/v1/models')).data;
  requireCheck(models?.length===1 && models[0].id===GLM_FLASH && models[0].root===host.repo,
    'Unexpected model served on private reference');
}

function complete(fp:Fingerprint, historical=false) {
  return fp.model===GLM_FLASH && fp.max_tokens===16 && fp.probes.length===16 &&
    new Set(fp.probes.map(p=>p.id)).size===16 &&
    new Set(fp.probes.map(p=>p.messages[0]?.content.trim())).size===16 &&
    fp.probes.every(p=>typeof p.id==='string' && p.id.length>0 && p.messages.length===1 && p.messages[0].role==='user' && p.messages[0].content.trim() &&
      p.positions.length===16 && p.positions.every(s=>typeof s.token==='string' && s.token && s.top.length===5 &&
        new Set(s.top.map(t=>t.token)).size===5 &&
        s.top.every(t=>typeof t.token==='string' && t.token && Number.isFinite(t.logprob) && t.logprob<=0) &&
        s.top.some(t=>t.token===s.token && (historical || t.logprob===Math.max(...s.top.map(u=>u.logprob))))));
}

// The deployed Dec 2 baseline includes non-leading choices. Allow those
// only as historical input. Every newly generated position must be greedy.
export function validateBaseline(baseline:Fingerprint & {source?:{repo:string; revision:string}}) {
  requireCheck(baseline.source?.repo===repo && baseline.source.revision===revision &&
    complete(baseline,true) && baseline.thresholds.top1===required.top1 &&
    baseline.thresholds.overlap===required.overlap && baseline.thresholds.distance===required.distance &&
    !baseline.seed_bounds && !baseline.variants?.length,'Unexpected production baseline');
}

// An aggregate pass can still conceal single-prompt verifier failures.
// Exercise both directions and every probe under unchanged production limits.
export function validateGlm(baseline:Fingerprint, primary:Fingerprint, repeat:Fingerprint,
                            independent:Fingerprint, control:Fingerprint) {
  validateBaseline(baseline);
  const good=[primary,repeat,independent];
  for(const run of [...good,control]) requireCheck(complete(run) && sameProbes(baseline,run),
    'Incomplete or mismatched capture');
  const fixed=(fp:Fingerprint)=>({model:GLM_FLASH,probes:fp.probes,max_tokens:16,thresholds:{...required}});
  const samples=(fp:Fingerprint)=>new Map(fp.probes.map(p=>[p.id,p.positions]));
  for(const ref of good) {
    const trusted=fixed(ref);
    requireCheck(scoreAny(fixed(baseline),samples(ref)).pass,'New capture fails existing admission');
    for(const other of good) {
      if(other===ref) continue;
      const obs=samples(other);
      requireCheck(scoreAny(trusted,obs).pass && trusted.probes.every(p=>scoreAny(trusted,obs,[p.id]).pass),
        'Unstable probe under current per-prompt thresholds');
    }
    const wrong=samples(control);
    for(const thresholds of [required,seededThresholds(required),SEED_BOUNDS]) {
      const refWithLimits={...trusted,thresholds};
      requireCheck(!scoreAny(refWithLimits,wrong).pass &&
        trusted.probes.every(p=>!scoreAny(refWithLimits,wrong,[p.id]).pass),'Wrong-model control accepted');
    }
  }
  return fixed(primary);
}

export async function captureGlm(baseline:Fingerprint, inventory:Inventory, keys:string[]) {
  validateInventory(inventory);
  validateBaseline(baseline);
  const hosts=[inventory.primary,inventory.independent,inventory.control];
  await Promise.all(hosts.map((h,i)=>preflight(h,keys[i])));
  const capture=async(i:number)=>{
    const probes=[];
    for (const p of baseline.probes) {
      // Identical request shape and early cancellation to live known-answer tasks.
      const r=await fetch(hosts[i].endpoint+'/v1/chat/completions',{
        method:'POST', redirect:'error', signal:AbortSignal.timeout(120000),
        headers:{'content-type':'application/json',...(keys[i]?{authorization:'Bearer '+keys[i]}:{})},
        body:JSON.stringify(probeBody(baseline,p)),
      });
      requireCheck(r.ok && r.body,'Reference request failed');
      const positions:Position[]=[];
      for await (const event of sseEvents(r.body)) {
        if (event==='[DONE]') break;
        const chunk=JSON.parse(event);
        const tokens=chunkPositions(chunk);
        requireCheck(!chunk.error && tokens.length===(chunk.choices?.[0]?.logprobs?.content?.length??0),
          'Malformed reference stream');
        positions.push(...tokens.slice(0,baseline.max_tokens-positions.length));
        if (positions.length===baseline.max_tokens) break;
      }
      requireCheck(positions.length===baseline.max_tokens,'Truncated capture');
      probes.push({id:p.id,messages:p.messages,positions});
    }
    return {model:GLM_FLASH,max_tokens:baseline.max_tokens,thresholds:required,probes};
  };
  const primary=await capture(0), repeat=await capture(0), independent=await capture(1), control=await capture(2);
  await Promise.all(hosts.map((h,i)=>preflight(h,keys[i])));
  const candidate=validateGlm(baseline,primary,repeat,independent,control);
  return {...candidate,source:{repo,revision,captured_with:'vLLM '+version,image:inventory.primary.image,
    captured_at:new Date().toISOString(),control_repo:inventory.control.repo,control_revision:inventory.control.revision}};
}

if (import.meta.main) {
  const [baseline,inventory,out]=process.argv.slice(2);
  requireCheck(baseline && inventory && out?.endsWith('.candidate'),'Expected baseline, private inventory and new .candidate path');
  const read=(p:string)=>JSON.parse(readFileSync(p,'utf8'));
  const candidate=await captureGlm(read(baseline),read(inventory),
    ['PRIMARY','INDEPENDENT','CONTROL'].map(k=>process.env['GLM_'+k+'_KEY']??''));
  writeFileSync(out,JSON.stringify(candidate),{flag:'wx',mode:0o600});
  console.log('Validated GLM candidate written. Activation requires a separate operator rollout.');
}
