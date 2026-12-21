import {
  dataLength,
  dataSlice,
  decodeRlp,
  encodeRlp,
  getAddress,
  keccak256,
  recoverAddress,
} from "ethers";
import type { RlpStructuredData } from "ethers";
import { headerRlp } from "./qbft.ts";
import type { RpcBlockHeader } from "./qbft.ts";
import { ChainMismatchError } from "./walk.ts";

/** The validators trusted to sign blocks from block `from` on, until the next set starts. */
export interface ValidatorSet {
  from: bigint;
  validators: readonly string[];
}

/**
 * The block names other validators than the trusted ones. Either they changed
 * and the trusted list is out of date, or the block is false: a person decides.
 */
export class ValidatorSetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidatorSetError";
  }
}

/** Signatures Besu requires: ceil(2n / 3). */
export const quorum = (validators: number): number =>
  Math.ceil((2 * validators) / 3);

interface QbftExtra {
  vanity: RlpStructuredData;
  validators: string[];
  vote: RlpStructuredData;
  round: RlpStructuredData;
  seals: string[];
}

function decodeExtra(h: RpcBlockHeader): QbftExtra {
  const items = decodeRlp(h.extraData);
  if (!Array.isArray(items) || items.length < 5)
    throw new Error("extraData is not QBFT-encoded");
  const [vanity, validators, vote, round, seals] = items as RlpStructuredData[];
  if (!Array.isArray(validators) || !Array.isArray(seals))
    throw new Error("extraData has an unexpected QBFT structure");
  return {
    vanity: vanity!,
    validators: validators as string[],
    vote: vote!,
    round: round!,
    seals: seals as string[],
  };
}

/** Validators the header itself names. Says nothing about whether they are the right ones. */
export function headerValidators(h: RpcBlockHeader): string[] {
  return decodeExtra(h).validators.map((v) => getAddress(v));
}

/**
 * What validators sign (SPEC §3.1): like the block hash, but the round is kept
 * and only the list of seals is emptied.
 */
export function commitSealHash(h: RpcBlockHeader): string {
  const { vanity, validators, vote, round } = decodeExtra(h);
  return keccak256(
    headerRlp(
      h,
      encodeRlp([vanity, validators, vote, round, []] as RlpStructuredData),
    ),
  );
}

function recoverSigner(digest: string, seal: unknown): string | null {
  try {
    const bytes = seal as string;
    if (dataLength(bytes) !== 65) return null;
    const v = Number(dataSlice(bytes, 64));
    if (v > 1) return null;
    return recoverAddress(digest, {
      r: dataSlice(bytes, 0, 32),
      s: dataSlice(bytes, 32, 64),
      yParity: v as 0 | 1,
    });
  } catch {
    return null; // not a signature: it does not count
  }
}

/**
 * Require that a quorum of the trusted validators committed this block (SPEC
 * §3.1). `trusted` must not come from the node that served the header: a false
 * header can name, and be signed by, anyone.
 *
 * Throws {@link ValidatorSetError} if the header names another set, and
 * {@link ChainMismatchError} if the signatures fall short.
 */
export function verifyCommitSeals(
  h: RpcBlockHeader,
  trusted: readonly ValidatorSet[],
): void {
  const number = BigInt(h.number);
  const set = trusted.findLast((s) => s.from <= number);
  if (!set)
    throw new ValidatorSetError(
      `no trusted validators are configured for block ${number}`,
    );
  const expected = new Set(set.validators.map((v) => getAddress(v)));

  let named: Set<string>;
  let digest: string;
  let seals: string[];
  try {
    named = new Set(headerValidators(h));
    digest = commitSealHash(h);
    seals = decodeExtra(h).seals;
  } catch (e) {
    throw new ChainMismatchError(
      number,
      `malformed header: ${(e as Error).message}`,
    );
  }
  if (
    named.size !== expected.size ||
    [...named].some((v) => !expected.has(v))
  ) {
    throw new ValidatorSetError(
      `block ${number} names validators ${[...named].join(", ")}, the trusted ones are ${[...expected].join(", ")}`,
    );
  }
  const signers = new Set(
    seals
      .map((s) => recoverSigner(digest, s))
      .filter((a) => a !== null && expected.has(a)),
  );
  const needed = quorum(expected.size);
  if (signers.size < needed) {
    throw new ChainMismatchError(
      number,
      `block ${number} is signed by ${signers.size} trusted validators, ${needed} are needed`,
    );
  }
}
