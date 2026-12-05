// Usage: bun tools/replay-split.ts <saved public /v1/subnet/epochs/latest response>
import {computeWeights, type EpochResult} from '../src/scoring';

const response = await Bun.file(process.argv[2]).json();
const epoch: EpochResult = JSON.parse(response.payload);
if (epoch.netuid !== 132) throw Error('Expected SN132');
const entries = Object.entries(epoch.stats).filter(([, s]) => !s.gated);
// Published epochs expose the liveness fraction. Reproduce it with the smallest
// matching denominator; raw check counts are not needed by computeWeights.
function checks(hotkey: string, uptime: number) {
  for (let count = 1; count <= 1000; count++) {
    const passed = Math.round(uptime * count);
    if (passed / count === uptime) return Array.from({length:count}, (_, i) => ({
      hotkey, kind:'liveness', ok:i < passed,
    }));
  }
  throw Error('Cannot reproduce this published liveness fraction');
}
const paid = entries.filter(([, s]) => s.usd > 0).sort((a,b) => a[1].usd - b[1].usd);
if (!paid.length) throw Error('No settled work to replay');
const target = paid[Math.floor(paid.length / 2)][0];

function replay(parts: number, workBased: boolean) {
  const rows = entries.flatMap(([key, s]) => key === target
    ? Array.from({length:parts}, (_, i) => ({hotkey:'replay/'+i, usd:s.usd/parts, uptime:s.uptime}))
    : [{hotkey:key, usd:s.usd, uptime:s.uptime}]);
  // Epoch stats already contain customer-capped USD. No second customer cap.
  return computeWeights(rows.flatMap(r=>checks(r.hotkey,r.uptime)), rows, '', [], workBased).weights;
}

for (const workBased of [false,true]) {
  const mode = workBased ? 'work_v2' : 'legacy';
  const published = epoch.scoring === mode ? epoch.weights : workBased ? epoch.preview_weights : undefined;
  if (!published) throw Error('No published baseline for '+mode);
  const baseline = replay(1,workBased);
  const expected = new Map(published.map(w=>[w.hotkey,w.weight]));
  if (expected.size !== baseline.length || baseline.some(w=> {
    const weight = expected.get(w.hotkey === 'replay/0' ? target : w.hotkey);
    return weight === undefined || Math.abs(w.weight-weight)>1e-10;
  })) throw Error('Unpublished verifier credits or other differences prevent exact replay');
  const share = (parts:number)=>replay(parts,workBased).filter(w=>w.hotkey.startsWith('replay/')).reduce((s,w)=>s+w.weight,0);
  console.log({epoch:epoch.epoch, mode, eligible:entries.length, paid_usd_after_cap:epoch.stats[target].usd,
    one:share(1), five:share(5), ratio:share(5)/share(1)});
}
