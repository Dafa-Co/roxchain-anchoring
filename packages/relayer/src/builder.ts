import {
  ChainMismatchError,
  computeQbftBlockHash,
  encodeAnchorCall,
  verifyCommitSeals,
  walkHeaders,
} from "@roxchain-anchor/core";
import type {
  AnchorRecord,
  BlockRef,
  HeaderSource,
  ValidatorSet,
} from "@roxchain-anchor/core";

export interface WindowPlan {
  from: bigint;
  tip: bigint;
}

/**
 * The next window to anchor (simplification plan, step 4), or null if it is not
 * known yet.
 *
 * Time is cut into epochs of `epochSeconds`, aligned to Unix time, and a block
 * belongs to the epoch its header timestamp falls in. The window starts after
 * the last anchored block and ends at the last block of that block's epoch, or
 * after `maxWindow` blocks if that comes first. The end of an epoch is known
 * once the first block of a later epoch exists, `safetyMargin` blocks behind the
 * head.
 *
 * So the window depends only on the contract, the RoxChain headers and two
 * settings, never on when the relayer looks: a restarted relayer builds the same
 * anchor again. The timestamps are read before the window is verified; a node
 * that lies about them can move where a window ends, never make a false anchor.
 */
export async function planWindow(
  rox: HeaderSource,
  p: {
    head: bigint;
    /** Last block already anchored, or null before the first anchor. */
    lastAnchored: bigint | null;
    safetyMargin: bigint;
    maxWindow: bigint;
    epochSeconds: number;
  },
): Promise<WindowPlan | null> {
  const from = p.lastAnchored === null ? 0n : p.lastAnchored + 1n;
  const safe = p.head - p.safetyMargin;
  if (safe < from) return null;

  const epoch = BigInt(p.epochSeconds);
  const epochEnd = ((await timestamp(rox, from)) / epoch + 1n) * epoch;

  const cap = from + p.maxWindow - 1n;
  const last = cap < safe ? cap : safe;

  if ((await timestamp(rox, last)) < epochEnd)
    return last === cap ? { from, tip: cap } : null;

  // The first block of a later epoch: after `from`, at or before `last`.
  let lo = from + 1n;
  let hi = last;
  while (lo < hi) {
    const mid = lo + (hi - lo) / 2n;
    if ((await timestamp(rox, mid)) >= epochEnd) hi = mid;
    else lo = mid + 1n;
  }
  return { from, tip: lo - 1n };
}

async function timestamp(rox: HeaderSource, n: bigint): Promise<bigint> {
  const [header] = await rox.headers(n, n);

  if (!header) throw new Error(`block ${n} not found`);

  if (BigInt(header.number) !== n)
    throw new ChainMismatchError(
      n,
      `asked for block ${n}, the node returned block ${BigInt(header.number)}`,
    );
    
  return BigInt(header.timestamp);
}

export interface BuiltAnchor {
  seq: bigint;
  blockNumber: bigint;
  blockHash: string;
  callData: string;
}

/**
 * Require that the trusted validators signed the last block of the window, and
 * return its hash. That block commits to every earlier one, so the rest of the
 * window needs no signatures. Block 0 has none: it must be the anchored genesis.
 */
export async function verifyTip(
  rox: HeaderSource,
  tip: bigint,
  trusted: readonly ValidatorSet[],
  genesisHash: string,
): Promise<string> {
  const [header] = await rox.headers(tip, tip);
  if (!header) throw new Error(`block ${tip} not found`);

  let claimed: bigint;
  let hash: string;

  try {
    claimed = BigInt(header.number);
    hash = computeQbftBlockHash(header);
  } catch (e) {
    throw new ChainMismatchError(
      tip,
      `malformed header: ${(e as Error).message}`,
    );
  }
  if (claimed !== tip)
    throw new ChainMismatchError(
      tip,
      `asked for block ${tip}, the node returned block ${claimed}`,
    );
  if (tip > 0n) verifyCommitSeals(header, trusted);
  else if (hash !== genesisHash.toLowerCase())
    throw new ChainMismatchError(
      0n,
      `genesis hash ${hash} is not the anchored genesis ${genesisHash}`,
    );
  return hash;
}

/**
 * Verify every header of the window, linked to the previous anchor, and build
 * the call. `tipHash` is the hash from {@link verifyTip}; the window must end there.
 * Throws ChainMismatchError if anything does not add up.
 */
export async function buildAnchor(
  rox: HeaderSource,
  plan: WindowPlan,
  previous: AnchorRecord | null,
  tipHash: string | null,
  fetch: {
    batchSize?: number | undefined;
    fetchAhead?: number | undefined;
  } = {},
): Promise<BuiltAnchor> {
  let last: BlockRef | undefined;
  const walk = walkHeaders(rox, plan.from, plan.tip, {
    ...fetch,
    expectedParentHash: previous?.blockHash,
  });
  for await (const block of walk) last = block;
  if (tipHash !== null && last!.hash !== tipHash) {
    throw new ChainMismatchError(
      plan.tip,
      `the node returned two different blocks ${plan.tip}: ${tipHash} and ${last!.hash}`,
    );
  }
  const anchor = {
    seq: previous ? previous.seq + 1n : 0n,
    blockNumber: plan.tip,
    blockHash: last!.hash,
  };
  return { ...anchor, callData: encodeAnchorCall(anchor) };
}
