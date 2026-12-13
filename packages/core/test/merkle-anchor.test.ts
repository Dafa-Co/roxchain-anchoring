import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZeroHash, keccak256, concat, toUtf8Bytes } from 'ethers';
import {
  blockLeaf,
  computeAnchorHash,
  encodeAnchorCall,
  roxChainAnchorInterface,
  verifyWindowProof,
  windowProof,
  windowRoot,
} from '../src/index.ts';
import type { BlockRef } from '../src/index.ts';

const h = (s: string) => keccak256(toUtf8Bytes(s));
const blocks = (from: number, n: number): BlockRef[] =>
  Array.from({ length: n }, (_, i) => ({ number: BigInt(from + i), hash: h(`block-${from + i}`) }));

test('single-block window root is its leaf', () => {
  const [b] = blocks(5, 1);
  assert.equal(windowRoot([b!]), blockLeaf(b!.number, b!.hash));
});

test('two-block root = H(leaf0 ‖ leaf1)', () => {
  const bs = blocks(10, 2);
  assert.equal(windowRoot(bs), keccak256(concat([blockLeaf(10n, bs[0]!.hash), blockLeaf(11n, bs[1]!.hash)])));
});

test('three blocks pad with a zero leaf', () => {
  const bs = blocks(0, 3);
  const l = bs.map((b) => blockLeaf(b.number, b.hash));
  const expected = keccak256(concat([keccak256(concat([l[0]!, l[1]!])), keccak256(concat([l[2]!, ZeroHash]))]));
  assert.equal(windowRoot(bs), expected);
});

test('proofs verify for every position, for many window sizes', () => {
  for (const n of [1, 2, 3, 5, 8, 13, 64, 100]) {
    const bs = blocks(1000, n);
    const root = windowRoot(bs);
    bs.forEach((b, i) => assert.ok(verifyWindowProof(b, i, windowProof(bs, i), root), `n=${n} i=${i}`));
  }
});

test('tampered block, wrong position or wrong number fails', () => {
  const bs = blocks(0, 8);
  const root = windowRoot(bs);
  const proof = windowProof(bs, 3);
  assert.ok(!verifyWindowProof({ ...bs[3]!, hash: h('evil') }, 3, proof, root));
  assert.ok(!verifyWindowProof(bs[3]!, 2, proof, root));
  assert.ok(!verifyWindowProof({ ...bs[3]!, number: 4n }, 3, proof, root));
});

test('window must be contiguous and non-empty', () => {
  assert.throws(() => windowRoot([]));
  assert.throws(() => windowRoot([...blocks(0, 2), ...blocks(5, 1)]));
});

/**
 * Cross-implementation vector: the same values are asserted in
 * contracts/test/RoxChainAnchor.t.sol (testAnchorHashMatchesSpecVector).
 */
export const SPEC_VECTOR = {
  roxChainId: 20260n,
  roxGenesisHash: h('roxchain-genesis'),
  seq: 0n,
  blockNumber: 1234n,
  blockHash: h('block-1234'),
  windowRoot: h('window-0'),
  prevAnchorHash: ZeroHash,
};

test('anchorHash spec vector', () => {
  const a0 = computeAnchorHash(SPEC_VECTOR);
  assert.equal(a0, '0x32979ecca0e77ed7a04d3deb103ac39abc738dce375dac216dbc177d57d04de6');
  // chain a second anchor on top
  const a1 = computeAnchorHash({ ...SPEC_VECTOR, seq: 1n, blockNumber: 1300n, blockHash: h('block-1300'), windowRoot: h('window-1'), prevAnchorHash: a0 });
  assert.equal(a1, '0x7e2b7071b8f35200cc5e86e4df9ef406c7f454368202690fbbb0d39fd8b8b7bf');
});

test('anchor calldata round-trips through the ABI', () => {
  const data = encodeAnchorCall({ seq: 7n, blockNumber: 99n, blockHash: h('b'), windowRoot: h('w') });
  const decoded = roxChainAnchorInterface.decodeFunctionData('anchor', data);
  assert.deepEqual([decoded[0], decoded[1], decoded[2], decoded[3]], [7n, 99n, h('b'), h('w')]);
});
