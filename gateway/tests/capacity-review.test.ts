import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapacityReviewQueue } from '../src/capacity-review';
import { skippedEssay } from '../src/essay-audit';
import { compareCapacity } from '../src/capacity-canary';
import { PairChecks, type PairCandidate } from '../src/pair-checks';

test('a real comparison reaches the private outbox, survives restart, and retries the same evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capacity-review-test-'));
  const url = 'https://discord.com/api/webhooks/123/synthetic';
  const pair: PairCandidate = {keys:['a','b'], model:'m', match:'same_owner'};
  let now = 0, id = '';
  const dbFile = join(dir,'capacity-reviews.sqlite');
  const checks = new PairChecks(() => now,new Database(dbFile,{create:true}));
  const ids: string[] = [];
  const post = async (url: URL | RequestInfo, options?: RequestInit) => {
    expect(String(url)).toBe('https://discord.com/api/webhooks/123/synthetic?wait=true');
    const form = options!.body as FormData;
    expect(JSON.parse(String(form.get('payload_json'))).allowed_mentions.parse).toEqual([]);
    const file = form.get('files[0]') as File;
    const evidence = JSON.parse(await file.text());
    expect(evidence.model).toBe('m');
    expect(evidence.essay.reverse.status).toBe('insufficient_overlap_or_recovery');
    expect(evidence.essay.forward.during.tps).toBe(35);
    expect(JSON.parse(String(form.get('payload_json'))).content).toContain('70.0 / 35.0 / 68.0 output tok/s');
    expect(evidence.rounds.map((r: any) => r.ratio)).toEqual([0.5,0.5,0.5]);
    expect(evidence.rounds[0].runs[2].samples).toHaveLength(2);
    ids.push(evidence.id);
    return new Response(null, {status:ids.length === 1 ? 429 : 200, headers:{'retry-after':'1'}});
  };
  let queue = new CapacityReviewQueue(url, checks.db, post as typeof fetch);
  try {
    for (let i = 0; i < 3; i++) {
      checks.next(pair.keys.map(hotkey=>({hotkey, model:'m',peer:hotkey,owner:'test-owner'})));
      const clock = [0,100,100,200,200,400];
      let n=0;
      const timed = await compareCapacity(pair.keys,1,()=>true,async () => ({
        completed:true,tokens:10,first_content_ms:5,elapsed_ms:++n > 2 ? 200 : 100,
      }),false,()=>clock.shift()!);
      const outcome = checks.record(pair, {...timed, observed_at:new Date(now).toISOString(), match:pair.match,
        endpoints:pair.keys.map(hotkey=>({hotkey,owner:'test-owner',reported_gpu:null}))},rounds => { id = queue.enqueue(pair,rounds,"fixture-setup"); });
      expect(outcome).toBe(i === 2 ? 'capacity_review' : 'measured');
      now += 1800_000;
    }
    expect(() => queue.enqueue(pair,[],"fixture-setup")).toThrow();
    expect(id).not.toBe('');
    await queue.flush();
    expect(ids).toBeEmpty();
    queue.close();
    queue = new CapacityReviewQueue(url,dir,post as typeof fetch);
    await queue.followUp(async (p,setup) => {
      expect(setup).toBe('fixture-setup');
      expect(p.keys).toEqual(pair.keys);
      const essay = skippedEssay(p.keys,'insufficient_overlap_or_recovery');
      essay.forward = {...essay.forward,status:'measured',streams:2,
        before:{tokens:70,ms:1000,tps:70},during:{tokens:35,ms:1000,tps:35},after:{tokens:68,ms:1000,tps:68}};
      return essay;
    });
    expect(await queue.followUp(async () => {throw Error('must not repeat');})).toBe(false);
    await queue.flush();
    queue.close();
    queue = new CapacityReviewQueue(url,dir,post as typeof fetch);
    await queue.flush();
    expect(ids).toEqual([id]);
    const db = new Database(join(dir,'capacity-reviews.sqlite'));
    db.run('UPDATE pending SET retry_at=0');
    db.close();
    await queue.flush();
    await queue.flush();
    expect(ids).toEqual([id,id]);
  } finally {
    queue.close();
    checks.db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('webhook delivery rejects non-Discord origins', () => {
  expect(() => new CapacityReviewQueue('https://example.com/api/webhooks/123/test','/missing')).toThrow();
});

test('an unavailable pair gets a bounded retry and an inconclusive report; recovery never mixes setups', async () => {
  const db = new Database(':memory:');
  const queue = new CapacityReviewQueue('https://discord.com/api/webhooks/123/synthetic',db);
  const p:PairCandidate = {model:'m',keys:['a','b']};
  const rounds = Array(3).fill({ratio:0.5});
  try {
    const id = queue.enqueue(p,rounds,'old-setup');
    const now = Date.now();
    let runs = 0;
    const unavailable = async () => {runs++; return skippedEssay(p.keys,'routes_not_ready');};
    await queue.followUp(unavailable,now);
    expect(await queue.followUp(unavailable,now+899_999)).toBe(false);
    await queue.followUp(unavailable,now+900_000);
    expect(runs).toBe(2);
    const report = (id:string) => JSON.parse(db.query<{evidence:string},[string]>('SELECT evidence FROM pending WHERE id=?').get(id)!.evidence);
    expect(report(id).essay.forward).toMatchObject({status:'routes_not_ready',streams:0});
    const changed = queue.enqueue(p,rounds,'old-setup');
    await queue.followUp(async () => skippedEssay(p.keys,'setup_changed'));
    expect(report(changed).essay.reverse.status).toBe('setup_changed');
    const stale = queue.enqueue(p,rounds,'old-setup');
    await queue.followUp(unavailable,Date.now()+2*3600_000);
    expect(report(stale).essay.forward.status).toBe('follow_up_expired_or_interrupted');
    expect(runs).toBe(2);
  } finally {queue.close(); db.close();}
});
