import { AbiCoder, Interface, ZeroHash, keccak256 } from 'ethers';

/**
 * Anchor hash chain (SPEC §5), computed identically by RoxChainAnchor.sol:
 *
 *   anchorHash = keccak256(abi.encode(
 *       uint256 roxChainId, bytes32 roxGenesisHash,
 *       uint64 seq, uint64 blockNumber, bytes32 blockHash, bytes32 windowRoot,
 *       bytes32 prevAnchorHash))
 *
 * The first anchor (seq 0) uses prevAnchorHash = bytes32(0).
 */
export interface AnchorFields {
  roxChainId: bigint;
  roxGenesisHash: string;
  seq: bigint;
  blockNumber: bigint;
  blockHash: string;
  windowRoot: string;
  prevAnchorHash: string;
}

export const GENESIS_PREV_ANCHOR_HASH = ZeroHash;

export function computeAnchorHash(a: AnchorFields): string {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['uint256', 'bytes32', 'uint64', 'uint64', 'bytes32', 'bytes32', 'bytes32'],
      [a.roxChainId, a.roxGenesisHash, a.seq, a.blockNumber, a.blockHash, a.windowRoot, a.prevAnchorHash],
    ),
  );
}

/** Minimal ABI of RoxChainAnchor used by relayer and verifier. */
export const ROXCHAIN_ANCHOR_ABI = [
  'function ROX_CHAIN_ID() view returns (uint256)',
  'function ROX_GENESIS_HASH() view returns (bytes32)',
  'function MAX_STEP() view returns (uint64)',
  'function admin() view returns (address)',
  'function submitter() view returns (address)',
  'function nextSeq() view returns (uint64)',
  'function lastBlockNumber() view returns (uint64)',
  'function lastAnchorHash() view returns (bytes32)',
  'function hasAnchor() view returns (bool)',
  'function anchorHashOf(uint64 seq) view returns (bytes32)',
  'function blockNumberOf(uint64 seq) view returns (uint64)',
  'function blockHashOf(uint64 seq) view returns (bytes32)',
  'function findAnchor(uint64 roxBlock) view returns (uint64)',
  'function anchor(uint64 seq, uint64 blockNumber, bytes32 blockHash, bytes32 windowRoot)',
  'function setSubmitter(address newSubmitter)',
  'event Anchored(uint64 indexed seq, uint64 indexed blockNumber, bytes32 blockHash, bytes32 windowRoot, bytes32 anchorHash)',
  'event SubmitterChanged(address indexed oldSubmitter, address indexed newSubmitter)',
] as const;

export const roxChainAnchorInterface = new Interface(ROXCHAIN_ANCHOR_ABI);

/** Calldata for `anchor(...)` — deterministic for a given anchor (persist it before submitting). */
export function encodeAnchorCall(a: {
  seq: bigint;
  blockNumber: bigint;
  blockHash: string;
  windowRoot: string;
}): string {
  return roxChainAnchorInterface.encodeFunctionData('anchor', [a.seq, a.blockNumber, a.blockHash, a.windowRoot]);
}
