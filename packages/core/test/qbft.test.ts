import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { decodeRlp, encodeRlp } from 'ethers';
import type { RlpStructuredData } from 'ethers';
import { computeQbftBlockHash, extraDataForOnchainHash, quantityToRlpBytes } from '../src/index.ts';
import type { RpcBlockHeader } from '../src/index.ts';

const VECTOR_DIR = new URL('../../../test-vectors/', import.meta.url);
const vectorFiles = readdirSync(VECTOR_DIR).filter((f) => f.endsWith('.json'));

interface VectorFile {
  blocks: { header: RpcBlockHeader; onchainExtraData: string; expectedHash: string }[];
}

test('test vectors exist', () => {
  assert.ok(vectorFiles.length > 0, 'run `npm run vectors` against a RoxChain RPC first');
});

for (const file of vectorFiles) {
  const vectors = JSON.parse(readFileSync(new URL(file, VECTOR_DIR), 'utf8')) as VectorFile;
  test(`${file}: every block hash recomputes to the node's hash`, () => {
    for (const b of vectors.blocks) {
      assert.equal(computeQbftBlockHash(b.header), b.expectedHash.toLowerCase(), `block ${BigInt(b.header.number)}`);
    }
  });
}

const sample = (JSON.parse(readFileSync(new URL(vectorFiles[0]!, VECTOR_DIR), 'utf8')) as VectorFile).blocks.find(
  (b) => BigInt(b.header.number) > 0n,
)!.header;

function withExtra(h: RpcBlockHeader, mutate: (items: RlpStructuredData[]) => void): RpcBlockHeader {
  const items = decodeRlp(h.extraData) as RlpStructuredData[];
  mutate(items);
  return { ...h, extraData: encodeRlp(items) };
}

test('commit seals do not affect the hash (they are added after proposal)', () => {
  const noSeals = withExtra(sample, (it) => {
    it[4] = [];
  });
  assert.equal(computeQbftBlockHash(noSeals), computeQbftBlockHash(sample));
});

test('round number does not affect the hash', () => {
  const round7 = withExtra(sample, (it) => {
    it[3] = '0x07';
  });
  assert.equal(computeQbftBlockHash(round7), computeQbftBlockHash(sample));
});

test('changing any committed field changes the hash', () => {
  const base = computeQbftBlockHash(sample);
  const flip = (hex: string) => hex.slice(0, -1) + (hex.endsWith('0') ? '1' : '0');
  for (const field of ['parentHash', 'stateRoot', 'transactionsRoot', 'receiptsRoot', 'miner'] as const) {
    assert.notEqual(computeQbftBlockHash({ ...sample, [field]: flip(sample[field]) }), base, field);
  }
  assert.notEqual(computeQbftBlockHash({ ...sample, timestamp: '0x' + (BigInt(sample.timestamp) + 1n).toString(16) }), base);
  // validator set and vote are part of the hash
  assert.notEqual(
    computeQbftBlockHash(withExtra(sample, (it) => { (it[1] as string[]).pop(); })),
    base,
  );
  assert.notEqual(
    computeQbftBlockHash(withExtra(sample, (it) => { it[2] = ['0x' + '11'.repeat(20), '0x01']; })),
    base,
  );
});

test('extraDataForOnchainHash keeps vanity, validators and vote, zeroes round and seals', () => {
  const items = decodeRlp(sample.extraData) as RlpStructuredData[];
  const out = decodeRlp(extraDataForOnchainHash(sample.extraData)) as RlpStructuredData[];
  assert.deepEqual(out.slice(0, 3), items.slice(0, 3));
  assert.equal(out[3], '0x');
  assert.deepEqual(out[4], []);
});

test('rejects non-QBFT extraData', () => {
  assert.throws(() => extraDataForOnchainHash(encodeRlp(['0x01', '0x02'])));
});

test('quantityToRlpBytes uses minimal big-endian encoding', () => {
  assert.equal(quantityToRlpBytes('0x0'), '0x');
  assert.equal(quantityToRlpBytes('0x1'), '0x01');
  assert.equal(quantityToRlpBytes('0x100'), '0x0100');
  assert.equal(quantityToRlpBytes('0x2faf080'), '0x02faf080');
});
