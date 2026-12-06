// On the gateway host: docker exec -i kitani-subnet-gateway-1 bun - MODEL UID_A UID_B < audit-pair.ts
// Optional final argument: cat-essay measures each endpoint before, during and after its peer generates.
const [model, uidA, uidB, profile, ...extra] = process.argv.slice(2);
const uids = [uidA, uidB];
if (extra.length || (profile !== undefined && profile !== 'cat-essay')) throw new Error('Unknown audit profile');
if (!model || !/^[\w.-]+\/[\w.-]+$/.test(model) || model.length > 180 ||
    uids.length !== 2 || uids[0] === uids[1] || !uids.every(id => /^(0|[1-9]\d{0,4})$/.test(id) && Number(id) <= 65535)) {
  throw new Error('Expected MODEL UID_A UID_B with two distinct subnet UIDs');
}
const response = await fetch(new URL('/v1/owners', process.env.KITANI_SUBNET_REGISTRY_URL), {signal: AbortSignal.timeout(5000)});
if (!response.ok) throw new Error('Registry unavailable');
const registry = await response.json();
const age = Date.now() / 1000 - registry.synced_at;
if (registry.netuid !== 132 || !Number.isFinite(age) || age < -1 || age >= 600) throw new Error('Wrong or stale registry snapshot');
const participants = uids.map(id => {
  const matches = Object.entries(registry.uids).filter(([, uid]) => uid === Number(id));
  if (matches.length !== 1) throw new Error('Missing or ambiguous UID ' + id);
  const hotkey = matches[0][0], coldkey = registry.owners[hotkey];
  if (!coldkey) throw new Error('Missing registered owner');
  return {uid:Number(id), hotkey, coldkey};
});
const result = await fetch('http://localhost/pair', {
  unix:'/run/kitani-audit/gateway.sock', method:'POST', signal:AbortSignal.timeout(85000),
  body:JSON.stringify({model,keys:participants.map(p => p.hotkey),profile}),
});
if (!result.ok) throw new Error('Gateway audit returned HTTP ' + result.status);
console.log(JSON.stringify({registry_block:registry.block, model, participants, result:await result.json()}));
