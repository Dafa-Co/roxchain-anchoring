import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from 'ethers';
import { ChainAuditor, WrongNetworkError, verifyRange } from '../src/index.ts';
import { FakeAnchors, FakeRox } from '../../core/test/support/fakes.ts';

/** 40 blocks; anchors at 10 and 20 are final, 30 is pending, 31+ is not anchored. */
function setup() {
  const rox = new FakeRox(40);
  const anchors = new FakeAnchors(rox.blocks[0]!.hash);
  anchors.anchorTo(rox, 10);
  anchors.anchorTo(rox, 20);
  anchors.anchorTo(rox, 30, false);
  return { rox, anchors, ctx: { rox, anchors, batchSize: 4 } };
}

test('single blocks: verified, pending, not yet anchored', async () => {
  const { ctx, rox } = setup();
  const cases = [
    [0n, 'VERIFIED'], [1n, 'VERIFIED'], [10n, 'VERIFIED'], [11n, 'VERIFIED'], [20n, 'VERIFIED'],
    [21n, 'PENDING'], [30n, 'PENDING'], [31n, 'NOT_YET_ANCHORED'], [9999n, 'NOT_YET_ANCHORED'],
  ] as const;
  for (const [n, status] of cases) {
    const r = await verifyRange(ctx, n, n);
    assert.equal(r.status, status, `block ${n}`);
    if (status !== 'NOT_YET_ANCHORED') assert.equal(r.blockHash, rox.blocks[Number(n)]!.hash);
  }
});

test('a single block only walks to its covering anchor', async () => {
  const { ctx } = setup();
  const r = await verifyRange(ctx, 13n, 13n);
  assert.equal(r.headersChecked, 8n);
  assert.equal(r.anchor!.seq, 1n);
});

test('ranges across several anchors', async () => {
  const { ctx } = setup();
  assert.equal((await verifyRange(ctx, 0n, 20n)).status, 'VERIFIED');
  assert.equal((await verifyRange(ctx, 5n, 25n)).status, 'PENDING');
  await assert.rejects(verifyRange(ctx, 5n, 4n), RangeError);
});

test('a hash from elsewhere is compared', async () => {
  const { ctx, rox } = setup();
  assert.equal((await verifyRange(ctx, 5n, 5n, rox.blocks[5]!.hash.toUpperCase().replace('0X', '0x'))).status, 'VERIFIED');
  assert.equal((await verifyRange(ctx, 5n, 5n, rox.blocks[6]!.hash)).status, 'WRONG_HASH');
  rox.tamper(8, 'none'); // a broken chain outranks a wrong hash
  assert.equal((await verifyRange(ctx, 5n, 5n, rox.blocks[6]!.hash)).status, 'MISMATCH');
});

test('tampering is found, even when every later block is re-hashed', async () => {
  for (const [rehash, block] of [['none', 5n], ['block', 6n], ['chain', 10n]] as const) {
    const { ctx, rox } = setup();
    rox.tamper(5, rehash);
    const r = await verifyRange(ctx, 5n, 5n);
    assert.equal(r.status, 'MISMATCH');
    assert.equal(r.mismatch!.block, block);
  }
});

test('a range also checks the anchors it passes', async () => {
  const { ctx, anchors } = setup();
  anchors.list[0]!.blockHash = keccak256('0x01');
  assert.equal((await verifyRange(ctx, 15n, 15n)).status, 'VERIFIED');
  assert.equal((await verifyRange(ctx, 5n, 15n)).status, 'MISMATCH');
});

test('failing to get data is an error, never a verdict', async () => {
  const { ctx, rox, anchors } = setup();
  rox.down = true;
  await assert.rejects(verifyRange(ctx, 5n, 5n), /RPC down/);
  rox.down = false;
  rox.chain = 1n;
  await assert.rejects(verifyRange(ctx, 5n, 5n), WrongNetworkError);
  rox.chain = 1337n;
  anchors.deployed = false;
  await assert.rejects(verifyRange(ctx, 5n, 5n), WrongNetworkError);
});

test('a chain restarted from another genesis is a mismatch', async () => {
  const { ctx, rox } = setup();
  rox.tamper(0, 'chain');
  const r = await verifyRange(ctx, 35n, 35n);
  assert.equal(r.status, 'MISMATCH');
  assert.equal(r.mismatch!.block, 0n);
});

test('whole chain, then only what is new', async () => {
  const { ctx, anchors, rox } = setup();
  const auditor = new ChainAuditor(ctx);
  let r = await auditor.advance();
  assert.deepEqual([r.status, r.nextSeq, r.verifiedTo, r.headersChecked], ['VERIFIED', 2n, 20n, 21n]);
  r = await auditor.advance();
  assert.deepEqual([r.status, r.headersChecked], ['VERIFIED', 0n]);
  anchors.finalCount = 3;
  r = await auditor.advance();
  assert.deepEqual([r.status, r.verifiedTo, r.headersChecked], ['VERIFIED', 30n, 10n]);

  rox.tamper(35, 'chain');
  anchors.append(39n, keccak256('0x02'), keccak256('0x03'));
  anchors.finalCount = 4;
  r = await auditor.advance();
  assert.deepEqual([r.status, r.nextSeq, r.verifiedTo, r.mismatch!.seq], ['MISMATCH', 3n, 30n, 3n]);
});

test('whole chain: a wrong window root is found through the anchor hash', async () => {
  const { ctx, anchors, rox } = setup();
  anchors.append(39n, rox.blocks[39]!.hash, keccak256('0x03'));
  anchors.finalCount = 4;
  const r = await new ChainAuditor(ctx).advance();
  assert.equal(r.status, 'MISMATCH');
  assert.match(r.mismatch!.reason, /window root/);
});

test('whole chain: history rewritten between two checks is found', async () => {
  const { ctx, anchors, rox } = setup();
  const auditor = new ChainAuditor(ctx);
  await auditor.advance();
  rox.tamper(15, 'chain');
  anchors.finalCount = 3;
  const r = await auditor.advance();
  assert.deepEqual([r.status, r.mismatch!.block], ['MISMATCH', 21n]);
});

test('whole chain from a later anchor, and with nothing final yet', async () => {
  const { ctx, anchors } = setup();
  const r = await new ChainAuditor(ctx, 1n).advance();
  assert.deepEqual([r.status, r.headersChecked, r.verifiedTo], ['VERIFIED', 10n, 20n]);
  anchors.finalCount = 0;
  assert.equal((await new ChainAuditor(ctx).advance()).status, 'NOT_YET_ANCHORED');
});

test('the auditor recovers after an RPC failure without skipping anything', async () => {
  const { ctx, rox } = setup();
  const auditor = new ChainAuditor(ctx);
  rox.down = true;
  await assert.rejects(auditor.advance());
  rox.down = false;
  assert.deepEqual((await auditor.advance()).headersChecked, 21n);
});
