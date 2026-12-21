import { computeQbftBlockHash } from './qbft.ts';
import type { RpcBlockHeader } from './qbft.ts';

/** A RoxChain block: its number and its QBFT on-chain hash (SPEC §3). */
export interface BlockRef {
  number: bigint;
  hash: string;
}

export interface HeaderSource {
  /** Headers [from, to] inclusive, ascending. Throws if any is unavailable. */
  headers(from: bigint, to: bigint): Promise<RpcBlockHeader[]>;
}

/** What relayer and verifier need from a RoxChain node. {@link JsonRpc} fits. */
export interface RoxSource extends HeaderSource {
  chainId(): Promise<bigint>;
  blockNumber(): Promise<bigint>;
}

/**
 * The data contradicts itself or an anchored hash. Distinct from an RPC
 * failure, which says nothing about the chain.
 */
export class ChainMismatchError extends Error {
  readonly block: bigint;
  constructor(block: bigint, reason: string) {
    super(reason);
    this.name = 'ChainMismatchError';
    this.block = block;
  }
}

export interface WalkOptions {
  /** Hash the first block must link to. */
  expectedParentHash?: string | undefined;
  /** Headers per request. */
  batchSize?: number | undefined;
  /**
   * Requests in flight at once (default 1). More hides the node's latency on
   * long walks; blocks are still hashed and linked strictly in order.
   */
  fetchAhead?: number | undefined;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Stream blocks [from, to], yielding each only once its hash has been
 * recomputed (SPEC §3) and linked to the one before. Memory use is bounded by
 * batchSize × fetchAhead, not by the range. Throws {@link ChainMismatchError}
 * at the first bad block, and a failed request's error once its turn comes.
 */
export async function* walkHeaders(
  source: HeaderSource,
  from: bigint,
  to: bigint,
  opts: WalkOptions = {},
): AsyncGenerator<BlockRef> {
  const size = BigInt(opts.batchSize ?? 100);
  const ahead = opts.fetchAhead ?? 1;
  if (size < 1n) throw new RangeError('batchSize must be at least 1');
  if (!Number.isSafeInteger(ahead) || ahead < 1) throw new RangeError('fetchAhead must be a whole number of at least 1');

  // Batches requested but not yet hashed, oldest first.
  const queue: { start: bigint; headers: Promise<RpcBlockHeader[]> }[] = [];
  let next = from;
  const fill = () => {
    while (queue.length < ahead && next <= to) {
      const end = next + size - 1n < to ? next + size - 1n : to;
      const headers = source.headers(next, end);
      headers.catch(() => {}); // handled when awaited; avoids an unhandled rejection if we stop early
      queue.push({ start: next, headers });
      next = end + 1n;
    }
  };

  let parent = opts.expectedParentHash;
  fill();
  while (queue.length) {
    const { start, headers: pending } = queue.shift()!;
    const headers = await pending;
    fill(); // keep the node busy while this batch is hashed
    const expectedCount = start + size - 1n < to ? size : to - start + 1n;
    if (BigInt(headers.length) !== expectedCount) {
      throw new Error(`expected ${expectedCount} headers from block ${start}, got ${headers.length}`);
    }
    for (let i = 0; i < headers.length; i++) {
      const number = start + BigInt(i);
      const hash = checkHeader(headers[i]!, number, parent);
      yield { number, hash };
      parent = hash;
    }
  }
}

function checkHeader(h: RpcBlockHeader, number: bigint, parent: string | undefined): string {
  let hash: string;
  let claimed: bigint;
  try {
    claimed = BigInt(h.number);
    hash = computeQbftBlockHash(h);
  } catch (e) {
    throw new ChainMismatchError(number, `malformed header: ${(e as Error).message}`);
  }
  if (claimed !== number) {
    throw new ChainMismatchError(number, `asked for block ${number}, the node returned block ${claimed}`);
  }
  if (typeof h.hash !== 'string' || !same(hash, h.hash)) {
    throw new ChainMismatchError(number, `the node claims hash ${h.hash}, the header hashes to ${hash}`);
  }
  if (parent !== undefined && !same(h.parentHash, parent)) {
    throw new ChainMismatchError(number, `parentHash ${h.parentHash} does not link to the previous block (${parent})`);
  }
  return hash;
}
