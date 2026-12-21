import {
  ChainMismatchError,
  GENESIS_PREV_ANCHOR_HASH,
  anchorRecords,
  computeAnchorHash,
  walkHeaders,
} from "@roxchain-anchor/core";
import type {
  AnchorRecord,
  AnchorSnapshot,
  AnchorSource,
  BlockRef,
  RoxSource,
} from "@roxchain-anchor/core";

/**
 * VERIFIED          matches an anchor that is final on Base
 * PENDING           matches an anchor, but Base has not finalized it yet
 * NOT_YET_ANCHORED  no anchor covers the block yet
 * MISMATCH          the RoxChain data contradicts the anchors
 * WRONG_HASH        the block is as anchored, but it is not the hash the caller gave
 *
 * Failing to get an answer (RPC down, block not served) is never a status:
 * it throws, because it proves nothing either way.
 */
export type Status =
  | "VERIFIED"
  | "PENDING"
  | "NOT_YET_ANCHORED"
  | "MISMATCH"
  | "WRONG_HASH";

export interface VerifyContext {
  rox: RoxSource;
  anchors: AnchorSource;
  /** Headers per RoxChain request. */
  batchSize?: number | undefined;
  /** RoxChain requests in flight at once (default 1). See {@link walkHeaders}. */
  fetchAhead?: number | undefined;
  onProgress?: ((block: bigint, target: bigint) => void) | undefined;
}

/** The RPC or the contract belongs to another network: a setup mistake. */
export class WrongNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrongNetworkError";
  }
}

export interface RangeResult {
  status: Status;
  from: bigint;
  to: bigint;
  /** Recomputed hash of block `to`. */
  blockHash?: string;
  /** The anchor the range was checked against. */
  anchor?: AnchorRecord;
  /** Base block the anchors were read at. */
  baseBlock: bigint;
  /** Newest RoxChain block covered by a final / by any anchor. */
  lastFinalBlock?: bigint;
  lastAnchoredBlock?: bigint;
  headersChecked: bigint;
  mismatch?: { block: bigint; reason: string };
}

export interface AuditResult {
  status: Status;
  fromSeq: bigint;
  /** The next anchor to check; everything before it passed. */
  nextSeq: bigint;
  /** Last RoxChain block proven so far. */
  verifiedTo?: bigint;
  baseBlock?: bigint;
  headersChecked: bigint;
  mismatch?: { block: bigint; seq?: bigint; reason: string };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function requireLatest(anchors: AnchorSource): Promise<AnchorSnapshot> {
  const latest = await anchors.snapshot("latest");
  if (!latest)
    throw new WrongNetworkError(
      "there is no contract at this address on this Base network",
    );
  return latest;
}

/** The node must be on the chain this contract anchors, starting from the same genesis. */
async function checkIdentity(
  ctx: VerifyContext,
  snap: AnchorSnapshot,
): Promise<void> {
  const chainId = await ctx.rox.chainId();

  if (chainId !== snap.roxChainId) {
    throw new WrongNetworkError(
      `the RoxChain RPC is on chain ${chainId}, the contract anchors chain ${snap.roxChainId}`,
    );
  }

  for await (const genesis of walkHeaders(ctx.rox, 0n, 0n)) {
    if (!same(genesis.hash, snap.roxGenesisHash)) {
      throw new ChainMismatchError(
        0n,
        `genesis hash ${genesis.hash} is not the anchored genesis ${snap.roxGenesisHash}`,
      );
    }
  }
}

function checkTip(tip: BlockRef, anchor: AnchorRecord): void {
  if (!same(tip.hash, anchor.blockHash)) {
    throw new ChainMismatchError(
      tip.number,
      `block ${tip.number} hashes to ${tip.hash}, but anchor ${anchor.seq} recorded ${anchor.blockHash}`,
    );
  }
}

/**
 * Verify blocks [from, to] (SPEC §7.1, §7.2): walk every header from `from` to
 * the anchor covering `to`, checking each anchor passed on the way.
 * `expectedHash` is a hash for block `to` obtained elsewhere, e.g. an explorer.
 */
export async function verifyRange(
  ctx: VerifyContext,
  from: bigint,
  to: bigint,
  expectedHash?: string,
): Promise<RangeResult> {

  if (from < 0n || to < from)
    throw new RangeError("the range must satisfy 0 <= from <= to");

  const finalized = await ctx.anchors.snapshot("finalized");
  const latest = await requireLatest(ctx.anchors);

  const covers = (s: AnchorSnapshot | null): s is AnchorSnapshot =>
    !!s && s.hasAnchor && to <= s.lastBlockNumber;

  const snap = covers(finalized) ? finalized : latest;

  const result: RangeResult = {
    status: covers(finalized)
      ? "VERIFIED"
      : covers(latest)
        ? "PENDING"
        : "NOT_YET_ANCHORED",
    from,
    to,
    baseBlock: snap.baseBlock,
    headersChecked: 0n,
  };
  if (finalized?.hasAnchor) result.lastFinalBlock = finalized.lastBlockNumber;
  if (latest.hasAnchor) result.lastAnchoredBlock = latest.lastBlockNumber;

  try {
    await checkIdentity(ctx, snap);

    if (result.status === "NOT_YET_ANCHORED") return result;

    const firstSeq = await ctx.anchors.findAnchor(from, snap.baseBlock);
    const lastSeq = await ctx.anchors.findAnchor(to, snap.baseBlock);

    const [covering] = await ctx.anchors.anchors(
      lastSeq,
      lastSeq,
      snap.baseBlock,
    );
    result.anchor = covering!;

    let next = from;
    let parent: string | undefined;

    for await (const anchor of anchorRecords(
      ctx.anchors,
      firstSeq,
      lastSeq,
      snap.baseBlock,
    )) {

      let tip: BlockRef | undefined;

      const walk = walkHeaders(ctx.rox, next, anchor.blockNumber, {
        expectedParentHash: parent,
        batchSize: ctx.batchSize,
        fetchAhead: ctx.fetchAhead,
      });

      for await (const block of walk) {
        tip = block;
        result.headersChecked++;
        if (block.number === to) result.blockHash = block.hash;
        ctx.onProgress?.(block.number, covering!.blockNumber);
      }
      
      if (!tip)
        throw new Error(`anchor ${anchor.seq} does not advance the chain`);

      checkTip(tip, anchor);
      next = tip.number + 1n;
      parent = tip.hash;
    }

    if (result.blockHash === undefined)
      throw new Error(`block ${to} was not reached`);
    // Only now: the chain itself checked out, so the given hash is what is wrong.
    if (expectedHash && !same(result.blockHash, expectedHash))
      result.status = "WRONG_HASH";
  } catch (e) {
    if (!(e instanceof ChainMismatchError)) throw e;
    result.status = "MISMATCH";
    result.mismatch = { block: e.block, reason: e.message };
  }
  return result;
}

/**
 * Whole-chain verification (SPEC §7.3), resumable: each `advance()` checks the
 * anchors that became final since the last one. Position only moves past an
 * anchor once its whole window and anchor hash have checked out.
 */
export class ChainAuditor {

  private readonly ctx: VerifyContext;
  private readonly fromSeq: bigint;
  private nextSeq: bigint;
  private identityChecked = false;
  /** Anchor nextSeq - 1, as verified (or as trusted, when starting mid-way). */
  private previous: AnchorRecord | undefined;

  /**
   * @param fromSeq start here, trusting the contract's record of the anchor before it.
   * @param checked that anchor (seq fromSeq - 1) as verified earlier, e.g. saved by the
   *        watcher. Trusted instead of the contract's record: if the contract now says
   *        otherwise, the result is MISMATCH.
   */
  constructor(ctx: VerifyContext, fromSeq = 0n, checked?: AnchorRecord) {
    if (fromSeq < 0n) throw new RangeError("fromSeq must not be negative");
    if (checked !== undefined && checked.seq !== fromSeq - 1n)
      throw new RangeError("checked must be the anchor just before fromSeq");
    this.ctx = ctx;
    this.fromSeq = fromSeq;
    this.nextSeq = fromSeq;
    this.previous = checked;
  }

  /** The newest anchor verified so far, or the one trusted at the start. */
  get lastChecked(): AnchorRecord | undefined {
    return this.previous;
  }

  async advance(): Promise<AuditResult> {

    const result: AuditResult = {
      status: "VERIFIED",
      fromSeq: this.fromSeq,
      nextSeq: this.nextSeq,
      headersChecked: 0n,
    };
    let current: bigint | undefined;
    try {
      const snap = await this.ctx.anchors.snapshot("finalized");
      if (snap) result.baseBlock = snap.baseBlock;
      else await requireLatest(this.ctx.anchors);
      if (!this.identityChecked) {
        await checkIdentity(
          this.ctx,
          snap ?? (await requireLatest(this.ctx.anchors)),
        );
        this.identityChecked = true;
      }
      const finalSeq = snap?.nextSeq ?? 0n;

      if (
        this.previous === undefined &&
        this.nextSeq > 0n &&
        this.nextSeq <= finalSeq
      ) {
        [this.previous] = await this.ctx.anchors.anchors(
          this.nextSeq - 1n,
          this.nextSeq - 1n,
          snap!.baseBlock,
        );
      } else if (this.previous !== undefined && this.nextSeq <= finalSeq) {
        const [again] = await this.ctx.anchors.anchors(
          this.previous.seq,
          this.previous.seq,
          snap!.baseBlock,
        );
        if (!same(again!.anchorHash, this.previous.anchorHash)) {
          throw new ChainMismatchError(
            this.previous.blockNumber,
            `anchor ${this.previous.seq} changed on Base`,
          );
        }
      }

      if (this.nextSeq < finalSeq) {
        const records = anchorRecords(
          this.ctx.anchors,
          this.nextSeq,
          finalSeq - 1n,
          snap!.baseBlock,
        );
        for await (const anchor of records) {
          current = anchor.seq;
          await this.checkAnchor(anchor, snap!, result);
          this.previous = anchor;
          this.nextSeq = anchor.seq + 1n;
        }
      }
      if (this.nextSeq === this.fromSeq) result.status = "NOT_YET_ANCHORED";
    } catch (e) {
      if (!(e instanceof ChainMismatchError)) throw e;
      result.status = "MISMATCH";
      result.mismatch = {
        block: e.block,
        reason: e.message,
        ...(current === undefined ? {} : { seq: current }),
      };
    }
    result.nextSeq = this.nextSeq;
    if (this.previous && this.nextSeq > this.fromSeq)
      result.verifiedTo = this.previous.blockNumber;
    return result;
  }

  private async checkAnchor(
    anchor: AnchorRecord,
    snap: AnchorSnapshot,
    result: AuditResult,
  ): Promise<void> {
    const start = this.previous ? this.previous.blockNumber + 1n : 0n;
    let tip: BlockRef | undefined;
    const walk = walkHeaders(this.ctx.rox, start, anchor.blockNumber, {
      expectedParentHash: this.previous?.blockHash,
      batchSize: this.ctx.batchSize,
      fetchAhead: this.ctx.fetchAhead,
    });
    for await (const block of walk) {
      tip = block;
      result.headersChecked++;
      this.ctx.onProgress?.(block.number, snap.lastBlockNumber);
    }
    if (!tip)
      throw new Error(`anchor ${anchor.seq} does not advance the chain`);
    checkTip(tip, anchor);

    // The stored anchorHash also commits to the previous anchor: this checks the order.
    const expected = computeAnchorHash({
      roxChainId: snap.roxChainId,
      roxGenesisHash: snap.roxGenesisHash,
      seq: anchor.seq,
      blockNumber: anchor.blockNumber,
      blockHash: anchor.blockHash,
      prevAnchorHash: this.previous?.anchorHash ?? GENESIS_PREV_ANCHOR_HASH,
    });
    if (!same(expected, anchor.anchorHash)) {
      throw new ChainMismatchError(
        tip.number,
        `anchor ${anchor.seq} has anchorHash ${anchor.anchorHash}, recomputed ${expected} (wrong network or anchor order)`,
      );
    }
  }
}
