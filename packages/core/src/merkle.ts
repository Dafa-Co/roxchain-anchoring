import { ZeroHash, concat, keccak256, solidityPacked } from 'ethers';

/**
 * Window Merkle tree (SPEC §4).
 *
 *   leaf_i = keccak256(abi.encodePacked(uint64 blockNumber, bytes32 blockHash))
 *   node   = keccak256(left ‖ right)
 *
 * Positional (NOT sorted-pair) tree over the window's blocks in ascending
 * order, padded on the right with bytes32(0) leaves up to the next power of
 * two. A single-block window's root is its leaf.
 */

export interface BlockRef {
  number: bigint;
  hash: string;
}

export function blockLeaf(number: bigint, hash: string): string {
  if (number < 0n || number >= 1n << 64n) throw new RangeError('block number out of uint64 range');
  return keccak256(solidityPacked(['uint64', 'bytes32'], [number, hash]));
}

function hashPair(left: string, right: string): string {
  return keccak256(concat([left, right]));
}

function paddedLeaves(blocks: readonly BlockRef[]): string[] {
  if (blocks.length === 0) throw new RangeError('a window must contain at least one block');
  for (let i = 1; i < blocks.length; i++) {
    if (blocks[i]!.number !== blocks[i - 1]!.number + 1n) {
      throw new RangeError(`window blocks must be contiguous and ascending (at index ${i})`);
    }
  }
  const leaves = blocks.map((b) => blockLeaf(b.number, b.hash));
  let size = 1;
  while (size < leaves.length) size *= 2;
  while (leaves.length < size) leaves.push(ZeroHash);
  return leaves;
}

export function windowRoot(blocks: readonly BlockRef[]): string {
  let level = paddedLeaves(blocks);
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(hashPair(level[i]!, level[i + 1]!));
    level = next;
  }
  return level[0]!;
}

/** Sibling hashes from the leaf up to (excluding) the root. */
export function windowProof(blocks: readonly BlockRef[], index: number): string[] {
  if (!Number.isInteger(index) || index < 0 || index >= blocks.length) {
    throw new RangeError(`index ${index} outside window of ${blocks.length} blocks`);
  }
  let level = paddedLeaves(blocks);
  let i = index;
  const proof: string[] = [];
  while (level.length > 1) {
    proof.push(level[i ^ 1]!);
    const next: string[] = [];
    for (let j = 0; j < level.length; j += 2) next.push(hashPair(level[j]!, level[j + 1]!));
    level = next;
    i >>= 1;
  }
  return proof;
}

/** `index` is the block's position in the window (blockNumber − windowStart). */
export function verifyWindowProof(
  block: BlockRef,
  index: number,
  proof: readonly string[],
  root: string,
): boolean {
  let node = blockLeaf(block.number, block.hash);
  let i = index;
  for (const sibling of proof) {
    node = i % 2 === 0 ? hashPair(node, sibling) : hashPair(sibling, node);
    i = Math.floor(i / 2);
  }
  return i === 0 && node.toLowerCase() === root.toLowerCase();
}
