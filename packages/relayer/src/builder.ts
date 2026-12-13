import { encodeAnchorCall, walkHeaders, windowRoot } from '@roxchain-anchor/core';
import type { AnchorRecord, BlockRef, HeaderSource } from '@roxchain-anchor/core';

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
 * Verify every header of the window, linked to the previous anchor, and build
 * the call. Throws ChainMismatchError if anything does not add up.
 */
export async function buildAnchor(
  rox: HeaderSource,
  plan: WindowPlan,
  previous: AnchorRecord | null,
  batchSize?: number,
): Promise<BuiltAnchor> {
  const window: BlockRef[] = [];
  const walk = walkHeaders(rox, plan.from, plan.tip, { expectedParentHash: previous?.blockHash, batchSize });
  for await (const block of walk) window.push(block);
  const anchor = {
    seq: previous ? previous.seq + 1n : 0n,
    blockNumber: plan.tip,
    blockHash: window.at(-1)!.hash,
    windowRoot: windowRoot(window),
  };
  return { ...anchor, callData: encodeAnchorCall(anchor) };
}
