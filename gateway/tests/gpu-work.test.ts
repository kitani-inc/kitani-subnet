import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { GpuWorkVerifier, GPU_WORK_DIMENSION as D, GPU_WORK_MAX_PRODUCTS, type GpuWorkOutbound, type GpuWorkResult } from '../src/gpu-work';
import vectors from './fixtures/gpu-work-v1.json';

const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const fixtureRows = [17, 2047];

// Roots and authentication paths in the fixture were computed independently with Python hashlib
// and sums of 32 full 2048x2048 CPU BLAS products. Reconstruct only the transmitted row bytes here.
function fixtureRow(product: number, row: number) {
  const vector = (side: 'A' | 'B', inner: number, index: number) => {
    const input = Buffer.alloc(8);
    new DataView(input.buffer, input.byteOffset, 8).setUint32(0, inner, false);
    new DataView(input.buffer, input.byteOffset, 8).setUint32(4, index, false);
    return createHash('shake256', { outputLength: D })
      .update(Buffer.concat([Buffer.from('kitani/gpu-work/v1/' + side), seed, input])).digest();
  };
  const output = Buffer.alloc(2 * D), totals = new Int32Array(D);
  for (let step = 0; step < 32; step++) {
    const inner = product * 32 + step, a = vector('A', inner, row);
    for (let col = 0; col < D; col++) {
      const b = vector('B', inner, col);
      let value = 0;
      for (let k = 0; k < D; k++) value += ((a[k] % 4) - 2) * ((b[k] % 4) - 2);
      totals[col] += value;
    }
  }
  for (let col = 0; col < D; col++) output.writeUInt16LE(totals[col] & 65535, 2 * col);
  return output;
}
const rowFrame = (product: number, index: number) => ({
  type: 'gpu_work_row', nonce: seed.toString('hex'), product, row: fixtureRows[index],
  data: fixtureRow(product, fixtureRows[index]).toString('base64'), path: vectors[product].paths[index],
});

function setup(fixed = false) {
  let now = 100;
  const peer = {}, frames: GpuWorkOutbound[] = [], results: GpuWorkResult[] = [];
  let done!: (result: GpuWorkResult) => void;
  const completed = new Promise<GpuWorkResult>(resolve => { done = resolve; });
  const verifier = new GpuWorkVerifier({ batch: fixed ? 32 : undefined, now: () => now,
    onResult: (_, result) => { results.push(result); done(result); } });
  let nonce = verifier.begin(peer, f => frames.push(f))!;
  if (fixed) {
    // Pin only the test's issued nonce and requested rows to the published vectors.
    nonce = seed.toString('hex');
    verifier['active'].get(peer)!.nonce = nonce;
    verifier['chooseRows'] = count => Array.from({ length: count }, () => [...fixtureRows]);
  }
  const receive = (frame: object) => verifier.receive(peer, { nonce, ...frame });
  const commit = (roots: unknown) => receive({ type: 'gpu_work_commit', roots });
  return { verifier, peer, frames, results, completed, receive, commit, nonce, advance: (ms: number) => { now += ms; } };
}

test('verifies the independent full-product roots and samples every claimed product before reporting work', async () => {
  const h = setup(true);
  expect(h.frames[0]).toMatchObject({ type: 'gpu_work_challenge', v: 1, dimension: 2048, batch: 32, work_ms: 3000, max_products: 128 });
  h.advance(3070);
  h.commit(vectors.map(v => v.root));
  expect(h.frames[1]).toMatchObject({ type: 'gpu_work_open', rows: [fixtureRows, fixtureRows] });
  const last = rowFrame(1, 1);
  for (const row of [rowFrame(0, 0), rowFrame(0, 1), rowFrame(1, 0)]) h.receive(row);
  expect(h.results).toEqual([]);
  h.advance(1000);
  h.receive(last);
  expect(await h.completed).toEqual({ nonce: h.nonce, products: 2, status: 'verified', elapsedMs: 3070, batch: 32 });
  h.receive(last);
  expect(h.results).toHaveLength(1);
}, 60_000); // CPU reconstruction of the full independent fixture on shared runners.

test('rejects out-of-order, repeated, malformed, oversized and corrupt openings, giving zero partial credit', () => {
  const row = rowFrame(0, 0);
  for (const corrupt of [
    { ...row, product: 1 }, { ...row, row: fixtureRows[1] }, { ...row, data: row.data.slice(4) },
    { ...row, data: row.data + 'a'.repeat(256 * 1024) }, { ...row, path: row.path.slice(1) },
    { ...row, path: ['0'.repeat(64), ...row.path.slice(1)] }, { ...row, extra: 'a'.repeat(256 * 1024) },
  ]) {
    const h = setup(true);
    h.commit([vectors[0].root]);
    h.receive(corrupt);
    expect(h.results[0]).toMatchObject({ status: 'invalid', products: 0 });
  }
  const h = setup(true);
  h.commit([vectors[0].root]);
  h.receive(row); h.receive(row);
  expect(h.results[0]).toMatchObject({ status: 'invalid', products: 0 });
});

test('a consistent Merkle tree still requires numerically correct row entries', async () => {
  const h = setup(true), data = Buffer.alloc(2 * D), path: string[] = [];
  let node = createHash('sha256').update(data).digest();
  for (let i = 0; i < Math.log2(D); i++) {
    path.push(node.toString('hex'));
    node = createHash('sha256').update(node).update(node).digest();
  }
  h.commit([node.toString('hex')]);
  for (const row of fixtureRows) h.receive({ type: 'gpu_work_row', product: 0, row, data: data.toString('base64'), path });
  expect(await h.completed).toMatchObject({ status: 'invalid', products: 0 });
});

test('a local verification timeout reports unavailable and releases the session', async () => {
  const h = setup(true);
  h.commit([vectors[0].root]);
  h.receive(rowFrame(0, 0)); h.receive(rowFrame(0, 1));
  expect(h.results).toBeEmpty();
  h.advance(60_000);
  h.receive({ type: 'gpu_work_row' });
  expect(await h.completed).toMatchObject({ status: 'unavailable', products: 0 });
  expect(h.verifier.begin(h.peer, () => {})).toBeString();
  h.verifier.cancel(h.peer);
});

test('one verifier uses the same bounded batch for every participant', () => {
  const h = setup();
  h.verifier.begin({}, f => h.frames.push(f));
  expect(h.frames).toMatchObject([{ batch: 48 }, { batch: 48 }]);
  expect(() => new GpuWorkVerifier({ batch: 128, onResult() {} })).toThrow();
});

test('a round is socket-bound, nonce-bound, bounded in size and timed with the gateway clock', () => {
  for (const roots of [5, ['ABC'], Array(GPU_WORK_MAX_PRODUCTS + 1).fill(vectors[0].root)]) {
    const h = setup();
    h.commit(roots);
    expect(h.results[0]).toMatchObject({ status: 'invalid', products: 0 });
  }
  const h = setup(), other = {};
  expect(h.verifier.begin(h.peer, () => {})).toBeNull();
  expect(h.verifier.begin(other, () => {})).not.toBe(h.nonce);
  expect(h.verifier.receive(other, { type: 'gpu_work_commit', nonce: h.nonce, roots: [vectors[0].root] })).toBe(true);
  expect(h.frames).toHaveLength(1);
  expect(h.receive({ type: 'pong' })).toBe(false);
  h.advance(3750); h.commit([vectors[0].root]);
  expect(h.results[0]).toMatchObject({ status: 'timeout', products: 0 });
  h.verifier.cancel(other);
  const late = setup();
  late.commit([vectors[0].root]);
  late.advance(20_000);
  late.receive({ type: 'gpu_work_row' });
  expect(late.results[0]).toMatchObject({ status: 'timeout', products: 0 });
});

test('every selected row pair is distinct and within the fixed dimension', () => {
  const h = setup();
  h.commit(Array(GPU_WORK_MAX_PRODUCTS).fill(vectors[0].root));
  const open = h.frames[1];
  if (open.type !== 'gpu_work_open') throw Error('Expected openings');
  expect(open.rows).toHaveLength(GPU_WORK_MAX_PRODUCTS);
  for (const rows of open.rows) {
    expect(new Set(rows).size).toBe(2);
    expect(rows.every(r => Number.isInteger(r) && r >= 0 && r < D)).toBe(true);
  }
  h.commit([vectors[0].root]);
  expect(h.results[0]).toMatchObject({ status: 'invalid', products: 0 });
});

test('active session bound releases on cancellation, send failure and unavailable replies', () => {
  const h = setup(), others = Array.from({ length: 31 }, () => ({}));
  for (const p of others) expect(h.verifier.begin(p, () => {})).toBeString();
  expect(h.verifier.begin({}, () => {})).toBeNull();
  h.verifier.cancel(h.peer);
  h.verifier.begin({}, () => { throw Error('socket closed'); });
  expect(h.results.map(r => r.status)).toEqual(['unavailable', 'unavailable']);
  for (const peer of others) h.verifier.cancel(peer);
  const zero = setup();
  zero.commit([]);
  expect(zero.results[0]).toMatchObject({ status: 'unavailable', products: 0 });
});
