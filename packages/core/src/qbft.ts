import { decodeRlp, encodeRlp, keccak256 } from "ethers";
import type { RlpStructuredData } from "ethers";

/**
 * Block header as returned by Besu's `eth_getBlockByNumber(n, false)`.
 * Only the header fields are used; `hash` is what the node claims.
 */
export interface RpcBlockHeader {
  hash: string;
  parentHash: string;
  sha3Uncles: string;
  miner: string;
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
  logsBloom: string;
  difficulty: string;
  number: string;
  gasLimit: string;
  gasUsed: string;
  timestamp: string;
  extraData: string;
  mixHash: string;
  nonce: string;
  baseFeePerGas?: string | null;
  withdrawalsRoot?: string | null;
  blobGasUsed?: string | null;
  excessBlobGas?: string | null;
  parentBeaconBlockRoot?: string | null;
  requestsHash?: string | null;
  blockAccessListHash?: string | null;
  slotNumber?: string | null;
}

/** JSON-RPC quantity → minimal big-endian bytes ("0x" for zero), as RLP scalars require. */
export function quantityToRlpBytes(quantity: string): string {
  const value = BigInt(quantity);
  if (value < 0n) throw new RangeError(`negative quantity ${quantity}`);
  if (value === 0n) return "0x";
  const hex = value.toString(16);
  return "0x" + (hex.length % 2 === 0 ? hex : "0" + hex);
}

function present(v: string | null | undefined): v is string {
  return v !== undefined && v !== null;
}

/**
 * Re-encode QBFT extraData the way Besu does for the ON-CHAIN block hash
 * (`BftBlockHashing.calculateHashOfBftBlockOnchain` →
 * `QbftExtraDataCodec.encodeWithoutCommitSealsAndRoundNumber`):
 *
 *   RLP([vanity, validators, vote, round, seals])
 *     → RLP([vanity, validators, vote, 0, []])
 *
 * The committed seals are created AFTER the block is proposed, so they are
 * excluded from the hash; the round is zeroed so a block re-proposed in a
 * later round keeps the same hash.
 */
export function extraDataForOnchainHash(extraData: string): string {
  const decoded = decodeRlp(extraData);
  if (!Array.isArray(decoded) || decoded.length < 5) {
    throw new Error(
      "extraData is not QBFT-encoded (expected an RLP list of 5 items)",
    );
  }
  const [vanity, validators, vote] = decoded as RlpStructuredData[];
  if (
    typeof vanity !== "string" ||
    !Array.isArray(validators) ||
    (!Array.isArray(vote) && typeof vote !== "string")
  ) {
    throw new Error("extraData has an unexpected QBFT structure");
  }
  return encodeRlp([vanity, validators, vote, "0x", []] as RlpStructuredData);
}

/**
 * RLP of the header exactly as Besu's `BlockHeader.writeTo`, with extraData
 * replaced per {@link extraDataForOnchainHash} (except for the genesis block,
 * whose extraData is hashed as-is: `BftBlockHashing.serializeHeader`).
 *
 * Optional trailing fields follow Besu's cascade: each is written only if the
 * previous one is present (baseFee → withdrawalsRoot → blobGasUsed +
 * excessBlobGas → parentBeaconBlockRoot → requestsHash →
 * blockAccessListHash → slotNumber).
 */
export function qbftHeaderRlp(h: RpcBlockHeader): string {
  const number = BigInt(h.number);
  return headerRlp(
    h,
    number === 0n ? h.extraData : extraDataForOnchainHash(h.extraData),
  );
}

/** The same encoding with any extraData; the validators' signatures use a different one (seals.ts). */
export function headerRlp(h: RpcBlockHeader, extraData: string): string {
  const fields: string[] = [
    h.parentHash,
    h.sha3Uncles,
    h.miner,
    h.stateRoot,
    h.transactionsRoot,
    h.receiptsRoot,
    h.logsBloom,
    quantityToRlpBytes(h.difficulty),
    quantityToRlpBytes(h.number),
    quantityToRlpBytes(h.gasLimit),
    quantityToRlpBytes(h.gasUsed),
    quantityToRlpBytes(h.timestamp),
    extraData,
    h.mixHash,
    h.nonce, // fixed 8 bytes (RLPOutput.writeLong), not a minimal scalar
  ];

  do {
    if (!present(h.baseFeePerGas)) break;
    fields.push(quantityToRlpBytes(h.baseFeePerGas));
    if (!present(h.withdrawalsRoot)) break;
    fields.push(h.withdrawalsRoot);
    if (!present(h.blobGasUsed) || !present(h.excessBlobGas)) break;
    fields.push(
      quantityToRlpBytes(h.blobGasUsed),
      quantityToRlpBytes(h.excessBlobGas),
    );
    if (!present(h.parentBeaconBlockRoot)) break;
    fields.push(h.parentBeaconBlockRoot);
    if (!present(h.requestsHash)) break;
    fields.push(h.requestsHash);
    if (!present(h.blockAccessListHash)) break;
    fields.push(h.blockAccessListHash);
    if (!present(h.slotNumber)) break;
    fields.push(quantityToRlpBytes(h.slotNumber));
  } while (false);

  return encodeRlp(fields);
}

/** The block hash Besu (QBFT) assigns to this header, recomputed locally. */
export function computeQbftBlockHash(h: RpcBlockHeader): string {
  return keccak256(qbftHeaderRlp(h));
}
