import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CustodySigner } from '../src/custody-signer.ts';
import { Lease } from '../src/lease.ts';
import { IdempotencyConflict } from '../src/signer.ts';

console.error = () => {};

function custody(t: { mock: { method: typeof import('node:test').mock.method } }, answer: (path: string, init: RequestInit) => [number, unknown]) {
  const calls: { path: string; body: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = url.replace('http://custody.test', '');
    if (path === '/auth/generate-tokens') {
      return Response.json({ data: { accessToken: 't', expiresAt: Date.now() + 30 * 60_000 } });
    }
    calls.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const [status, body] = answer(path, init);
    return Response.json(body, { status });
  });
  return { signer: new CustodySigner({ apiUrl: 'http://custody.test', apiKey: 'k', walletId: 7 }), calls };
}

test('custody: a known key returns the stored transaction with its status', async (t) => {
  const { signer, calls } = custody(t, () => [201, { contractCall: { id: 41, status: 'ERROR', errorMessage: 'no gas' } }]);
  const sub = await signer.submit({ to: '0xc0', callData: '0x01', idempotencyKey: 'k:1:0' });
  assert.deepEqual(sub, { id: '41', status: { state: 'failed', txHash: undefined, detail: 'ERROR: no gas' } });
  assert.deepEqual(calls[0], {
    path: '/contract-calls/evm',
    body: { walletId: 7, contractAddress: '0xc0', callData: '0x01', idempotencyKey: 'k:1:0' },
  });
});

test('custody: a key used for another call is an IdempotencyConflict', async (t) => {
  const { signer } = custody(t, () => [409, { message: 'Idempotency key does not match' }]);
  await assert.rejects(signer.submit({ to: '0xc0', callData: '0x01', idempotencyKey: 'k' }), IdempotencyConflict);
});

test('custody: asks for unfinished transactions of our wallet only', async (t) => {
  let list: unknown[] = [];
  const { signer, calls } = custody(t, () => [200, { message: 'vault transactions', data: list, meta: {} }]);
  assert.equal(await signer.hasUnfinished(), false);
  list = [{ id: 1, status: 'PENDING' }];
  assert.equal(await signer.hasUnfinished(), true);
  const query = new URL('http://x' + calls[0]!.path).searchParams;
  assert.equal(new URL('http://x' + calls[0]!.path).pathname, '/transactions');
  assert.equal(query.get('filters[walletId]'), '7');
  assert.equal(query.get('filters[status]'), 'notin(COMPLETED,BLOCKCHAINREJECTED,ERROR,INSUFFICIENTGASFEES,CANCELLED,REJECTED)');
});

const fast = { settleMs: 10, renewMs: 20 };
const dir = () => mkdtempSync(join(tmpdir(), 'relayer-lease-'));

test('lease: a second relayer is refused while the first one holds it', async () => {
  const d = dir();
  const path = join(d, 'relayer.lock');
  const first = await Lease.acquire(path, () => {}, fast);
  // Another process on another host, renewing it now.
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), owner: 'other', host: 'elsewhere' }));
  await assert.rejects(Lease.acquire(path, () => {}, fast), /another relayer holds/);
  await first.release();
  rmSync(d, { recursive: true });
});

test('lease: taken over when it is stale, or its holder died on this host', async () => {
  const d = dir();
  const path = join(d, 'relayer.lock');
  writeFileSync(path, JSON.stringify({ owner: 'old', host: 'elsewhere', pid: 1, renewedAt: Date.now() - 121_000 }));
  (await Lease.acquire(path, () => {}, fast)).release();
  writeFileSync(path, JSON.stringify({ owner: 'old', host: hostname(), pid: 2 ** 22 + 1, renewedAt: Date.now() }));
  const lease = await Lease.acquire(path, () => {}, fast);
  await lease.release();
  assert.throws(() => readFileSync(path), /ENOENT/, 'released');
  rmSync(d, { recursive: true });
});

test('lease: losing it is reported', async () => {
  const d = dir();
  const path = join(d, 'relayer.lock');
  let lost: Error | undefined;
  const lease = await Lease.acquire(path, (e) => (lost = e), fast);
  writeFileSync(path, JSON.stringify({ owner: 'thief', host: 'elsewhere', pid: 1, renewedAt: Date.now() }));
  for (let i = 0; i < 50 && !lost; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(lost!.message, /now held by elsewhere/);
  await lease.release();
  assert.ok(readFileSync(path, 'utf8').includes('thief'), 'not removed: it is not ours');
  rmSync(d, { recursive: true });
});
