import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SigningKey, id } from 'ethers';
import { ChainMismatchError, ValidatorSetError, computeQbftBlockHash, headerValidators, quorum, verifyCommitSeals } from '../src/index.ts';
import type { RpcBlockHeader } from '../src/index.ts';
import { FakeRox, VALIDATORS, addressesOf, nameValidators, seal, validatorKeys } from './support/fakes.ts';

const trusted = [{ from: 0n, validators: VALIDATORS }];
const block = new FakeRox(3).blocks[2]!;
const strangers = [1, 2, 3, 4].map((i) => new SigningKey(id(`stranger ${i}`)));

// The validators of each network, written out: taken from the headers they would prove nothing.
const networks: Record<string, string[]> = {
  'roxchain-20260': [
    '0x7e44b7b9403068c4a1a449f4e34e1112253a3141', '0xa2356dc655e6506bb0cd4fa0523a854ef5bda065',
    '0xb3c07e23edcbd85c14069ef440a381adc7561c0b', '0xe840c787ef85371f2774d852c3d5ff02f0dd76b8',
  ],
};
for (const [name, validators] of Object.entries(networks)) {
  test(`${name}: real blocks are signed by a quorum`, () => {
    const file = new URL(`../../../test-vectors/${name}.json`, import.meta.url);
    const { blocks } = JSON.parse(readFileSync(file, 'utf8')) as { blocks: { header: RpcBlockHeader }[] };
    assert.ok(blocks.length > 0);
    for (const b of blocks) verifyCommitSeals(b.header, [{ from: 0n, validators }]);
    const changed = { ...blocks[0]!.header, stateRoot: '0x' + 'ab'.repeat(32) };
    assert.throws(() => verifyCommitSeals(changed, [{ from: 0n, validators }]), /signed by 0 trusted validators, 3 are needed/);
  });
}

test('quorum is ceil(2n / 3)', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 10].map(quorum), [1, 2, 2, 3, 4, 4, 5, 7]);
});

test('a quorum is accepted, in any order, whatever the case of the configured addresses', () => {
  verifyCommitSeals(block, trusted);
  verifyCommitSeals(seal(block, [...validatorKeys].reverse()), trusted);
  verifyCommitSeals(block, [{ from: 0n, validators: VALIDATORS.map((v) => v.toLowerCase()).reverse() }]);
});

test('too few signatures, repeats, strangers and garbage do not make a quorum', () => {
  const [a, b] = validatorKeys as [SigningKey, SigningKey];
  const short = (h: RpcBlockHeader, signers: number) =>
    assert.throws(() => verifyCommitSeals(h, trusted), (e: Error) => e instanceof ChainMismatchError && e.message.includes(`signed by ${signers} `));
  short(seal(block, []), 0);
  short(seal(block, [a, b]), 2);
  short(seal(block, [a, b, b, b]), 2);
  short(seal(block, [a, b, ...strangers]), 2);
  const other = new FakeRox(4).blocks[3]!;
  short({ ...block, extraData: other.extraData }, 0); // signatures of another block
});

test('a header cannot bring its own validators', () => {
  const addresses = addressesOf(strangers);
  const forged = seal(nameValidators(block, addresses), strangers);
  assert.deepEqual(headerValidators(forged), addresses);
  verifyCommitSeals(forged, [{ from: 0n, validators: addresses }]); // internally consistent
  assert.throws(() => verifyCommitSeals(forged, trusted), ValidatorSetError);
  // Adding one stranger to the real validators is a different set too.
  assert.throws(() => verifyCommitSeals(nameValidators(block, [...VALIDATORS, addresses[0]!]), trusted), ValidatorSetError);
});

test('each block is checked against the set of its time', () => {
  const later = addressesOf(strangers);
  const sets = [{ from: 1n, validators: VALIDATORS }, { from: 3n, validators: later }];
  verifyCommitSeals(block, sets);
  const three = { ...nameValidators(block, later), number: '0x3' };
  verifyCommitSeals(seal(three, strangers), sets);
  assert.throws(() => verifyCommitSeals({ ...block, number: '0x3' }, sets), ValidatorSetError);
  assert.throws(() => verifyCommitSeals(block, [{ from: 3n, validators: later }]), /no trusted validators are configured for block 2/);
});

test('sealing leaves the block hash alone', () => {
  assert.equal(computeQbftBlockHash(seal(block, strangers)), block.hash);
});
