import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skippedEssay } from '../src/essay-audit';
import { CapacityReviewQueue } from '../src/capacity-review';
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
        endpoints:pair.keys.map(hotkey=>({hotkey,owner:'test-owner',reported_gpu:null}))},rounds => { id = queue.enqueue(pair,rounds,'test-setup'); });
      expect(outcome).toBe(i === 2 ? 'capacity_review' : 'measured');
      now += 1800_000;
    }
    expect(() => queue.enqueue(pair,[],'test-setup')).toThrow();
    expect(id).not.toBe('');
    await queue.followUp(async () => skippedEssay(pair.keys,'test follow-up'));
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
