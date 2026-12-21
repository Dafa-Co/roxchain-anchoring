import { getAddress } from 'ethers';
import { roxChainAnchorInterface } from './anchor.ts';
import type { JsonRpc } from './rpc.ts';

export interface AnchorRecord {
  seq: bigint;
  blockNumber: bigint;
  blockHash: string;
  anchorHash: string;
}

/** Contract state at one Base block. */
export interface AnchorSnapshot {
  /** The Base block everything was read at; pass it to the other reads. */
  baseBlock: bigint;
  roxChainId: bigint;
  roxGenesisHash: string;
  admin: string;
  submitter: string;
  nextSeq: bigint;
  hasAnchor: boolean;
  lastBlockNumber: bigint;
  lastAnchorHash: string;
}

export interface AnchorSource {
  /** Null if the contract does not exist yet at that tag. */
  snapshot(tag: 'latest' | 'finalized'): Promise<AnchorSnapshot | null>;
  /** Anchors [from, to] inclusive, ascending. */
  anchors(from: bigint, to: bigint, baseBlock: bigint): Promise<AnchorRecord[]>;
  findAnchor(roxBlock: bigint, baseBlock: bigint): Promise<bigint>;
  /** Most blocks one anchor may advance. Only the relayer needs it. */
  maxStep(baseBlock: bigint): Promise<bigint>;
}

/**
 * Reads RoxChainAnchor from any Base RPC. A tag is resolved to a block number
 * once and every read uses that number, so one check never mixes two states.
 */
export class AnchorReader implements AnchorSource {
  readonly address: string;
  private readonly rpc: JsonRpc;
  private readonly batchSize: number;

  /** @param batchSize calls per request; public Base RPCs allow only small batches. */
  constructor(rpc: JsonRpc, address: string, batchSize = 10) {
    this.rpc = rpc;
    this.address = getAddress(address);
    this.batchSize = batchSize;
  }

  async snapshot(tag: 'latest' | 'finalized'): Promise<AnchorSnapshot | null> {
    const block = await this.rpc.call<{ number: string } | null>('eth_getBlockByNumber', [tag, false]);
    
    if (block === null) {
      if (tag === 'finalized') return null; // a young chain may have nothing finalized
      throw new Error('the Base RPC returned no latest block');
    }

    const baseBlock = BigInt(block.number);

    const code = await this.rpc.call<string>('eth_getCode', [this.address, hex(baseBlock)]);
    if (code === '0x') return null;

    const [roxChainId, roxGenesisHash, admin, submitter, nextSeq, hasAnchor, lastBlockNumber, lastAnchorHash] =
      await this.read(
        [
          ['ROX_CHAIN_ID'],
          ['ROX_GENESIS_HASH'],
          ['admin'],
          ['submitter'],
          ['nextSeq'],
          ['hasAnchor'],
          ['lastBlockNumber'],
          ['lastAnchorHash'],
        ],
        baseBlock,
      );
    return {
      baseBlock,
      roxChainId: roxChainId as bigint,
      roxGenesisHash: roxGenesisHash as string,
      admin: admin as string,
      submitter: submitter as string,
      nextSeq: nextSeq as bigint,
      hasAnchor: hasAnchor as boolean,
      lastBlockNumber: lastBlockNumber as bigint,
      lastAnchorHash: lastAnchorHash as string,
    };
  }

  async anchors(from: bigint, to: bigint, baseBlock: bigint): Promise<AnchorRecord[]> {
    const calls: [string, ...unknown[]][] = [];

    for (let seq = from; seq <= to; seq++) {
      calls.push(['blockNumberOf', seq], ['blockHashOf', seq], ['anchorHashOf', seq]);
    }

    const values = await this.read(calls, baseBlock);

    const out: AnchorRecord[] = [];

    for (let i = 0; i < values.length; i += 3) {
      out.push({
        seq: from + BigInt(i / 3),
        blockNumber: values[i] as bigint,
        blockHash: values[i + 1] as string,
        anchorHash: values[i + 2] as string,
      });
    }

    return out;
  }

  async findAnchor(roxBlock: bigint, baseBlock: bigint): Promise<bigint> {
    const [seq] = await this.read([['findAnchor', roxBlock]], baseBlock);
    return seq as bigint;
  }

  async maxStep(baseBlock: bigint): Promise<bigint> {
    const [step] = await this.read([['MAX_STEP']], baseBlock);
    return step as bigint;
  }

  private async read(calls: readonly [string, ...unknown[]][], baseBlock: bigint): Promise<unknown[]> {
    const out: unknown[] = [];

    for (let i = 0; i < calls.length; i += this.batchSize) {

      const chunk = calls.slice(i, i + this.batchSize);
      const replies = await this.rpc.batch<string>(
        chunk.map(([fn, ...args]) => ({
          method: 'eth_call',
          params: [{ to: this.address, data: roxChainAnchorInterface.encodeFunctionData(fn, args) }, hex(baseBlock)],
        })),
      );

      replies.forEach((data, j) => {
        const fn = chunk[j]![0];
        if (data === '0x') throw new Error(`${this.address} is not a RoxChainAnchor contract (no ${fn})`);
        out.push(roxChainAnchorInterface.decodeFunctionResult(fn, data)[0]);
      });
    }
    return out;
  }
}

/** Iterate anchors [from, to] without loading them all. */
export async function* anchorRecords(
  source: AnchorSource,
  from: bigint,
  to: bigint,
  baseBlock: bigint,
): AsyncGenerator<AnchorRecord> {
  const page = 50n;

  for (let start = from; start <= to; start += page) {
    const end = start + page - 1n < to ? start + page - 1n : to;
    
    yield* await source.anchors(start, end, baseBlock);
  }

}

const hex = (n: bigint) => '0x' + n.toString(16);
