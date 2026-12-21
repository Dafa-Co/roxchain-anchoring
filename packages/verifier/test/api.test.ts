import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApi } from '../src/api.ts';
import type { ApiOptions } from '../src/api.ts';
import { FakeAnchors, FakeRox } from '../../core/test/support/fakes.ts';

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

/** 40 blocks; anchors at 10 and 20 are final, 30 is pending, 31+ is not anchored. */
async function setup(opts: Partial<ApiOptions> = {}) {
  const rox = new FakeRox(40);
  const anchors = new FakeAnchors(rox.blocks[0]!.hash);
  anchors.anchorTo(rox, 10);
  anchors.anchorTo(rox, 20);
  anchors.anchorTo(rox, 30, false);
  const logged: string[] = [];
  const server = createApi({ rox, anchors, batchSize: 4 }, { contract: '0xC0', cacheMs: 0, log: (m) => logged.push(m), ...opts });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string, init?: RequestInit) => {
    const res = await fetch(base + path, init);
    return { code: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  return { rox, anchors, get, logged, base };
}

test('one block: every status', async () => {
  const { get, rox } = await setup();
  const hash = rox.blocks[5]!.hash;
  let r = await get(`/v1/blocks/5?hash=${hash}`);
  assert.deepEqual([r.code, r.body.status, r.body.verified, r.body.blockHash, r.body.anchor.blockNumber], [200, 'VERIFIED', true, hash, 10]);
  r = await get(`/v1/blocks/5?hash=0x${'1'.repeat(64)}`);
  assert.deepEqual([r.code, r.body.status, r.body.verified], [200, 'WRONG_HASH', false]);
  r = await get('/v1/blocks/25');
  assert.deepEqual([r.body.status, r.body.verified], ['PENDING', false]);
  r = await get('/v1/blocks/35');
  assert.deepEqual([r.body.status, r.body.verified, r.body.lastAnchoredBlock], ['NOT_YET_ANCHORED', false, 30]);
});

test('a range, and a changed chain', async () => {
  const { get, rox } = await setup();
  assert.equal((await get('/v1/range?from=3&to=20')).body.status, 'VERIFIED');
  rox.tamper(7, 'chain');
  const r = await get('/v1/range?from=2&to=15');
  assert.deepEqual([r.code, r.body.status, r.body.verified], [200, 'MISMATCH', false]);
  assert.ok(r.body.mismatch.reason);
});

test('verified answers are reused, pending ones are not', async () => {
  const { get, rox, anchors } = await setup();
  await get('/v1/blocks/5');
  const read = rox.requested;
  assert.equal((await get('/v1/blocks/5')).body.status, 'VERIFIED');
  assert.equal(rox.requested, read);
  assert.equal((await get('/v1/blocks/25')).body.status, 'PENDING');
  anchors.finalCount = 3;
  assert.equal((await get('/v1/blocks/25')).body.status, 'VERIFIED');
});

test('bad input', async () => {
  const { get } = await setup();
  for (const path of ['/v1/blocks/abc', '/v1/blocks/-1', '/v1/blocks/0x10', '/v1/blocks/99999999999999999', '/v1/blocks/5?hash=0x12', '/v1/range?from=5', '/v1/range?from=5&to=4', '/v1/anchors?limit=0', '/v1/anchors?limit=101']) {
    const r = await get(path);
    assert.deepEqual([r.code, r.body.error], [400, 'BAD_REQUEST'], path);
  }
  assert.equal((await get('/nope')).code, 404);
  assert.equal((await get('/v1/status', { method: 'POST' })).code, 405);
});

test('work per request and at once is limited', async () => {
  const { get, rox } = await setup({ maxHeaders: 6, maxConcurrent: 1 });
  assert.equal((await get('/v1/range?from=1&to=9')).body.error, 'TOO_MANY_BLOCKS');
  assert.equal((await get('/v1/blocks/1')).body.error, 'TOO_MANY_BLOCKS', 'the anchor is 9 blocks away');
  assert.equal((await get('/v1/blocks/5')).body.status, 'VERIFIED');

  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const headers = rox.headers.bind(rox);
  rox.headers = async (a, b) => (await gate, headers(a, b));
  const slow = [get('/v1/blocks/8'), get('/v1/blocks/8')]; // the same check runs once
  await new Promise((r) => setTimeout(r, 50));
  const busy = await get('/v1/blocks/9');
  assert.deepEqual([busy.code, busy.body.error, busy.headers.get('retry-after')], [503, 'BUSY', '5']);
  release();
  for (const r of await Promise.all(slow)) assert.equal(r.body.status, 'VERIFIED');
  assert.equal((await get('/v1/blocks/9')).body.status, 'VERIFIED', 'the slot is free again');
});

test('a node failure is an error, never a verdict, and its detail stays private', async () => {
  const { get, rox, logged } = await setup();
  rox.headers = async () => {
    throw new Error('RPC secret-host.example failed');
  };
  const r = await get('/v1/blocks/5');
  assert.deepEqual([r.code, r.body.error, r.body.status], [502, 'COULD_NOT_CHECK', undefined]);
  assert.ok(!JSON.stringify(r.body).includes('secret-host'));
  assert.ok(logged[0]!.includes('secret-host'));
});

test('status and anchors', async () => {
  const { get } = await setup();
  const s = await get('/v1/status');
  assert.deepEqual([s.body.anchors, s.body.lastAnchoredBlock, s.body.lastFinalBlock, s.body.contract], [3, 30, 20, '0xC0']);
  const a = await get('/v1/anchors?limit=2');
  assert.deepEqual(a.body.anchors.map((x: any) => [x.seq, x.final]), [[2, false], [1, true]]);
  assert.equal((await get('/health')).body.ok, true);
});

test('browsers may not call it unless a website is allowed', async () => {
  const { get, base } = await setup();
  const origin = { headers: { origin: 'https://site.example' } };
  const r = await get('/v1/status', origin);
  assert.equal(r.code, 200, 'servers are not affected');
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal((await fetch(`${base}/v1/status`, { method: 'OPTIONS', ...origin })).status, 405);
});

test('allowed websites, and every website with *', async () => {
  const { get, base } = await setup({ corsOrigins: ['https://explorer.example'] });
  const allowed = await get('/v1/status', { headers: { origin: 'https://explorer.example' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://explorer.example');
  assert.equal(allowed.headers.get('vary'), 'origin');
  const other = await get('/v1/status', { headers: { origin: 'https://other.example' } });
  assert.deepEqual([other.code, other.headers.get('access-control-allow-origin')], [200, null]);
  const preflight = await fetch(`${base}/v1/status`, { method: 'OPTIONS', headers: { origin: 'https://explorer.example' } });
  assert.deepEqual([preflight.status, preflight.headers.get('access-control-allow-methods')], [204, 'GET']);
  assert.equal((await fetch(`${base}/v1/status`, { method: 'OPTIONS', headers: { origin: 'https://other.example' } })).status, 405);

  const any = await setup({ corsOrigins: ['*'] });
  assert.equal((await any.get('/v1/status', { headers: { origin: 'https://anyone.example' } })).headers.get('access-control-allow-origin'), '*');
});
