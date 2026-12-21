import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZeroHash, keccak256, toUtf8Bytes } from 'ethers';
import { computeAnchorHash, encodeAnchorCall, roxChainAnchorInterface } from '../src/index.ts';

const h = (s: string) => keccak256(toUtf8Bytes(s));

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
  prevAnchorHash: ZeroHash,
};

test('anchorHash spec vector', () => {
  const a0 = computeAnchorHash(SPEC_VECTOR);
  assert.equal(a0, '0x28a4240cc1da2d241a89a1ab7d0299bc1752b3f9711f18a68ac021b0ea1ebadb');
  // chain a second anchor on top
  const a1 = computeAnchorHash({ ...SPEC_VECTOR, seq: 1n, blockNumber: 1300n, blockHash: h('block-1300'), prevAnchorHash: a0 });
  assert.equal(a1, '0x3fbff41b0f2f1ad5ebcf3ce98d00812f650e015aed5f23162b9476dea41136e7');
});

test('anchor calldata round-trips through the ABI', () => {
  const data = encodeAnchorCall({ seq: 7n, blockNumber: 99n, blockHash: h('b') });
  const decoded = roxChainAnchorInterface.decodeFunctionData('anchor', data);
  assert.deepEqual([decoded[0], decoded[1], decoded[2]], [7n, 99n, h('b')]);
});
