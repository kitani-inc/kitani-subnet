import { registerSpotEvidence } from './spot-vesting';
import { RejectionAudit, type Rejection, type Outcome as RejectionOutcome } from './rejection-audit';
import { scheduleLiveness } from './liveness-schedule';
import { SpotAudit } from './spot-audit';
import {startLaunchWindows} from './launch';
import { DS1214, validClass, startDeepSeekChecks } from './deepseek1214';
import {cachedTextChecks,moderateFreeBatch} from './free-moderation';
import { CLASS_UNITS, DECODE_FLOORS, LOAD, LoadTester, independentPair, crossClassReplay, comparableWitness, corroboratePeer, supportsPositiveVerdict, alignLoadReplay, replayLoadBatch, hardwareKey, parseTable, type Referee } from './load-test';
import { PaidRosters } from './paid-roster';
import { SN132_TRIAL_EPOCH } from './qualification-controller';
import { driftHardware } from './qwen38-drift';
import { PaidRostersV2, classKey, personMap } from './roster-v2';
import { V2 } from './emissions-v2';
import { startMinerBanRefresh } from './miner-bans';
import { hardwareConfig, HardwareStore, HardwareVerifier, loadChecker, SshRunner } from './hardware';
import { loadFairProfiles } from './fair-capacity';
import { qualifiedRates, sampleServing, type ServingWindow } from './serving-capacity';
import { RewardCapacity } from './reward-capacity';
import { rewardMode, quoteNextEpoch, storeCapacityWindow } from './miner-rewards';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { CAPACITY_PILOT_VERSION, supportsCapacityPilot, configureGpuWork, GpuWorkPilot } from './gpu-work-pilot';
import { gpuShadowReporter } from './gpu-work-shadow';
import { startCapacityAudit, type AuditPair } from './capacity-audit';
import { runEssayPair, skippedEssay } from './essay-audit';
import { CapacityReviewQueue } from './capacity-review';
import { Database } from 'bun:sqlite';
import { PairChecks, registeredCapacitySlots } from './pair-checks';
import { compareCapacity } from './capacity-canary';
import { OpenDevicePilot } from './open-device-pilot';
import { deviceClaimer } from './device-claims';
import { DatabaseZdrPolicy, readOwnerSnapshot } from './zdr';
import { join } from 'node:path';
import { runMigration, database } from './lib/database';
import { loadConfig } from './config';
import { ContextLimits } from './context';
import { Attestor } from './attestation';
import { Hub } from './hub';
import { Epochs } from './scoring';
import { verifyBurnDestination, versionPolicy } from './version-weights';
import { loadFingerprints, positionsFromChunks } from './verify';
import { References, referenceRetake } from './references';
import { loadTokenizers } from './tokenizer';
import { serve } from './app';
import { QWEN38, SpotChecker } from './spot';
import { RateLimiter } from './limits';
import { Metrics } from './metrics';
import { sseEvents } from './lib/sse';

const config = loadConfig();
const moderationFile = Bun.file('/run/kitani-free-moderation/openai-key');
const moderationKey = await moderationFile.exists() ? (await moderationFile.text()).trim() : '';

// TLS to Postgres: verify against the pinned CA, never skip verification.
const dbUrl = new URL(config.databaseUrl);
const verifyFull = dbUrl.searchParams.get('sslmode') === 'verify-full';
if (verifyFull && !config.databaseCa) throw new Error('sslmode=verify-full needs the postgres_ca secret');
dbUrl.searchParams.delete('sslmode'); dbUrl.searchParams.delete('connect_timeout');
const sql = database(dbUrl.toString(), {
  ...(config.databaseCa ? { tls: { ca: config.databaseCa, rejectUnauthorized: true as const } } : {}) });
// Production logins may not create tables: then the owner applies schema/100-subnet.sql once and
// the gateway only checks the tables are there.
try { await runMigration(sql, await Bun.file(join(import.meta.dir, '../schema/100-subnet.sql')).text()); }
catch (e: any) {
  if (e?.errno !== '42501') throw e;
  try { await sql`SELECT 1 FROM subnet_served, subnet_checks, subnet_epochs, subnet_verifications LIMIT 0`; }
  catch { throw new Error('subnet tables missing and this database login cannot create them: apply gateway/schema/100-subnet.sql as the owner'); }
}

try {await runMigration(sql, await Bun.file(join(import.meta.dir,'../schema/101-subnet-zdr.sql')).text());}
catch(e:any){
  if(e?.errno!=='42501')throw e;
  await sql`SELECT hotkey FROM subnet_zdr_providers LIMIT 0`;
}

// Fail before taking traffic if the deployment has not installed the signed-agreement snapshot.
await sql`SELECT capacity_identity_eligible FROM subnet_checks LIMIT 0`;
try { await sql`SELECT check_id,restore_vesting FROM subnet_verifier_reviews LIMIT 0`; }
catch (e: any) {
  if (e?.errno !== '42P01') throw e;
  try { await runMigration(sql, await Bun.file(join(import.meta.dir, '../schema/111-verifier-reviews.sql')).text()); }
  catch (cause) { throw new Error('Apply gateway/schema/111-verifier-reviews.sql before running this gateway', {cause}); }
}
const [identityTrigger] = await sql`SELECT 1 FROM pg_trigger WHERE tgrelid='subnet_checks'::regclass
  AND tgname='subnet_snapshot_capacity_identity' AND tgenabled IN ('O','A')`;
if (!identityTrigger) throw Error('Apply gateway/schema/106-verified-capacity.sql before running this gateway');
const activation = process.env.KITANI_FAIR_FROM_EPOCH;
if (activation && !/^[1-9]\d{0,8}$/.test(activation)) throw new Error('Invalid KITANI_FAIR_FROM_EPOCH');
const registryUrl = process.env.KITANI_SUBNET_REGISTRY_URL ?? 'http://127.0.0.1:8092';
const rewards = rewardMode(process.env.KITANI_REWARDS_MODE, process.env.KITANI_REWARDS_FROM_EPOCH, process.env.KITANI_REWARDS_TRANSITION_FROM_EPOCH, process.env.KITANI_JOINT_CAPACITY_FROM_EPOCH);
const epochMs = config.epochBlocks * 12_000;
const paidSetting=process.env.KITANI_PAID_ROSTER_FROM_EPOCH;
if(paidSetting) {
  if(!/^[1-9]\d{0,8}$/.test(paidSetting)||!rewards?.transitionFrom||Number(paidSetting)<rewards.transitionFrom)throw Error('Invalid paid roster activation');
  rewards.paidFrom=Number(paidSetting);
  await sql`SELECT 1 FROM subnet_paid_rosters LIMIT 0`;
}
const identityRedistribute=process.env.KITANI_IDENTITY_REDISTRIBUTE_FROM_EPOCH;
if(identityRedistribute) {
  if(!/^[1-9]\d{0,8}$/.test(identityRedistribute)||!rewards?.transitionFrom||Number(identityRedistribute)<rewards.transitionFrom)
    throw Error('Invalid identity capacity redistribution epoch');
  rewards.identityRedistributeFrom=Number(identityRedistribute);
}
let paidRosters:PaidRosters|undefined;
let rostersV2:PaidRostersV2|undefined;
if (rewards) {
  if (config.netuid !== 132 || !config.ownerHotkey) throw Error('Capacity rewards require SN132 and its burn hotkey');
  await sql`SELECT 1 FROM subnet_capacity_rounds, subnet_reward_quotes, subnet_reward_accounts, subnet_funding_events LIMIT 0`;
  const update = () => quoteNextEpoch(sql, epochMs, config.ownerHotkey, () => readOwnerSnapshot(registryUrl, config.netuid))
    .catch(error => console.error('reward_quote_unavailable', error.message));
  void update();
  setInterval(update, 60_000).unref();
}
const epochs = new Epochs(sql, config.epochSigningKey, config.netuid, config.epochBlocks, config.ownerHotkey, Date.now, activation ? Number(activation) : Infinity, config.livenessSeconds, rewards);
epochs.verifyRewardBurn = async () =>
  verifyBurnDestination(config.ownerHotkey, config.netuid, await readOwnerSnapshot(registryUrl, config.netuid));
epochs.versionPolicy = versionPolicy(process.env.KITANI_MINER_VERSION_FROM_EPOCH, epochs.verifyRewardBurn);
const rollover = process.env.KITANI_CAPACITY_ROLLOVER_FROM_EPOCH;
if (rollover) {
  if (!/^[1-9]\d{0,8}$/.test(rollover) || !rewards?.transitionFrom || !epochs.versionPolicy ||
      Number(rollover) < Math.max(rewards.transitionFrom, epochs.versionPolicy.from))
    throw Error('Capacity rollover requires an earning epoch with active capacity and version policies');
  rewards.capacityRolloverFrom = Number(rollover);
}
// SN132 v2 emissions (docs/PAID-CAPACITY.md, docs/V2-ACTIVATION.md). Unset keeps the current policy.
const v2Setting = process.env.KITANI_V2_FROM_EPOCH;
const loadCeilings = parseTable(process.env.KITANI_LOAD_TEST_CEILINGS, CLASS_UNITS, 'KITANI_LOAD_TEST_CEILINGS');
const v2Bar = Number(process.env.KITANI_V2_P95_TTFT_MS ?? V2.ttftBarMs);
if (!(Number.isSafeInteger(v2Bar) && v2Bar >= 500 && v2Bar <= 60_000)) throw Error('KITANI_V2_P95_TTFT_MS must be an integer from 500 to 60000');
const [servedDetail] = await sql`SELECT count(*)::int n FROM information_schema.columns
  WHERE table_name='subnet_served' AND column_name IN ('zdr','region','normalized_ttft_ms')`;
// Record request evidence as soon as migration 108 is installed, so v2 sizing has history before activation.
epochs.servedDetail = Number(servedDetail?.n) === 3;
if (v2Setting) {
  if (!/^[1-9]\d{0,8}$/.test(v2Setting) || !rewards?.transitionFrom || !epochs.versionPolicy ||
      Number(v2Setting) < Math.max(rewards.transitionFrom, epochs.versionPolicy.from))
    throw Error('KITANI_V2_FROM_EPOCH needs an earning epoch with active capacity and version policies');
  if (!epochs.servedDetail) throw Error('Apply gateway/schema/108-emissions-v2.sql before setting KITANI_V2_FROM_EPOCH');
  await sql`SELECT subnet_roster_challenges.paused_at FROM subnet_paid_rosters, subnet_roster_challenges, subnet_capacity_vesting, subnet_verified_persons LIMIT 0`;
  rewards.v2From = Number(v2Setting);
  // v2 is the only paid-roster policy once configured: an earlier v1 start (e.g. 415939, Wed Dec 9) must not
  // pay positions before the public v2 date. v1 published snapshots stay readable for history.
  if (rewards.paidFrom !== undefined) {
    console.warn(JSON.stringify({event:'paid_roster_v1_disabled',v1_from_epoch:rewards.paidFrom,v2_from_epoch:rewards.v2From}));
    delete rewards.paidFrom;
  }
}
if (rewards) epochs.persons = () => personMap(sql);
const registryDisabled = process.env.KITANI_SUBNET_REGISTRY === 'off' && !config.production;
const registry = registryDisabled
  ? async () => true
  // kitani-registry (validator package) keeps a synced metagraph; a miner must hold a UID on our netuid.
  : async (hotkey: string, signal = AbortSignal.timeout(5000)) => {
      try { const r = await fetch(`${registryUrl}/v1/registered/${hotkey}`, {signal});
        if (!r.ok) return false;
        const registration = await r.json() as {registered?: boolean; owner?: string};
        if (registration.registered !== true) return false;
        // Roll the registry out first. A missing owner must never mint a new routing allocation.
        return typeof registration.owner === 'string' && registration.owner.length > 0
          ? {owner: registration.owner} : false;
      } catch { return false; }
    };
const fingerprints = loadFingerprints(process.env.KITANI_SUBNET_FINGERPRINTS ?? join(import.meta.dir, '../fingerprints'));
const retake = referenceRetake();
if (retake) console.info(JSON.stringify({ event: 'reference_retake', pairs: retake.pairs, after: new Date(retake.after).toISOString(), pinned_hotkeys: retake.hotkeys?.size ?? 0 }));
let references: References | null = new References(sql, retake);
try { await runMigration(sql, await Bun.file(join(import.meta.dir, '../schema/102-subnet-references.sql')).text()); }
catch (e: any) { if (e?.errno !== '42501') throw e; }
try { await references.load(fingerprints); }
catch (e) { console.error('subnet_references unavailable (apply schema/102-subnet-references.sql); GPU-class references off', e); references = null; }
// Billing counts tokens with each model's own tokenizer; in production every served model needs one.
const launches = [...new Set((process.env.KITANI_LAUNCH_MODELS ?? DS1214).split(',').map(s=>s.trim()).filter(Boolean))];
const tokenizers = loadTokenizers(process.env.KITANI_SUBNET_TOKENIZERS ?? join(import.meta.dir, '../tokenizers'), [...fingerprints.keys(), ...launches]);
const missingTokenizers = [...fingerprints.keys()].filter(m => !tokenizers.has(m));
if (missingTokenizers.length && config.production) throw new Error(`no tokenizer for ${missingTokenizers.join(', ')}: add <model>.json to the tokenizers directory`);
const deviceMode = process.env.KITANI_DEVICE_MODE || 'off';
if (!['off', 'observe', 'enforce'].includes(deviceMode)) throw new Error('Invalid KITANI_DEVICE_MODE');
if (deviceMode !== 'off') await sql`SELECT device FROM subnet_device_claims LIMIT 0`;
const pilotSetting = process.env.KITANI_OPEN_GPU_PILOT_KEYS || '';
const pilotKeys = pilotSetting === 'all-approved' ? null : new Set(pilotSetting.split(',').map(k => k.trim()).filter(Boolean));
const zdrPolicy = new DatabaseZdrPolicy(sql, () => readOwnerSnapshot(registryUrl, config.netuid));
const gpuWorkModel = configureGpuWork(process.env);
if (gpuWorkModel && (!fingerprints.has(gpuWorkModel) || !config.openTier)) throw Error('GPU work pilot needs a supported open-tier model');
type Plan = Awaited<ReturnType<typeof loadFairProfiles>> & {epoch:number};
async function loadRouting(epoch:number):Promise<Plan> { return {epoch,...await loadFairProfiles(sql,epoch)}; }
let routingPlan: Plan | undefined;
let nextPlan: Plan | undefined;
let loadingPlan=false;
async function refreshRoutingPlan() {
  if (!rewards?.fairFrom || !rewards.transitionFrom || loadingPlan) return;
  const epoch=epochs.current();
  if (nextPlan?.epoch===epoch) {
    routingPlan=nextPlan; nextPlan=undefined;
    console.info(JSON.stringify({event:'fair_capacity_epoch',epoch,qualified_models:routingPlan.perModel.size,qualified_windows:routingPlan.rounds}));
  }
  loadingPlan=true;
  try {
    // Preload the upcoming policy after its final sampling window was written.
    if (epoch>=rewards.fairFrom && routingPlan?.epoch!==epoch) {
      routingPlan=await loadRouting(epoch);
      console.info(JSON.stringify({event:'fair_capacity_epoch',epoch,qualified_models:routingPlan.perModel.size,qualified_windows:routingPlan.rounds}));
    }
    if (epoch+1>=rewards.fairFrom && !nextPlan) {
      const [last]=await sql`SELECT 1 FROM subnet_capacity_rounds WHERE slot=${epoch*4+3}`;
      if (last) nextPlan=await loadRouting(epoch+1);
    }
  } finally {loadingPlan=false;}
}
if (rewards?.fairFrom) {
  await refreshRoutingPlan();
  setInterval(()=>void refreshRoutingPlan().catch(e=>console.error('fair_routing_refresh_failed',e.message)),15_000).unref();
}
function activePlan() {
  const epoch=epochs.current();
  return nextPlan?.epoch===epoch ? nextPlan : routingPlan?.epoch===epoch ? routingPlan : undefined;
}
let previousServing: ServingWindow | undefined;
let servingInProgress=false;
const deepSeek = startDeepSeekChecks(sql,()=>hub.deepSeekCandidates(),()=>hub.reconcileDeepSeek());
const hub: Hub = new Hub({
  launchOpen: startLaunchWindows(sql,launches.filter(m=>tokenizers.has(m))),
  deepSeekReady: deepSeek.ready,
  fairRouting:activePlan,
  qualificationPick:(model,free,zdr,ticket)=>rostersV2 && epochs.current() >= rostersV2.from ? rostersV2.trial(model,free,zdr,ticket) : paidRosters?.trial(model,free),
  paidRoster:()=>rostersV2?.active() ?? paidRosters?.active(),
  gpuWorkPilot: rewards ? new RewardCapacity(window => {
    const slot=Math.floor(window.started/(epochMs/4));
    const previous=previousServing?.observedSlot===slot-1 ? previousServing : undefined;
    // Saving the financial proof is independent of the slower serving experiment.
    // Attach the preceding slot's completed observation to this append-only row.
    if (rewards.fairFrom && Math.floor(slot/4)>=rewards.fairFrom && !servingInProgress) {
      servingInProgress=true;
      void sampleServing(hub,tokenizers,slot,()=>stopping || Math.floor(Date.now()/(epochMs/4))!==slot,reference,fingerprints)
        .then(sample=>{
          previousServing=sample;
          console.info(JSON.stringify({event:'fair_serving_window',slot,model:sample?.model,complete:sample?.complete,
            loads:sample?.waves.map(w=>w.budget),reference_configured:!!reference,reference_checked:sample?.checked,qualified:!!(sample && qualifiedRates(sample))}));
        }).catch(()=>console.warn('fair_serving_window_interrupted')).finally(()=>{servingInProgress=false;});
    }
    void storeCapacityWindow(sql,window,epochMs,previous)
      .then(() => console.info(JSON.stringify({event: 'reward_capacity_window', eligible: window.eligible,
        attempted: window.attempted, verified: Object.keys(window.rates).length, capped: window.cappedHotkeys?.length ?? 0, usable: window.usable})))
      .catch(error => console.error('reward_capacity_store_failed', error.message));
  }) : gpuWorkModel ? new GpuWorkPilot(gpuWorkModel,
    gpuShadowReporter(sql, config.netuid, epochs.publicKey, () => epochs.current())) : undefined,
  openDevicePilot: (pilotKeys === null || pilotKeys.size > 0) ? new OpenDevicePilot(pilotKeys, () => zdrPolicy.approvedHotkeys(), async (nonce, evidence) => {
    const r = await fetch(config.attestUrl + '/v1/open-gpu', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce, evidence }), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error('GPU verifier unavailable');
    return (await r.json() as { device?: string }).device ?? null;
  }) : undefined,
  enforceDeviceClaim: deviceMode === 'enforce',
  deviceClaim: deviceMode === 'off' ? undefined : deviceClaimer(sql),
  attestor: config.tee ? new Attestor(config.attestUrl) : null,
  fingerprints,
  seedReference: references ? (m, h, k, fp) => references!.add(m, h, k, fp) : undefined,
  isRegistered: registry,
  events: { check: (h, k, ok, m, d) => epochs.recordCheck(h, k, ok, m, d) },
  attestationTtlMs: config.attestationTtlSeconds * 1000,
  openTier: config.openTier,
});
const context = new ContextLimits(sql);
const reference = config.referenceUrl ? async (body: Record<string, unknown>) => {
  if (body.model === DS1214) throw Error('deepseek1214_requires_verified_peer');
  const r = await fetch(config.referenceUrl!.replace(/\/$/, '') + '/v1/chat/completions', { method: 'POST',
    headers: { 'content-type': 'application/json', ...(config.referenceKey ? { authorization: `Bearer ${config.referenceKey}` } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  if (!r.ok || !r.body) throw new Error(`reference ${r.status}`);
  const out: unknown[] = [];
  for await (const d of sseEvents(r.body)) if (d !== '[DONE]') out.push(JSON.parse(d));
  return out;
} : undefined;
const metrics = new Metrics();
metrics.describe('kitani_subnet_requests_total', 'Chat completion responses by HTTP status');
metrics.describe('kitani_subnet_spot_checks_total', 'Spot-check outcomes');
for (const tier of ['private', 'open'] as const) metrics.gauge('kitani_subnet_miners', () => hub.stats()[tier], { tier });
metrics.gauge('kitani_subnet_miners_pending', () => hub.stats().pending);
metrics.gauge('kitani_subnet_active_streams', () => hub.stats().streams);
let rejectionAudit: RejectionAudit | undefined;
if (config.production) {
  try {
    rejectionAudit = new RejectionAudit('/var/lib/kitani-capacity/upstream-400.sqlite');
    setInterval(() => {
      try { rejectionAudit?.sweep(); } catch { console.warn('upstream_400_cleanup_failed'); }
    }, 3_600_000).unref();
  } catch { console.error('upstream_400_audit_unavailable'); }
}
let spotAudit: SpotAudit | undefined;
if (config.production) {
  try {
    spotAudit = new SpotAudit('/var/lib/kitani-capacity/spot-audit.sqlite');
    const evidence=spotAudit;
    registerSpotEvidence((start,end)=>evidence.spreadIncidents(null,start,end),
      (model,epoch,at)=>evidence.knownAnswerIncident(model,epoch,at));
    setInterval(() => {
      try { spotAudit?.sweep(); } catch { console.warn('spot_audit_cleanup_failed'); }
    }, 3_600_000).unref();
  } catch { console.error('spot_audit_unavailable'); }
}
// Dedicated Open-only reviewer. Never use this endpoint as a deciding referee.
const reviewUrl = process.env.KITANI_QWEN38_REVIEW_URL;
const reviewKey = process.env.KITANI_QWEN38_REVIEW_KEY_FILE;
const reviewReference = reviewUrl && reviewKey ? async (body: Record<string,unknown>) => {
  const url = new URL(reviewUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      body.model !== QWEN38) throw Error('invalid_review_target');
  const key = (await Bun.file(reviewKey).text()).trim();
  if (!key) throw Error('missing_review_key');
  const r = await fetch(url, {method:'POST',redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/json',authorization:'Bearer '+key},body:JSON.stringify(body)});
  if (!r.ok || !r.body) throw Error('review_unavailable');
  const out: unknown[] = [];
  for await (const d of sseEvents(r.body)) {
    if (d==='[DONE]') break;
    out.push(JSON.parse(d));
    if (out.length>128) throw Error('oversize_review');
  }
  return out;
} : undefined;
const spot = new SpotChecker({ reliability:spotAudit?.reliability, reviewReference, audit: (trace,outcome) => spotAudit?.record(epochs.current(),trace,outcome), hub, store: epochs, fingerprints, rate: config.spotRate, knownAnswerRate: config.knownAnswerRate,
  deferDrift: async (miner,voters,controls)=>{
    if (!spotAudit) return false;
    const keys=[miner,...voters], owners=keys.map(k=>hub.sessionOwner(k)), ips=keys.map(k=>hub.auditPeer(k));
    if (owners.some(x=>!x) || ips.some(x=>!x) || new Set(owners).size!==3 || new Set(ips).size!==3) return false;
    const gpu=await driftHardware(sql,QWEN38,miner,voters);
    const stable=()=>keys.every((k,i)=>hub.sessionOwner(k)===owners[i] && hub.auditPeer(k)===ips[i]);
    if (!gpu || !stable() || !spotAudit.claimDrift(miner,owners[0]!,gpu,!!controls)) return false;
    return !controls || (await controls() && stable());
  },
  reference, log: e => console.log(JSON.stringify(e)), onCaught: (miner, model) => hub.penalize(miner, model, 'spot_check_failed'),
  onOutcome: (outcome, model, tier) => metrics.inc('kitani_subnet_spot_checks_total', { outcome, model, tier }) });
const minerUids = registryDisabled ? undefined : async () => {
  const response = await fetch(`${registryUrl}/v1/uids`, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw new Error(`Registry UID lookup returned ${response.status}`);
  return await response.json() as Record<string, number>;
};
// SSH hardware verification (docs/HARDWARE.md). Off unless KITANI_HARDWARE_MODE is shadow or active.
const hwConfig = hardwareConfig(process.env);
let hardware: { onRegistered: (key:string)=>void; config: NonNullable<typeof hwConfig>; store: HardwareStore; checker: Awaited<ReturnType<typeof loadChecker>> } | undefined;
let hardwareTick: (() => Promise<void>) | undefined;
if (hwConfig) {
  try { await runMigration(sql, await Bun.file(join(import.meta.dir, '../schema/106-hardware.sql')).text()); }
  catch (e: any) {
    if (e?.errno !== '42501') throw e;
    await sql`SELECT 1 FROM subnet_hardware_hosts, subnet_gpu_claims, subnet_hardware_results LIMIT 0`;
  }
  if (!(await Bun.file(hwConfig.keyFile).exists())) throw new Error('KITANI_HARDWARE_SSH_KEY_FILE not found: the operator installs the checker key');
  const invalidateDeepSeek = (key:string) => {
    if (!hub.deepSeekCandidates().includes(key)) return;
    deepSeek.invalidate(key);
    hub.reconcileDeepSeek();
  };
  hardware = { onRegistered: invalidateDeepSeek, config: hwConfig, store: new HardwareStore(sql), checker: await loadChecker() };
  if (hwConfig.requiredFrom !== undefined) epochs.hardwareRequired = { from: hwConfig.requiredFrom, passed: (a, b) => hardware!.store.passed(a, b) };
  const runner = new SshRunner(hwConfig.keyFile, hwConfig.stateDir);
  let zdrMiners: ReadonlySet<string> = new Set();
  const verifier = new HardwareVerifier({
    mode: hwConfig.mode, store: hardware.store, runner, checker: hardware.checker, floors: hwConfig.floors,
    currentEpoch: () => epochs.current(), requiredFrom: hwConfig.requiredFrom, concurrency: hwConfig.concurrency,
    meanIntervalMs: hwConfig.meanIntervalMs, forget: hotkey => runner.forget(hotkey),
    hooks: {
      miners: () => hub.hardwareView().map(m => ({ ...m, zdr: zdrMiners.has(m.hotkey) })),
      hold: (hotkey, waitMs) => hub.holdForCheck(hotkey, waitMs),
      record: (hotkey, ok, detail) => {
        if (!ok) invalidateDeepSeek(hotkey);
        return epochs.recordCheck(hotkey, 'hardware', ok, undefined, detail);
      },
    },
  });
  hardwareTick = async () => {
    if (deps.draining) return;
    try {
      zdrMiners = await zdrPolicy.approvedHotkeys(h => hub.sessionOwner(h)).catch(() => zdrMiners);
      await verifier.tick();
    } catch (e: any) { console.error('hardware_tick_failed', e?.message); }
  };
  // In-flight hotkeys and the concurrency cap are guarded by the verifier; slow checks must not
  // delay a newly registered host when a slot is available.
  console.info(JSON.stringify({ event: 'hardware_verification', mode: hwConfig.mode, checker_sha256: hardware.checker.sha256, required_from_epoch: hwConfig.requiredFrom ?? null }));
}
if(rewards?.paidFrom) {
  paidRosters=new PaidRosters(sql,rewards.paidFrom,epochMs,()=>hub.miners().filter(m=>!m.draining&&m.version&&Bun.semver.satisfies(m.version,'>=0.2.5')).map(m=>({hotkey:m.hotkey,owner:hub.sessionOwner(m.hotkey)??'',models:m.models})).filter(m=>m.owner));
  paidRosters.quality=(h,m)=>hub.qualificationQuality(h,m);
  const refresh=()=>paidRosters!.refresh().catch(e=>console.error('paid_roster_refresh_failed',e.message));
  await refresh();setInterval(()=>void refresh(),30_000).unref();
}
if(rewards?.v2From) {
  // v1 publishes no term from v2 activation on; v2 takes over routing preference, qualification traffic and the views.
  if(paidRosters)paidRosters.until=rewards.v2From;
  const live=()=>hub.miners().filter(m=>!m.draining&&m.version&&Bun.semver.satisfies(m.version,'>=0.2.5')).map(m=>({version:m.version,hotkey:m.hotkey,owner:hub.sessionOwner(m.hotkey)??'',models:m.models})).filter(m=>m.owner);
  rostersV2=new PaidRostersV2(sql,rewards.v2From,epochMs,live,{livenessSeconds:config.livenessSeconds,barMs:v2Bar,ceilings:loadCeilings,
    qualificationFrom:config.netuid===132 ? SN132_TRIAL_EPOCH : undefined});
  setInterval(()=>void rostersV2!.refreshQualification(),30_000).unref();
  rostersV2.quality=(h,m)=>hub.qualificationQuality(h,m);
  rewards.seatCheck = seat => rostersV2!.readyForSeat(seat);
  rostersV2.persons=()=>personMap(sql);
  void rostersV2.refreshQuote().catch(()=>console.warn('roster_quote_unavailable'));
  console.info(JSON.stringify({event:'emissions_v2',from_epoch:rewards.v2From,activation:new Date(rewards.v2From*epochMs).toISOString(),publish_by:rostersV2.publishBy,p95_ttft_bar_ms:v2Bar}));
}
// v2 proven concurrency (docs/PAID-CAPACITY.md): gateway-run load tests. They start as soon as migration 109 exists,
// independent of KITANI_V2_FROM_EPOCH, so every miner has a proven level before the first roster is published.
const [loadTable] = await sql`SELECT to_regclass('subnet_load_tests') IS NOT NULL AS ok`;
if (rewards?.v2From && !loadTable?.ok) throw Error('Apply gateway/schema/109-load-tests.sql before setting KITANI_V2_FROM_EPOCH');
let loadTester: LoadTester | undefined;
if (loadTable?.ok && process.env.KITANI_LOAD_TESTS !== 'off') {
  const ceilings = loadCeilings;
  const floors = parseTable(process.env.KITANI_LOAD_TEST_FLOORS, DECODE_FLOORS, 'KITANI_LOAD_TEST_FLOORS');
  let persons: ReadonlyMap<string, string> = new Map();
  const refreshPersons = () => personMap(sql).then(p => { persons = p; }).catch(() => {});
  await refreshPersons(); setInterval(() => void refreshPersons(), 600_000).unref();
  // Referee for sampled outputs: the Kitani reference endpoint, else an attested miner, else an unrelated idle peer.
  let replaying = false;
  const referee: Referee = async (model, body, exclude, observed, candidate, batch) => {
    const sample = (body.messages as {content: string}[])[0].content.match(/reference ([a-f0-9]+)/)?.[1];
    if (reference && model !== DS1214) {
      console.info(JSON.stringify({event: 'load_test_referee', model, sample, source: 'reference_url'}));
      // The shared reference has no verified like-for-like GPU configuration.
      const chunks = await reference(body).catch(() => null);
      if (chunks && supportsPositiveVerdict(chunks, observed)) return chunks;
    }
    const sessions = hub.loadTestView();
    const identity = (owner: string) => persons.get(owner) ?? owner;
    const tested = sessions.filter(m => exclude.has(m.hotkey));
    if (tested.length !== exclude.size || tested.some(m => !m.owner || !m.ip)) return null;
    const owners = new Set(tested.map(m => identity(m.owner!)));
    const ips = new Set(tested.map(m => m.ip));
    const free = sessions.filter(m => !exclude.has(m.hotkey) && m.owner && m.ip && !owners.has(identity(m.owner)) && !ips.has(m.ip) &&
      m.models.some(s => s.id === model && s.verified && !s.holding && s.max - s.active >= 2));
    if (!free.length) return null;
    const keys = [candidate, ...free.map(m => m.hotkey)];
    const rows = await sql`SELECT h.hotkey, h.registered_at, r.gpus FROM subnet_hardware_hosts h
      JOIN LATERAL (SELECT ok,checked_at,gpus FROM subnet_hardware_results WHERE hotkey=h.hotkey AND mode='active'
        ORDER BY checked_at DESC LIMIT 1) r ON r.ok AND r.checked_at>=greatest(h.registered_at,now()-interval '24 hours')
      WHERE h.hotkey IN (SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))`;
    const classes = new Map<string,string|null>(rows.map((r: any) => [r.hotkey, classKey(r.gpus)]));
    const candidateClass = classes.get(candidate);
    const matching = free.filter(m => candidateClass && classes.get(m.hotkey) === candidateClass);
    if (model === DS1214 && (!validClass(candidateClass) || !matching.length)) return null;
    const pool = matching.length ? matching : free;
    const pick = pool.find(m => hub.teeVerified(m.hotkey)) ?? pool[Math.floor(Math.random() * pool.length)]!;
    console.info(JSON.stringify({event: 'load_test_referee', model, sample,
      source: hub.teeVerified(pick.hotkey) ? 'attested_miner' : 'peer_owner', hotkey: pick.hotkey}));
    const chunks = await hub.collect(pick.hotkey, body, 12);
    if (batch && batch.bodies.length > 1 && !supportsPositiveVerdict(chunks,observed)) {
      const width = batch.bodies.length;
      if (replaying || width > 8) return 'unconfirmed_peer_mismatch';
      replaying = true;
      try {
        const replay = async (hotkey:string, request = batch) => {
          const live = hub.loadTestView();
          const peer = live.find(m=>m.hotkey===hotkey);
          if (!peer || peer.busy || peer.models.some(s=>s.active || s.holding) ||
              !peer.models.some(s=>s.id===model && s.verified && s.max>=width)) return null;
          // Keep another admitted route free in the witness tier. Never drain live requests for a replay.
          if (!live.some(m=>m.hotkey!==hotkey && !exclude.has(m.hotkey) &&
              hub.tierOf(m.hotkey)===hub.tierOf(hotkey) && !m.busy &&
              m.models.some(s=>s.id===model && s.verified && !s.holding && s.active<s.max))) return null;
          const hold = await hub.holdForCheck(hotkey,0);
          try { return hold.idle ? await replayLoadBatch(hub,hotkey,request) : null; }
          finally { hold.release(); }
        };
        // A positive like-for-like replay resolves the idle/loaded disagreement. A
        // negative needs a second independent, like-for-like loaded witness.
        const peers = matching.filter(m=>!m.busy && !m.models.some(s=>s.active || s.holding) &&
          m.models.some(s=>s.id===model && s.max>=width));
        // A lone GPU class cannot obtain a matched batch. Never replace an
        // available same-class verdict or use a cross-class replay to penalize.
        if (!matching.length && candidateClass && /^qwen\/qwen4-35b-a3b(?:-uncensored|-abliterated)?$/.test(model) &&
            !ips.has('unknown') && width <= 4) {
          const idle = free.filter(m=>classes.get(m.hotkey) && !m.busy &&
            !m.models.some(s=>s.active || s.holding) && m.models.some(s=>s.id===model && s.max>=width));
          if (idle.length < 2) return 'unconfirmed_peer_mismatch';
          const proofs = await sql`SELECT DISTINCT ON (hotkey) hotkey,hardware,proven,output_check
            FROM subnet_load_tests WHERE model=${model} AND conclusive
              AND tested_at BETWEEN now()-interval '24 hours' AND now()
              AND hotkey IN (SELECT jsonb_array_elements_text(${JSON.stringify(idle.map(m=>m.hotkey))}::jsonb))
            ORDER BY hotkey,tested_at DESC,id DESC`;
          const proven = idle.filter(m=>{
            const hw = rows.find((x:{hotkey:string})=>x.hotkey===m.hotkey);
            const proof = proofs.find((x:{hotkey:string})=>x.hotkey===m.hotkey);
            return proof?.output_check==='pass' && proof.proven>=width && hw?.gpus?.every((g:any)=>g.uuid) &&
              proof.hardware===hardwareKey(hw.registered_at,hw.gpus.map((g:any)=>g.uuid));
          });
          for (let i=proven.length-1;i>0;i--) {
            const j=randomInt(i+1);
            [proven[i],proven[j]]=[proven[j],proven[i]];
          }
          const pair = independentPair(proven,identity);
          if (!pair) return 'unconfirmed_peer_mismatch';
          const result = await crossClassReplay(observed,async index=>{
            const p=pair[index];
            if (hub.sessionOwner(p.hotkey)!==p.owner || hub.auditPeer(p.hotkey)!==p.ip) return null;
            const chunks = await replay(p.hotkey);
            return hub.sessionOwner(p.hotkey)===p.owner && hub.auditPeer(p.hotkey)===p.ip ? chunks : null;
          });
          console.info(JSON.stringify({event:'load_test_cross_class',model,candidate,candidateClass,width,
            witnesses:pair.map(p=>classes.get(p.hotkey)),matched:Array.isArray(result)}));
          return result;
        }
        const first = peers.find(m=>m.hotkey===pick.hotkey) ?? peers[0];
        if (!first) return 'unconfirmed_peer_mismatch';
        const firstChunks = await replay(first.hotkey);
        if (!firstChunks) return 'unconfirmed_peer_mismatch';
        console.info(JSON.stringify({event:'load_test_matched_referee',model,sample,candidate,hotkey:first.hotkey,concurrency:width}));
        const ids = tokenizers.get(model)?.ids;
        if (ids && model.startsWith('qwen/') && !supportsPositiveVerdict(firstChunks,observed)) {
          const aligned = await alignLoadReplay(firstChunks,observed,batch,ids,request=>replay(first.hotkey,request));
          if (aligned) return aligned;
        }
        return await corroboratePeer(firstChunks,observed,async()=>{
          const witness=peers.find(m=>m.hotkey!==first.hotkey && identity(m.owner!)!==identity(first.owner!) && m.ip!==first.ip);
          return witness ? replay(witness.hotkey) : null;
        });
      } finally { replaying = false; }
    }
    return corroboratePeer(chunks, observed, async () => {
      const alternatives = matching.filter(m => identity(m.owner!) !== identity(pick.owner!) && m.ip !== pick.ip);
      const candidates = alternatives.filter(m => comparableWitness(classes.get(candidate), classes.get(pick.hotkey), classes.get(m.hotkey)));
      const witness = candidates[Math.floor(Math.random() * candidates.length)];
      const witnessChunks = witness ? await hub.collect(witness.hotkey, body, 12).catch(() => null) : null;
      const text = (ps: typeof observed) => ps.slice(0, 12).map(p => p.token.slice(0, 80));
      console.info(JSON.stringify({event: 'load_test_witness', model, sample, candidate, first: pick.hotkey, hotkey: witness?.hotkey,
        candidate_class: classes.get(candidate), first_class: classes.get(pick.hotkey), witness_class: witness && classes.get(witness.hotkey),
        candidate_tokens: text(observed), referee_tokens: text(positionsFromChunks(chunks)),
        witness_tokens: witnessChunks && text(positionsFromChunks(witnessChunks))}));
      return witnessChunks;
    });
  };
  const hardware = async (hotkey: string) => {
    const [r] = await sql`SELECT h.registered_at,x.gpus FROM subnet_hardware_hosts h JOIN LATERAL (SELECT gpus FROM subnet_hardware_results
      WHERE hotkey=h.hotkey AND mode='active' AND ok AND checked_at>=greatest(h.registered_at,now()-interval '24 hours') ORDER BY checked_at DESC LIMIT 1) x ON true
      WHERE h.hotkey=${hotkey}`;
    const gpus = Array.isArray(r?.gpus) ? r.gpus as {uuid: string; class: string | null}[] : [];
    return gpus.length ? {key: hardwareKey(r.registered_at, gpus.map(g => String(g.uuid))), classes: gpus.map(g => g.class ?? null)} : undefined;
  };
  const startGapMs = Number(process.env.KITANI_LOAD_TEST_START_GAP_MS ?? 500);
  if (!Number.isSafeInteger(startGapMs) || startGapMs < 0 || startGapMs > 2000) throw new Error('Invalid KITANI_LOAD_TEST_START_GAP_MS');
  const requested = process.env.KITANI_LOAD_TEST_RETEST?.split('|');
  let retest: {hotkey:string; model:string; after:number} | undefined;
  if (requested) {
    const [hotkey,model,date] = requested;
    const after = Date.parse(date ?? '');
    if (requested.length !== 3 || !/^[1-9A-HJ-NP-Za-km-z]{48}$/.test(hotkey ?? '') || !model || !Number.isFinite(after) || after > Date.now())
      throw new Error('Invalid KITANI_LOAD_TEST_RETEST');
    retest = {hotkey,model,after};
  }
  let launchPin;
  const dir = process.env.KITANI_SUBNET_FINGERPRINTS ?? join(import.meta.dir, '../fingerprints');
  const pin = Bun.file(join(dir,'deepseek-launch.pin'));
  if (await pin.exists()) {
    const [launch] = await sql`SELECT started_at FROM subnet_model_launches WHERE model=${DS1214}`;
    if (launch) launchPin = {binding:(await pin.text()).trim(), start:new Date(launch.started_at).getTime(),
      fingerprint:await Bun.file(join(dir,'openuncensored_deepseek-v4.1-flash-uncensored.json')).json()};
  }
  loadTester = new LoadTester(sql, hub, referee, hardware, {launchPin, ceilings, floors, startGapMs, retest, persons: () => persons});
  loadTester.barMs = v2Bar;
  loadTester.start();
  console.info(JSON.stringify({event:'load_tests',ceilings,floors,max_groups:LOAD.maxGroups,max_streams:LOAD.maxStreams}));
}

const deps = { moderateFreeImage: moderationKey ? async (url:string,signal:AbortSignal) =>
    (await moderateFreeBatch([{type:'image_url',image_url:{url}}],signal,moderationKey))[0] : undefined, audit400:(row:Rejection,outcome:RejectionOutcome)=>rejectionAudit?.record(row,outcome), moderateFreeBatch: moderationKey ? cachedTextChecks((input,signal)=>moderateFreeBatch(input,signal,moderationKey)) : undefined, freeEligible:(hotkey:string,model:string)=>loadTester?.freeEligible(hotkey,model), paidRosters, rostersV2, hardware, minerUids, zdrPolicy, context, hub, epochs, spot, tokenizers, metrics, metricsToken: config.metricsToken, draining: false, trustProxy: config.trustProxy, defaultTier: config.defaultTier,
  limits: { handshakes: new RateLimiter(30, 30) }, supportToken:process.env.KITANI_SUPPORT_GATEWAY_TOKEN, internalKey: config.internalKey };
await startMinerBanRefresh(sql, () => hub.enforceBans());
const server = serve(deps, config.port);
// Start periodic work after the gateway can accept miners and all callbacks can read deps.
setInterval(()=>{if(!deps.draining)void hub.probeVision().catch(()=>console.warn('vision_probe_unavailable'));},5000).unref();
if (hardwareTick) setInterval(hardwareTick, 15_000).unref();
if (rostersV2) {
  const reconnectUntil = Date.now() + 90_000;
  const refresh = () => !deps.draining && rostersV2!.refresh(Date.now() < reconnectUntil).catch(e => console.error('v2_roster_refresh_failed', e.message));
  setInterval(refresh, 30_000).unref();
}

// A return to a previous coldkey must require a fresh opt-in after we observe an ownership change.
let checkingZdrOwnership = false;
async function reconcileZdrOwnership() {
  if (checkingZdrOwnership || deps.draining) return;
  checkingZdrOwnership = true;
  try {
    const disabled = await zdrPolicy.disableObsoleteBindings();
    if (disabled) console.info(JSON.stringify({ event: 'zdr_obsolete_bindings_disabled', count: disabled }));
  } catch (error) {
    console.warn('ZDR ownership reconciliation unavailable:', error instanceof Error ? error.message : 'unknown error');
  } finally {
    checkingZdrOwnership = false;
  }
}
if (!registryDisabled) {
  void reconcileZdrOwnership();
  setInterval(reconcileZdrOwnership, 60_000).unref();
}

// Graceful shutdown: stop new work, let in-flight streams finish (up to 60s), then move miners off.
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, async () => {
  if (stopping) return; stopping = true; deps.draining = true;
  console.log(`${signal}: draining`);
  const deadline = Date.now() + 60_000;
  while (hub.stats().streams > 0 && Date.now() < deadline) await Bun.sleep(250);
  hub.drain(); server.stop(true); await sql.close(); process.exit(0);
});

// Independent randomized intervals make benchmark bursts infrequent. Any normal serve/probe interrupts a trial.
if (rewards) {
  // One network-wide opportunity per quarter epoch, with jitter independent of customer traffic.
  const width = epochMs / 4;
  const schedule = () => {
    const delay = width - Date.now() % width + randomInt(Math.max(1, Math.floor(width / 3)));
    setTimeout(() => {
      if (stopping) return;
      hub.sampleGpuWork();
      schedule();
    }, delay).unref();
  };
  schedule();
  // Collect this quarter once the initial reconnect and admission wave has settled.
  const initialSlot = Math.floor(Date.now() / width);
  setTimeout(async () => {
    if (stopping || Math.floor(Date.now() / width) !== initialSlot) return;
    try {
      const [recorded] = await sql`SELECT 1 FROM subnet_capacity_rounds WHERE slot=${initialSlot}`;
      if (!recorded && !stopping) hub.sampleGpuWork();
    } catch { console.warn('reward_capacity_initial_sample_unavailable'); }
  }, 90_000).unref();
} else if (gpuWorkModel) {
  const sample = () => {
    if (stopping) return;
    hub.sampleGpuWork();
    setTimeout(sample, randomInt(10 * 60_000, 20 * 60_000)).unref();
  };
  setTimeout(sample, 60_000).unref();
}

// Named volunteer checks and automatic same-model candidate pairs.
// skip busy models and discard content. No probe creates a paid job or a failed check.
const probeKeys = (process.env.KITANI_CAPACITY_CANARY_KEYS || '').split(',').filter(Boolean);
const automaticPairs = process.env.KITANI_AUTO_PAIR_CHECKS === '1';
if (probeKeys.length || automaticPairs) {
  const volunteerModel = process.env.KITANI_CAPACITY_CANARY_MODEL;
  if (probeKeys.length && (!volunteerModel || !fingerprints.has(volunteerModel) || probeKeys.length > 5 ||
      new Set(probeKeys).size !== probeKeys.length)) throw new Error('Invalid volunteer capacity canary configuration');
  let pairChecks: PairChecks | undefined;
  let reviews: CapacityReviewQueue | undefined;
  let webhookExpected = false;
  try {
    if (automaticPairs) {
      pairChecks = new PairChecks(Date.now, new Database('/var/lib/kitani-capacity/capacity-reviews.sqlite', {create:true}));
      console.info(JSON.stringify({event:'capacity_schedule_ready'}));
    }
    const file = '/run/kitani-capacity/webhook';
    webhookExpected = !!process.env.KITANI_CAPACITY_REVIEW_WEBHOOK || existsSync(file);
    const webhook = process.env.KITANI_CAPACITY_REVIEW_WEBHOOK || (webhookExpected && readFileSync(file, 'utf8').trim());
    if (webhook && pairChecks) {
      reviews = new CapacityReviewQueue(webhook, pairChecks.db);
      console.info(JSON.stringify({event:'capacity_review_delivery_ready'}));
    }
  } catch { console.error('capacity_review_queue_unavailable'); }
  let useVolunteers = false;
  const firstMs = Number(process.env.KITANI_CAPACITY_CANARY_MAX_TTFT_MS);
  const perTokenMs = Number(process.env.KITANI_CAPACITY_CANARY_MAX_TPOT_MS);
  const hasTargets = !!(process.env.KITANI_CAPACITY_CANARY_MAX_TTFT_MS || process.env.KITANI_CAPACITY_CANARY_MAX_TPOT_MS);
  if (hasTargets && ![firstMs,perTokenMs].every(v=>Number.isFinite(v) && v > 0))
    throw new Error('Capacity canary requires both positive latency targets');
  const targets = hasTargets ? {firstMs,perTokenMs} : undefined;
  const followUp = async () => {
    if (!reviews || !pairChecks || stopping) return false;
    const checks = pairChecks;
    const ran = await reviews.followUp(async (pair,setup) => {
      const routes = await registeredCapacitySlots(() => hub.idleCapacitySlots()
        .filter(s => s.model === pair.model && pair.keys.includes(s.hotkey)), registry, registryDisabled);
      const current = checks.setupFingerprint(pair,new Map(routes.map(s => [s.hotkey,s])));
      if (!current) return skippedEssay(pair.keys,'routes_not_ready');
      if (current !== setup) return skippedEssay(pair.keys,'setup_changed');
      const tokenizer = tokenizers.get(pair.model);
      if (!tokenizer) return skippedEssay(pair.keys,'tokenizer_unavailable');
      return runEssayPair(hub,pair,tokenizer,() => stopping,undefined,'confirmed_short_checks');
    });
    if (ran) await reviews.flush();
    return ran;
  };
  let probing = false;
  const runRound = async (target?: AuditPair, signal?: AbortSignal) => {
    if (target?.profile === 'live-stream') return hub.observeStreamPair(target.keys,target.model,signal);
    if (target?.profile === 'cat-essay') {
      const tokenizer = tokenizers.get(target.model);
      return tokenizer ? runEssayPair(hub,target,tokenizer,() => stopping,signal) : {status:'tokenizer_unavailable'};
    }
    if (!target) useVolunteers = !useVolunteers;
    const automatic = !target && automaticPairs && (!probeKeys.length || !useVolunteers);
    if (automatic && !pairChecks) return;
    if (automatic && await followUp()) return;
    // Re-read chain ownership independently of the admission cache. Unavailable registry data skips a route.
    const slots = automatic ? await registeredCapacitySlots(() => hub.idleCapacitySlots(), registry, registryDisabled) : [];
    const pair = automatic ? pairChecks!.next(slots,gpuWorkModel) : undefined;
    const guarded = !!(pair || target);
    const keys = target?.keys ?? pair?.keys ?? (automatic ? [] : probeKeys);
    const model = target?.model ?? (automatic ? pair?.model : volunteerModel);
    if (!keys.length || !model) {
      if (automaticPairs) console.info(JSON.stringify({event:'pair_check_idle',
        reason:gpuWorkModel ? 'no_due_nomination_or_two_idle_routes' : 'no_due_eligible_pair', model:gpuWorkModel}));
      return;
    }
    const slotFor = (key: string) => {
      const state = hub.supportState(key);
      return state && supportsCapacityPilot(state.version) && state.serving && !state.draining ? state.models.find(m => m.id === model) : undefined;
    };
    const sampled = pair?.mode === 'sampled_inference_pair';
    const states = keys.map(key => hub.capacityObservation(key));
    const uncontended = () => !guarded || states.every(state => state?.uninterrupted());
    const depth = guarded ? Math.min(2, ...keys.map(k => (slotFor(k)?.max ?? 0) - 1))
      : Math.min(1 + randomInt(2), ...keys.map(k => slotFor(k)?.max ?? 0));
    const sampledSessions = sampled ? keys.map(k => hub.supportState(k)) : [];
    const ready = () => !stopping && uncontended() && depth > 0 && keys.every(k => {
      const slot = slotFor(k);
      return slot?.verified && !slot.holding && slot.active === 0 && slot.max >= depth + (guarded ? 1 : 0) &&
        (!guarded || hub.supportState(k)?.models.every(m => m.active === 0 && !m.holding));
    });
    if (target && !keys.every(k => hub.idleCapacitySlots().some(s => s.hotkey === k && s.model === model))) return {status:"routes_not_idle_or_ineligible"};
    if (!ready()) {
      if (target) return {status:"routes_not_ready"};
      if (sampled) console.info(JSON.stringify({event:'pair_check_idle', model, mode:pair.mode, reason:'routes_no_longer_idle'}));
      return;
    }
    if (pair?.mode === 'automatic_pair') console.info(JSON.stringify({event:'capacity_check_queued',model,match:pair.match,schedule_reason:pair.schedule_reason,hotkeys:pair.keys}));
    try {
      const comparison = await compareCapacity(keys, depth, ready, async hotkey => {
        const phrase = randomBytes(guarded ? 48 : 16).toString('hex');
        const padding = guarded ? 'Read this context before the instruction. '+randomBytes(768).toString('hex')+'\n' : '';
        const start = performance.now();
        let first: number | null = null, last = 0, firstChunk = '', text = '', finished = false;
        let streamError = false;
        try {
          const body = {model, stream: true, messages: [{role:'user',content:padding+'Reply with exactly this string: '+phrase}], max_tokens:guarded ? 192 : 96};
          if (!slotFor(hotkey)) throw new Error('capacity_session_changed');
          const stream = guarded ? hub.serveCapacityProbe(hotkey, body, AbortSignal.timeout(20_000))
            : hub.serve(hotkey, body, AbortSignal.timeout(12_000));
          for await (const chunk of stream) {
            const choice = (chunk as {choices?: {delta?: {content?: string}; finish_reason?: string}[]}).choices?.[0];
            const part = choice?.delta?.content;
            if (typeof part === 'string' && part) {
              last = performance.now() - start;
              if (first === null) { first = last; firstChunk = part; }
              if (text.length + part.length > 8192) break;
              text += part;
            }
            if (choice?.finish_reason === 'stop') finished = true;
          }
        } catch { streamError = true; finished = false; }
        const completed = finished && text.trim() === phrase;
        const tokenizer = tokenizers.get(model);
        const tokens = completed && tokenizer ? tokenizer.count(text) : null;
        const afterFirst = tokens !== null && tokenizer ? tokens - tokenizer.count(firstChunk) : 0;
        return {completed, tokens, reason:streamError ? "stream_error" : !finished ? "missing_stop" : !completed ? "response_mismatch" : !tokens ? "token_count_unavailable" : null, decode_ms_per_token:afterFirst > 0 && first !== null && last > first ? (last-first)/afterFirst : null,
          first_content_ms:first, elapsed_ms:performance.now()-start};
      }, randomInt(2) === 0, performance.now.bind(performance), targets);
      if (!uncontended()) { comparison.ratio=null; comparison.retained_rates=null; comparison.status='interrupted'; }
      if (target) return comparison;
      let outcome:string | undefined;
      if (pair) {
        const evidence = {...comparison, observed_at:new Date().toISOString(), match:pair.match, endpoints:keys.map((hotkey,i)=>({
          hotkey, owner:slots.find(s => s.hotkey === hotkey && s.model === model)?.owner ?? null,
          reported_gpu:states[i]?.reportedGpu ?? null}))};
        let reportId: string | undefined;
        outcome = pairChecks!.record(pair,evidence,rounds => {
          if (webhookExpected && !reviews) throw Error('Capacity review delivery unavailable');
          if (reviews) {
            const routes = slots.filter(s => s.model === pair.model);
            const setup = pairChecks!.setupFingerprint(pair,new Map(routes.map(s => [s.hotkey,s])));
            if (!setup) throw Error('Missing short-check setup');
            reportId = reviews.enqueue(pair,rounds,setup);
          }
          console.info(JSON.stringify({event:'capacity_review',model,hotkeys:keys,rounds}));
        });
        if (reportId) {
          console.info(JSON.stringify({event:'capacity_essay_queued',id:reportId}));
          await followUp();
        }
      }
      console.info(JSON.stringify({event:'capacity_canary', target_version:CAPACITY_PILOT_VERSION, model, targets, ...comparison, mode:pair?.mode ?? 'volunteer',
        ...(pair ? {pair:pair.keys, selection_reason:pair.reason, schedule_reason:pair.schedule_reason} : {}),
        ...(pair?.mode === 'automatic_pair' ? {outcome,match:pair.match} : {}),
        ...(pair?.mode === 'sampled_inference_pair' ? {outcome, scope:'selected_routes_this_gateway_model',
          idle_eligible_routes:pair.eligibleRoutes, tested:keys.length,
          tested_gpu_work_capable:sampledSessions.filter(s => s?.supportsGpuWork).length,
          tested_without_gpu_work_capability:sampledSessions.filter(s => s && !s.supportsGpuWork).length,
          tested_client_preemptible:sampledSessions.filter(s => s?.supportsServingProbe).length, credited:false} : {})}));
    } catch { console.warn('Capacity canary unavailable'); return {status:'probe_error'}; }
  };
  const probeRound = async (target?: AuditPair, signal?: AbortSignal) => {
    if (stopping || probing) return {status:'gateway_busy'};
    probing = true;
    try { return await runRound(target,signal); }
    finally { probing = false; }
  };
  if (automaticPairs && existsSync('/run/kitani-audit')) {
    startCapacityAudit(hotkey => hub.auditPeer(hotkey), probeRound, undefined, async (pairs,signal) =>
      stopping ? {status:'gateway_draining'} : Promise.all(pairs.map(p=>hub.observeStreamPair(p.keys,p.model,signal))));
  }
  const schedule = () => probeRound().catch(() => console.warn('capacity_schedule_unavailable'));
  if (automaticPairs) setTimeout(schedule, 75_000);
  setInterval(schedule, 900_000);
}

// Jitter so probes do not line up into a recognisable pattern.
const every = (seconds: number, fn: (hotkey: string) => Promise<void>) => setInterval(() => {
  for (const h of hub.hotkeys()) setTimeout(() => fn(h).catch(console.error), Math.random() * seconds * 500);
}, seconds * 1000);
scheduleLiveness(sql, config.livenessSeconds, epochMs, () => stopping ? [] : hub.hotkeys(), h => hub.liveness(h));
if (pilotSetting) every(300, h => hub.refreshOpenDevice(h));
every(config.verifySeconds, h => hub.reverify(h));
setInterval(() => hub.expire(), 60_000);
console.log(`kitani-subnet gateway on :${server.port} netuid=${config.netuid} tee=${config.tee} epoch_pubkey=${epochs.publicKey}`);
