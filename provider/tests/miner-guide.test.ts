import {test, expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createApp, type Deps} from '../src/app';

const HK = '5DPCvkLnqh3P9sAf7uRKtXjEuCGq83b9CuEzUMHz31dTiYND';
const app = (gateway: Deps['gateway']) => createApp({gateway,baseUrl:'https://provider.test'} as Deps);
const get = (a: ReturnType<typeof createApp>, path: string) => a.fetch(new Request('https://provider.test' + path));

test('the portal serves the same miner guide as subnet.kitani.ai', () => {
  const here = readFileSync(join(import.meta.dir, '../public/miner-guide.js'), 'utf8');
  const site = readFileSync(join(import.meta.dir, '../../deploy/site/miner-guide.js'), 'utf8');
  expect(here).toBe(site);
});

test('forwards only fixed public gateway paths', async () => {
  const seen: string[] = [];
  const a = app(async path => { seen.push(path); return {ok: true}; });
  for (const p of ['/api/subnet/leaderboard', '/api/subnet/economics', '/api/subnet/capacity', `/api/subnet/capacity?hotkey=${HK}`, `/api/subnet/hardware/${HK}`])
    expect((await get(a, p)).status).toBe(200);
  expect(seen).toEqual(['/v1/subnet/leaderboard', '/v1/subnet/economics', '/v1/subnet/leaderboard?view=capacity',
    `/v1/subnet/leaderboard?view=capacity&hotkey=${HK}`, `/v1/subnet/hardware/${HK}`]);
  expect((await get(a, '/api/subnet/hardware/checker')).status).toBe(404);
  expect((await get(a, '/api/subnet/../../internal/v1/models')).status).toBe(404);
  expect((await get(a, '/api/subnet/capacity?hotkey=x%26view%3Ddemand')).status).toBe(400);
  expect(seen.length).toBe(5);
});

test('reports unavailable when the gateway is down', async () => {
  expect((await get(app(async () => { throw Error('offline'); }), '/api/subnet/leaderboard')).status).toBe(503);
});
