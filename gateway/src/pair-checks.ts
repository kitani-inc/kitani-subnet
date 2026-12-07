import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { Database } from 'bun:sqlite';

import type { compareCapacity } from './capacity-canary';

type Match = 'same_address_and_owner' | 'same_address' | 'same_owner' | 'previous_nomination' | 'rotating_sample';
export interface PairCandidate { model: string; keys: [string, string]; match?: Match }
export type CapacitySlot = {peer: string; owner?: string; model: string; hotkey: string; gpu?: string; slots?: number};
export type RoundEvidence = Awaited<ReturnType<typeof compareCapacity>> & {
  observed_at: string;
  match?: Match;
  endpoints: {hotkey: string; owner: string | null; reported_gpu: string | null}[];
};
export const reviewCriteria = {
  consecutive_rounds: 3,
  min_spacing_minutes: 30,
  aggregate_retained_below: 0.70,
  each_endpoint_retained_below: 0.80,
  max_solo_fastest_to_slowest: 1.25,
};
type Reason = 'new_pair' | 'setup_changed' | 'confirmation' | 'retry' | 'periodic' | 'rotation';
type Selection = PairCandidate & {schedule_reason: Reason} & (
  {mode: 'automatic_pair'; reason: 'capacity_check_queued'} |
  {mode: 'sampled_inference_pair'; reason: 'idle_route_rotation'; eligibleRoutes: number}
);

function matchFor(a: CapacitySlot, b: CapacitySlot): Match | undefined {
  const address = a.peer && a.peer !== 'unknown' && a.peer === b.peer;
  const owner = a.owner && a.owner !== 'unknown' && a.owner === b.owner;
  if (address) return owner ? 'same_address_and_owner' : 'same_address';
  if (owner) return 'same_owner';
}

// Pool only distinct hotkeys serving the same verified model. Addresses stay inside the gateway.
export function candidatePairs(slots: CapacitySlot[], day = Math.floor(Date.now() / 86_400_000)): PairCandidate[] {
  const groups = new Map<string, Map<string, CapacitySlot>>();
  for (const slot of slots) {
    for (const [kind, value] of [['address', slot.peer], ['owner', slot.owner]]) {
      if (!value || value === 'unknown') continue;
      const id = JSON.stringify([slot.model, kind, value]);
      const group = groups.get(id) ?? new Map<string, CapacitySlot>();
      group.set(slot.hotkey, slot);
      groups.set(id, group);
    }
  }

  const pairs = new Map<string, PairCandidate>();
  for (const group of groups.values()) {
    const members = [...group.values()].sort((a, b) => a.hotkey.localeCompare(b.hotkey));
    for (const [index, a] of members.entries()) {
      // Rotate neighbours daily on large shared networks to bound candidate generation.
      const neighbours = members.length <= 8 ? members.slice(index + 1) :
        [members[(index + 1 + day % (members.length - 1)) % members.length]];
      for (const b of neighbours) {
        const keys: [string, string] = a.hotkey < b.hotkey ? [a.hotkey, b.hotkey] : [b.hotkey, a.hotkey];
        const match = matchFor(a, b)!;
        pairs.set(JSON.stringify([a.model, ...keys]), {model: a.model, keys, match});
      }
    }
  }
  return [...pairs.values()];
}

const HOUR = 3_600_000;
const FOLLOW_UP = reviewCriteria.min_spacing_minutes * 60_000;
const ENDPOINT_REST = 6 * HOUR;
const PERIODIC = 72 * HOUR;
const RETENTION = 30 * 24 * HOUR;

type History = {id: string; setup: string; at: number; due: number; state: string; reported: number};
const pairId = (p: PairCandidate) => JSON.stringify([p.model, ...p.keys]);

export class PairChecks {
  private readonly salt: string;

  constructor(private now = Date.now, readonly db = new Database(':memory:')) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedule_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS capacity_pairs (
        id TEXT PRIMARY KEY, setup TEXT NOT NULL, at INTEGER NOT NULL, due INTEGER NOT NULL,
        state TEXT NOT NULL, reported INTEGER NOT NULL DEFAULT 0, rounds TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS capacity_endpoints (hotkey TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
    db.query("INSERT OR IGNORE INTO schedule_meta VALUES ('salt',?)").run(randomBytes(32).toString('hex'));
    this.salt = db.query<{value:string},[]>("SELECT value FROM schedule_meta WHERE key='salt'").get()!.value;
  }

  setupFingerprint(pair: PairCandidate, slots: ReadonlyMap<string,CapacitySlot>) {
    const [a,b] = pair.keys.map(k => slots.get(k));
    if (a?.model !== pair.model || b?.model !== pair.model) return undefined;
    const config = [a,b].map(s => [s.hotkey,s.peer,s.owner ?? null,s.gpu ?? null,s.slots ?? null]);
    return createHmac('sha256',this.salt).update(JSON.stringify(config)).digest('hex');
  }

  next(slots: CapacitySlot[], sampleModel?: string): Selection | undefined {
    const now = this.now();
    this.db.query('DELETE FROM capacity_pairs WHERE at < ?').run(now - RETENTION);
    this.db.query('DELETE FROM capacity_endpoints WHERE at < ?').run(now - RETENTION);
    const history = new Map(this.db.query<History,[]>('SELECT id,setup,at,due,state,reported FROM capacity_pairs')
      .all().map(row => [row.id,row]));
    const tested = new Map(this.db.query<{hotkey:string;at:number},[]>('SELECT hotkey,at FROM capacity_endpoints')
      .all().map(row => [row.hotkey,row.at]));
    const models = new Map<string,Map<string,CapacitySlot>>();
    for (const slot of slots) {
      const routes = models.get(slot.model) ?? new Map<string,CapacitySlot>();
      routes.set(slot.hotkey,slot);
      models.set(slot.model,routes);
    }
    const nominated = new Map(candidatePairs(slots, Math.floor(now / (24 * HOUR))).map(p => [pairId(p),p]));
    // Keep an already nominated pair eligible even if a changed address or owner removes its original hint.
    for (const h of history.values()) {
      if (h.state === 'sample' || nominated.has(h.id)) continue;
      const [model,a,b] = JSON.parse(h.id) as [string,string,string];
      const left = models.get(model)?.get(a), right = models.get(model)?.get(b);
      if (left && right) nominated.set(h.id, {model,keys:[a,b],match:matchFor(left,right) ?? 'previous_nomination'});
    }
    const lastUse = (key: string) => tested.get(key) ?? -Infinity;
    // Give a different operator or address first choice when otherwise equally eligible.
    const groupIds = (s: CapacitySlot) => [
      ['address',s.peer],['owner',s.owner],
    ].filter(([,value]) => value && value !== 'unknown').map(([kind,value]) =>
      'group:' + createHmac('sha256',this.salt).update(JSON.stringify([kind,value])).digest('hex'));
    const groups = new Map(slots.map(s => [s.hotkey,groupIds(s)]));
    const groupUse = (key: string) => Math.max(-Infinity,...(groups.get(key) ?? []).map(lastUse));
    const due = [];
    for (const [id,pair] of nominated) {
      const h = history.get(id);
      const setup = this.setupFingerprint(pair,models.get(pair.model)!)!;
      if (h && h.state !== 'changed' && (h.setup !== setup || h.state === 'sample')) {
        // Latch a detected change even when the endpoints are still cooling down or another pair is selected.
        this.db.query("UPDATE capacity_pairs SET state='changed', rounds='[]', reported=0 WHERE id=?").run(id);
        h.state = 'changed';
      }
      const changed = h?.state === 'changed';
      if (h && !changed && now < h.due) continue;
      const reason: Reason = changed ? 'setup_changed' : !h ? 'new_pair' :
        h.state === 'confirmation' ? 'confirmation' : (h.state === 'retry' || h.state === 'running') ? 'retry' : 'periodic';
      const last = Math.max(...pair.keys.map(lastUse));
      const urgent = reason === 'setup_changed' || reason === 'confirmation';
      if (now - last < (urgent ? FOLLOW_UP : ENDPOINT_REST)) continue;
      due.push({id,pair,reason,last,urgent,groupLast:Math.max(...pair.keys.map(groupUse)),
        overdue:!!h && now - h.due >= 24*HOUR, at:h?.at ?? -Infinity});
    }
    // Rotate between eligible endpoints; confirming an earlier slowdown takes precedence.
    due.sort((a,b) => Number(b.overdue) - Number(a.overdue) || Number(b.urgent) - Number(a.urgent) ||
      a.groupLast - b.groupLast || a.last - b.last || a.at - b.at || a.id.localeCompare(b.id));
    const nominee = due[0];
    const sampleNext = this.db.query("SELECT 1 FROM schedule_meta WHERE key='sample_next' AND value='1'").get();
    let selected: Selection | undefined;
    if (sampleModel && (!nominee || sampleNext) && !nominee?.urgent) {
      const routes = [...(models.get(sampleModel)?.keys() ?? [])];
      const rested = routes.filter(key => now - lastUse(key) >= ENDPOINT_REST);
      // Shuffle ties, then give endpoints with the oldest observation first choice.
      for (let i = rested.length - 1; i > 0; i--) {
        const j = randomInt(i+1);
        [rested[i],rested[j]] = [rested[j],rested[i]];
      }
      rested.sort((a,b) => groupUse(a) - groupUse(b) || lastUse(a) - lastUse(b));
      for (const a of rested.slice(0,8)) {
        const b = rested.find(b => {
          if (a === b) return false;
          const id = JSON.stringify([sampleModel,...[a,b].sort()]);
          // A random sample must never bypass a pair's cooldown or its nomination workflow.
          return !nominated.has(id) && now >= (history.get(id)?.due ?? 0) &&
            !matchFor(models.get(sampleModel)!.get(a)!, models.get(sampleModel)!.get(b)!);
        });
        if (b) {
          selected = {model:sampleModel,keys:a<b?[a,b]:[b,a],match:'rotating_sample',mode:'sampled_inference_pair',
            reason:'idle_route_rotation',schedule_reason:'rotation',eligibleRoutes:routes.length};
          break;
        }
      }
    }
    if (!selected && nominee) selected = {...nominee.pair,mode:'automatic_pair',reason:'capacity_check_queued',schedule_reason:nominee.reason};
    if (!selected) return;
    const p = selected, sampled = p.mode === 'sampled_inference_pair';
    // Reserve before dispatch. A restart mid-round leaves a bounded retry delay.
    this.db.transaction(() => {
      const id = pairId(p), setup = this.setupFingerprint(p,models.get(p.model)!)!;
      const prior = history.get(id);
      const keep = prior && prior.setup === setup && prior.state !== 'sample' && !sampled && now - prior.at < 24*HOUR;
      this.db.query(`INSERT INTO capacity_pairs(id,setup,at,due,state) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET setup=excluded.setup,at=excluded.at,due=excluded.due,state=excluded.state,
          rounds=CASE WHEN ? THEN rounds ELSE '[]' END, reported=CASE WHEN ? THEN reported ELSE 0 END`)
        .run(id,setup,now,now+(sampled ? PERIODIC : ENDPOINT_REST),sampled ? 'sample' : 'running',
          Number(!!keep),Number(!!prior && prior.setup===setup && !sampled));
      for (const key of new Set(p.keys.flatMap(key => [key,...(groups.get(key) ?? [])])))
        this.db.query('INSERT OR REPLACE INTO capacity_endpoints VALUES(?,?)').run(key,now);
      this.db.query("INSERT OR REPLACE INTO schedule_meta VALUES('sample_next',?)").run(sampled?'0':'1');
    })();
    return p;
  }

  record(p: PairCandidate, round: RoundEvidence, onReview?: (rounds: RoundEvidence[]) => void) {
    const id = pairId(p);
    return this.db.transaction(() => {
      const h = this.db.query<{at:number; rounds:string; reported:number;state:string},[string]>(
        'SELECT at,rounds,reported,state FROM capacity_pairs WHERE id=?').get(id);
      if (!h || (h.state !== 'running' && h.state !== 'sample')) return 'inconclusive';
      let rounds: RoundEvidence[] = JSON.parse(h.rounds);
      let reported = !!h.reported;
      const sampled = h.state === 'sample';
      let state = sampled ? 'sample' : 'periodic', delay = PERIODIC, outcome = 'measured';
      const {ratio,retained_rates:retained} = round;
      if (round.status !== 'measured' || ratio === null || !Number.isFinite(ratio) || ratio <= 0 ||
          retained?.length !== 2 || retained.some(r => !Number.isFinite(r) || r <= 0)) {
        rounds = [];
        state = sampled ? 'sample' : 'retry'; delay = ENDPOINT_REST; outcome = 'inconclusive';
      } else if (ratio >= reviewCriteria.aggregate_retained_below || retained.some(r => r >= reviewCriteria.each_endpoint_retained_below)) {
        rounds = []; reported = false;
        if (ratio < reviewCriteria.aggregate_retained_below) outcome = 'unconfirmed_pair_contention';
      } else if (reported) {
        outcome = 'already_in_review';
      } else {
        const previous = rounds.at(-1);
        if (previous && (round.streams_per_key !== previous.streams_per_key ||
            JSON.stringify(previous.endpoints) !== JSON.stringify(round.endpoints))) rounds = [];
        rounds = [...rounds,round].slice(-reviewCriteria.consecutive_rounds);
        state = 'confirmation'; delay = FOLLOW_UP;
        if (rounds.length === reviewCriteria.consecutive_rounds) {
          const stable = p.keys.every(key => {
            const rates = rounds.map(r => r.runs.find(run => run.phase === 'solo' &&
              run.samples[0]?.hotkey === key)?.output_tokens_per_wall_second ?? 0);
            return rates.every(rate => Number.isFinite(rate) && rate > 0) &&
              Math.max(...rates) / Math.min(...rates) <= reviewCriteria.max_solo_fastest_to_slowest;
          });
          if (stable) {
            onReview?.(rounds);
            reported = true; state = 'periodic'; delay = PERIODIC; outcome = 'capacity_review';
          } else {
            state = 'retry'; delay = ENDPOINT_REST; outcome = 'unstable_solo_baseline';
          }
        }
      }
      this.db.query('UPDATE capacity_pairs SET due=?,state=?,rounds=?,reported=? WHERE id=?')
        .run(h.at+delay,state,JSON.stringify(rounds),Number(reported),id);
      return outcome;
    })();
  }
}

// The registry already maintains a local metagraph cache. Bound both fan-out and the time spent on one scheduling pass.
export async function registeredCapacitySlots(getSlots: () => CapacitySlot[],
  lookup: (key:string, signal:AbortSignal) => Promise<boolean | {owner:string}>, registryDisabled = false) {
  if (registryDisabled) return getSlots();
  const keys = new Set(getSlots().map(s => s.hotkey));
  const pending = keys.values();
  const owners = new Map<string,string>();
  const signal = AbortSignal.timeout(8_000);
  async function refresh() {
    for (const key of pending) {
      if (signal.aborted) return;
      const registration = await lookup(key,signal);
      if (registration && typeof registration === 'object' && registration.owner) owners.set(key,registration.owner);
    }
  }
  await Promise.all(Array.from({length:Math.min(keys.size,4)}, refresh));
  return getSlots().filter(s => owners.has(s.hotkey)).map(s => ({...s,owner:owners.get(s.hotkey)!}));
}
