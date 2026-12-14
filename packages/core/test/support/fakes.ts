import { readFileSync } from 'node:fs';
import { SigningKey, ZeroHash, computeAddress, concat, decodeRlp, encodeRlp, id, toBeHex } from 'ethers';
import type { RlpStructuredData } from 'ethers';
import { commitSealHash, computeAnchorHash, computeQbftBlockHash, windowRoot } from '../../src/index.ts';
import type { AnchorRecord, AnchorSnapshot, AnchorSource, RoxSource, RpcBlockHeader } from '../../src/index.ts';

const headers = (JSON.parse(
  readFileSync(new URL('../../../../test-vectors/devnet-1337.json', import.meta.url), 'utf8'),
) as { blocks: { header: RpcBlockHeader }[] }).blocks.map((b) => b.header);

export const hex = (n: bigint | number) => '0x' + n.toString(16);

export const validatorKeys = [1, 2, 3, 4].map((i) => new SigningKey(id(`test validator ${i}`)));
export const addressesOf = (keys: SigningKey[]) => keys.map((k) => computeAddress(k));
export const VALIDATORS = addressesOf(validatorKeys);

const withExtra = (h: RpcBlockHeader, change: (items: RlpStructuredData[]) => void): RpcBlockHeader => {
  const items = decodeRlp(h.extraData) as RlpStructuredData[];
  change(items);
  return { ...h, extraData: encodeRlp(items) };
};

/** Name these validators in the header. Changes the block hash. */
export const nameValidators = (h: RpcBlockHeader, addresses: string[]) => withExtra(h, (e) => void (e[1] = addresses));

/** Replace the commit seals. Does not change the block hash. */
export function seal(h: RpcBlockHeader, keys: SigningKey[]): RpcBlockHeader {
  const digest = commitSealHash(h);
  return withExtra(h, (e) => {
    e[4] = keys.map((k) => {
      const s = k.sign(digest);
      return concat([s.r, s.s, toBeHex(s.yParity, 1)]);
    });
  });
}

/** A synthetic QBFT chain: real devnet headers as templates, re-linked, re-hashed and signed by 3 of 4 test validators. */
export class FakeRox implements RoxSource {
  blocks: RpcBlockHeader[] = [];
  chain = 1337n;
  down = false;
  requested = 0;

  constructor(length: number) {
    this.grow(length);
  }

  grow(count: number): void {
    const genesis = headers.find((h) => BigInt(h.number) === 0n)!;
    const template = nameValidators(headers.find((h) => BigInt(h.number) > 0n)!, VALIDATORS);
    for (let i = 0; i < count; i++) {
      const parent = this.blocks.at(-1);
      let h: RpcBlockHeader = parent
        ? { ...template, number: hex(this.blocks.length), parentHash: parent.hash, timestamp: hex(1_700_000_000 + this.blocks.length) }
        : { ...genesis };
      h.hash = computeQbftBlockHash(h);
      if (parent) h = seal(h, validatorKeys.slice(0, 3));
      this.blocks.push(h);
    }
  }

  /** Change one block's state root; optionally redo every later hash, as a rewritten chain would. The validators do not sign the result. */
  tamper(number: number, rehash: 'none' | 'block' | 'chain'): void {
    this.blocks = this.blocks.map((h) => ({ ...h }));
    this.blocks[number]!.stateRoot = '0x' + 'ab'.repeat(32);
    if (rehash === 'none') return;
    this.blocks[number]!.hash = computeQbftBlockHash(this.blocks[number]!);
    if (rehash === 'block') return;
    for (let i = number + 1; i < this.blocks.length; i++) {
      this.blocks[i]!.parentHash = this.blocks[i - 1]!.hash;
      this.blocks[i]!.hash = computeQbftBlockHash(this.blocks[i]!);
    }
  }

  async chainId() {
    this.check();
    return this.chain;
  }
  async blockNumber() {
    this.check();
    return BigInt(this.blocks.length - 1);
  }
  async headers(from: bigint, to: bigint) {
    this.check();
    const out = this.blocks.slice(Number(from), Number(to) + 1);
    if (BigInt(out.length) !== to - from + 1n) throw new Error('block not found');
    this.requested += out.length;
    return out;
  }
  private check() {
    if (this.down) throw new Error('RPC down');
  }
}

export const ADMIN = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
export const SUBMITTER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

/** In-memory RoxChainAnchor with a separate finalized view. */
export class FakeAnchors implements AnchorSource {
  list: AnchorRecord[] = [];
  finalCount = 0;
  deployed = true;
  submitter = SUBMITTER;
  step = 10_000n;
  readonly genesis: string;
  readonly chain: bigint;

  constructor(genesis: string, chain = 1337n) {
    this.genesis = genesis;
    this.chain = chain;
  }

  append(blockNumber: bigint, blockHash: string, root: string): AnchorRecord {
    const prev = this.list.at(-1);
    const seq = BigInt(this.list.length);
    if (prev && blockNumber <= prev.blockNumber) throw new Error('BlockNotIncreasing');
    const anchorHash = computeAnchorHash({
      roxChainId: this.chain,
      roxGenesisHash: this.genesis,
      seq,
      blockNumber,
      blockHash,
      windowRoot: root,
      prevAnchorHash: prev?.anchorHash ?? ZeroHash,
    });
    const record = { seq, blockNumber, blockHash, anchorHash };
    this.list.push(record);
    return record;
  }

  /** Anchor the chain honestly up to `tip`. */
  anchorTo(rox: FakeRox, tip: number, final = true): void {
    const from = this.list.length ? Number(this.list.at(-1)!.blockNumber) + 1 : 0;
    const window = rox.blocks.slice(from, tip + 1).map((h) => ({ number: BigInt(h.number), hash: h.hash }));
    this.append(BigInt(tip), rox.blocks[tip]!.hash, windowRoot(window));
    if (final) this.finalCount = this.list.length;
  }

  // baseBlock doubles as "how many anchors exist at that block".
  async snapshot(tag: 'latest' | 'finalized'): Promise<AnchorSnapshot | null> {
    if (!this.deployed) return null;
    const count = tag === 'latest' ? this.list.length : this.finalCount;
    const last = this.list[count - 1];
    return {
      baseBlock: BigInt(count),
      roxChainId: this.chain,
      roxGenesisHash: this.genesis,
      admin: ADMIN,
      submitter: this.submitter,
      nextSeq: BigInt(count),
      hasAnchor: count > 0,
      lastBlockNumber: last?.blockNumber ?? 0n,
      lastAnchorHash: last?.anchorHash ?? ZeroHash,
    };
  }
  async anchors(from: bigint, to: bigint, baseBlock: bigint) {
    if (to >= baseBlock) throw new Error('anchor does not exist at that block');
    return this.list.slice(Number(from), Number(to) + 1);
  }
  async maxStep() {
    return this.step;
  }
  async findAnchor(roxBlock: bigint, baseBlock: bigint) {
    const found = this.list.slice(0, Number(baseBlock)).find((a) => a.blockNumber >= roxBlock);
    if (!found) throw new Error('NotAnchoredYet');
    return found.seq;
  }
}
