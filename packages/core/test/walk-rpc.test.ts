import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Alerter, ChainMismatchError, JsonRpc, RpcError, RpcTransportError, walkHeaders } from '../src/index.ts';
import type { BlockRef, HeaderSource } from '../src/index.ts';
import { FakeRox } from './support/fakes.ts';

async function collect(source: HeaderSource, from: bigint, to: bigint, opts = {}): Promise<BlockRef[]> {
  const out: BlockRef[] = [];
  for await (const b of walkHeaders(source, from, to, opts)) out.push(b);
  return out;
}
const mismatchAt = (block: bigint) => (e: unknown) => e instanceof ChainMismatchError && e.block === block;

test('walk yields every block once, for any batch size', async () => {
  const rox = new FakeRox(25);
  for (const batchSize of [1, 7, 25, 100]) {
    const blocks = await collect(rox, 0n, 24n, { batchSize });
    assert.deepEqual(blocks.map((b) => b.hash), rox.blocks.map((h) => h.hash));
  }
  assert.equal((await collect(rox, 5n, 5n)).length, 1);
});

test('walk detects tampering, including across a batch boundary', async () => {
  for (const [rehash, bad] of [['none', 10n], ['block', 11n]] as const) {
    const rox = new FakeRox(25);
    rox.tamper(10, rehash);
    for (const batchSize of [1, 11, 100]) {
      await assert.rejects(collect(rox, 0n, 24n, { batchSize }), mismatchAt(bad));
    }
  }
});

test('walk checks the expected parent', async () => {
  const rox = new FakeRox(10);
  await collect(rox, 5n, 9n, { expectedParentHash: rox.blocks[4]!.hash });
  await assert.rejects(collect(rox, 5n, 9n, { expectedParentHash: rox.blocks[3]!.hash }), mismatchAt(5n));
});

test('a node that answers with the wrong block, junk or too few blocks is caught', async () => {
  const rox = new FakeRox(10);
  await assert.rejects(collect({ headers: async () => [rox.blocks[3]!] }, 4n, 4n), mismatchAt(4n));
  const junk = { ...rox.blocks[4]!, extraData: '0x1234' };
  await assert.rejects(collect({ headers: async () => [junk] }, 4n, 4n), mismatchAt(4n));
  // Missing data is not a mismatch.
  await assert.rejects(collect({ headers: async () => [] }, 4n, 4n), (e) => !(e instanceof ChainMismatchError));
});

// --- JSON-RPC client against a scripted local server ---

type Reply = { status?: number; body: (ids: number[]) => unknown };
let script: Reply[] = [];
let hits = 0;
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    hits++;
    const ids = (JSON.parse(raw) as { id: number }[]).map((r) => r.id);
    const reply = script.length > 1 ? script.shift()! : script[0]!;
    res.statusCode = reply.status ?? 200;
    const body = reply.body(ids);
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
after(() => server.close());
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/secret-api-key`;
const rpc = new JsonRpc(url, { retryDelayMs: 1, retries: 2 });
const play = (...s: Reply[]) => ((script = s), (hits = 0));
const ok: Reply = { body: (ids) => ids.map((id) => ({ id, result: '0x539' })) };

test('rpc retries rate limits and server errors, then succeeds', async () => {
  play({ status: 503, body: () => 'busy' }, { body: () => ({ error: { code: -32016, message: 'over rate limit' } }) }, ok);
  assert.equal(await rpc.chainId(), 1337n);
  assert.equal(hits, 3);
});

test('rpc gives up after its retries and never leaks the URL path', async () => {
  play({ status: 500, body: () => 'boom' });
  await assert.rejects(rpc.chainId(), (e: Error) => e instanceof RpcTransportError && !e.message.includes('secret'));
  assert.equal(hits, 3);
});

test('rpc does not retry real errors, and reports a whole-batch error object', async () => {
  play({ body: () => ({ error: { code: -32600, message: 'batch too large' } }) });
  await assert.rejects(rpc.chainId(), (e: Error) => e instanceof RpcError && /batch too large/.test(e.message));
  assert.equal(hits, 1);
});

test('rpc matches out-of-order batch replies by id', async () => {
  play({ body: (ids) => ids.map((id, i) => ({ id, result: i })).reverse() });
  assert.deepEqual(await rpc.batch([{ method: 'a', params: [] }, { method: 'b', params: [] }]), [0, 1]);
});

test('alerts repeat only after the interval, or once cleared', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  let now = 0;
  const alerter = new Alerter('test', { repeatMs: 100, now: () => now });
  await alerter.raise('k', 'high', 'm');
  await alerter.raise('k', 'high', 'm');
  assert.equal(log.mock.callCount(), 1);
  now = 100;
  await alerter.raise('k', 'high', 'm');
  assert.equal(log.mock.callCount(), 2);
  alerter.clear('k');
  await alerter.raise('k', 'high', 'm');
  assert.equal(log.mock.callCount(), 3);
});
