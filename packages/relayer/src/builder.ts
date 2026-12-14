import {
  ChainMismatchError,
  computeQbftBlockHash,
  encodeAnchorCall,
  verifyCommitSeals,
  walkHeaders,
  windowRoot,
} from '@roxchain-anchor/core';
import type { AnchorRecord, BlockRef, HeaderSource, ValidatorSet } from '@roxchain-anchor/core';

export interface WindowPlan {
  from: bigint;
  tip: bigint;
  /** The window was cut at maxWindow: more anchors are needed to catch up. */
  behind: boolean;
}

/** The next window to anchor, or null if there is no new block to anchor. */
export function planWindow(p: {
  head: bigint;
  /** Last block already anchored, or null before the first anchor. */
  lastAnchored: bigint | null;
  safetyMargin: bigint;
  maxWindow: bigint;
}): WindowPlan | null {
  const from = p.lastAnchored === null ? 0n : p.lastAnchored + 1n;
  const safe = p.head - p.safetyMargin;
  if (safe < from) return null;
  const capped = from + p.maxWindow - 1n;
  return capped < safe ? { from, tip: capped, behind: true } : { from, tip: safe, behind: false };
}

export interface BuiltAnchor {
  seq: bigint;
  blockNumber: bigint;
  blockHash: string;
  windowRoot: string;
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
    throw new ChainMismatchError(tip, `malformed header: ${(e as Error).message}`);
  }
  if (claimed !== tip) throw new ChainMismatchError(tip, `asked for block ${tip}, the node returned block ${claimed}`);
  if (tip > 0n) verifyCommitSeals(header, trusted);
  else if (hash !== genesisHash.toLowerCase()) throw new ChainMismatchError(0n, `genesis hash ${hash} is not the anchored genesis ${genesisHash}`);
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
  batchSize?: number,
): Promise<BuiltAnchor> {
  const window: BlockRef[] = [];
  const walk = walkHeaders(rox, plan.from, plan.tip, { expectedParentHash: previous?.blockHash, batchSize });
  for await (const block of walk) window.push(block);
  if (tipHash !== null && window.at(-1)!.hash !== tipHash) {
    throw new ChainMismatchError(plan.tip, `the node returned two different blocks ${plan.tip}: ${tipHash} and ${window.at(-1)!.hash}`);
  }
  const anchor = {
    seq: previous ? previous.seq + 1n : 0n,
    blockNumber: plan.tip,
    blockHash: window.at(-1)!.hash,
    windowRoot: windowRoot(window),
  };
  return { ...anchor, callData: encodeAnchorCall(anchor) };
}
