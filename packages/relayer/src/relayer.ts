import {
  ChainMismatchError,
  ValidatorSetError,
  walkHeaders,
} from "@roxchain-anchor/core";
import type {
  Alerter,
  AnchorRecord,
  AnchorSnapshot,
  AnchorSource,
  RoxSource,
  ValidatorSet,
} from "@roxchain-anchor/core";
import { buildAnchor, planWindow, verifyTip } from "./builder.ts";
import type { BuiltAnchor } from "./builder.ts";
import { IdempotencyConflict } from "./signer.ts";
import type { AnchorSigner, Submission } from "./signer.ts";

export interface RelayerSettings {
  baseChainId: bigint;
  contract: string;
  /** Length of an anchoring epoch, aligned to Unix time (ANCHOR_INTERVAL_MIN). */
  epochSeconds: number;
  safetyMargin: bigint;
  maxWindow: bigint;
  /** Who may sign RoxChain blocks. Must not come from the RoxChain node. */
  validators: readonly ValidatorSet[];
  /** Alert if a submission has not landed for this long. */
  stuckAfterMs: number;
  /** Alert if no anchor was finalized for this long. */
  lagAfterMs: number;
  headerBatchSize?: number | undefined;
  /** RoxChain requests in flight at once while building a window. */
  fetchAhead?: number | undefined;
}

/** Something that retrying cannot fix. The relayer stops anchoring until a person looks. */
export class HaltError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HaltError";
  }
}

export interface RelayerState {
  halted: string | null;
  roxHead: bigint | null;
  anchoredBlock: bigint | null;
  finalizedBlock: bigint | null;
  nextSeq: bigint | null;
  finalizedSeqCount: bigint | null;
  consecutiveErrors: number;
  lastTickAt: number | null;
}

const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Check that all parts talk about the same networks. Run once at start. */
export async function checkSetup(
  rox: RoxSource,
  anchors: AnchorSource,
  expected: { roxChainId: bigint; maxWindow: bigint },
): Promise<AnchorSnapshot> {
  const snap = await anchors.snapshot("latest");
  if (!snap)
    throw new Error(
      "there is no contract at ANCHOR_CONTRACT on this Base network",
    );
  if (snap.roxChainId !== expected.roxChainId) {
    throw new Error(
      `the contract anchors chain ${snap.roxChainId}, ROX_CHAIN_ID is ${expected.roxChainId}`,
    );
  }
  const maxStep = await anchors.maxStep(snap.baseBlock);
  if (expected.maxWindow > maxStep) {
    throw new Error(
      `MAX_WINDOW is ${expected.maxWindow}, the contract accepts at most ${maxStep} blocks per anchor`,
    );
  }
  const chainId = await rox.chainId();
  if (chainId !== expected.roxChainId) {
    throw new Error(
      `ROX_RPC_URL is on chain ${chainId}, ROX_CHAIN_ID is ${expected.roxChainId}`,
    );
  }
  for await (const genesis of walkHeaders(rox, 0n, 0n)) {
    if (!same(genesis.hash, snap.roxGenesisHash)) {
      throw new Error(
        `RoxChain genesis is ${genesis.hash}, the contract was deployed for ${snap.roxGenesisHash}`,
      );
    }
  }
  return snap;
}

/** The anchor for one seq, and what this process has seen of its attempts. */
interface Flight {
  seq: bigint;
  /** The contract's state the anchor was built on. */
  basis: string;
  anchor: BuiltAnchor;
  attempt: number;
  /** The submission of `attempt`, once seen, and when this process first saw it. */
  submission: { id: string; seenAt: number; watchedFailing: boolean } | null;
  /** When this process first saw the current attempt failed. */
  failedAt: number | null;
  /** Since when the key has been taken by a different call. */
  conflictSince: number | null;
}

/**
 * The anchoring loop. `tick()` reads the world, makes at most one step of
 * progress and returns. It keeps no database: a crash at any point resumes from
 * the contract, the RoxChain headers and the signer (simplification plan, step 4).
 *
 * Safety rules:
 *  - the call for a seq follows from the contract and the headers alone, so it
 *    is the same after a restart (see planWindow);
 *  - one anchor in flight: seq + 1 is built only once seq is in the contract;
 *  - each attempt has its own idempotency key; a known key returns the
 *    signer's existing submission, so resending never makes a second one;
 *  - a new attempt (the next key) only after the signer reports a final
 *    failure AND the contract still expects this seq;
 *  - a key taken by a different call: no new key while anything of ours is
 *    unfinished;
 *  - inclusion and finality come from contract state, never from the signer;
 *  - only a block signed by a quorum of the trusted validators is anchored;
 *  - RoxChain headers that do not add up are read once more before halting. Only
 *    a good read resets this: an RPC failure says nothing about the data.
 */
export class Relayer {
  readonly state: RelayerState = {
    halted: null,
    roxHead: null,
    anchoredBlock: null,
    finalizedBlock: null,
    nextSeq: null,
    finalizedSeqCount: null,
    consecutiveErrors: 0,
    lastTickAt: null,
  };
  private readonly rox: RoxSource;
  private readonly anchors: AnchorSource;
  private readonly signer: AnchorSigner;
  private readonly alerter: Alerter;
  private readonly settings: RelayerSettings;
  private readonly now: () => number;
  private readonly startedAt: number;
  private lastFinalChange: number;
  /** The last read of RoxChain headers did not add up; a second one in a row halts. */
  private mismatchSeen = false;
  private flight: Flight | null = null;

  constructor(deps: {
    rox: RoxSource;
    anchors: AnchorSource;
    signer: AnchorSigner;
    alerter: Alerter;
    settings: RelayerSettings;
    now?: () => number;
  }) {
    this.rox = deps.rox;
    this.anchors = deps.anchors;
    this.signer = deps.signer;
    this.alerter = deps.alerter;
    this.settings = deps.settings;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.lastFinalChange = this.now();
  }

  /** One step. Never throws: problems become alerts, and the next tick tries again. */
  async tick(): Promise<void> {
    if (this.state.halted) return this.alertHalted();
    try {
      await this.step();
      this.state.consecutiveErrors = 0;
      this.alerter.clear("errors");
    } catch (e) {
      const message = (e as Error).message;
      if (e instanceof ChainMismatchError && !this.mismatchSeen) {
        this.mismatchSeen = true;
        await this.alerter.raise(
          "mismatch",
          "high",
          `RoxChain data does not add up, reading it again before stopping: ${message}`,
        );
      } else if (e instanceof HaltError || e instanceof ChainMismatchError) {
        this.state.halted = message;
        await this.alertHalted();
      } else {
        this.state.consecutiveErrors++;
        console.error(`tick failed: ${message}`);
        if (this.state.consecutiveErrors >= 3) {
          await this.alerter.raise(
            "errors",
            "high",
            `${this.state.consecutiveErrors} failures in a row: ${message}`,
          );
        }
      }
    }
    this.state.lastTickAt = this.now();
  }

  /** Raised on every tick while halted: the alerter limits repeats and retries a failed delivery. */
  private async alertHalted(): Promise<void> {
    await this.alerter.raise(
      "halted",
      "critical",
      `anchoring stopped: ${this.state.halted}`,
    );
  }

  private async step(): Promise<void> {
    const latest = await this.anchors.snapshot("latest");
    if (!latest) throw new Error("the contract is not visible on the Base RPC");
    const finalized = await this.anchors.snapshot("finalized");
    this.observe(latest, finalized);
    await this.checkLag();

    const head = await this.rox.blockNumber();
    this.state.roxHead = head;
    if (latest.hasAnchor && latest.lastBlockNumber > head) {
      // A lagging RPC, or an anchor for a block that does not exist.
      await this.alerter.raise(
        "ahead",
        "critical",
        `Base has an anchor for block ${latest.lastBlockNumber}, but the RoxChain RPC is only at ${head}`,
      );
      return;
    }
    this.alerter.clear("ahead");

    const signerAddress = await this.signer.address();
    if (!same(signerAddress, latest.submitter)) {
      await this.alerter.raise(
        "submitter",
        "critical",
        `the contract accepts ${latest.submitter}, but the signer is ${signerAddress}: not submitting`,
      );
      return;
    }
    this.alerter.clear("submitter");

    const flight = await this.current(latest, head);
    if (flight) await this.advance(flight);
  }

  private observe(
    latest: AnchorSnapshot,
    finalized: AnchorSnapshot | null,
  ): void {
    const count = finalized?.nextSeq ?? 0n;
    if (
      this.state.finalizedSeqCount !== null &&
      count > this.state.finalizedSeqCount
    ) {
      this.lastFinalChange = this.now();
      console.log(
        `anchor ${count - 1n} (block ${finalized!.lastBlockNumber}) is final`,
      );
    }
    this.state.finalizedSeqCount = count;
    this.state.finalizedBlock = finalized?.hasAnchor
      ? finalized.lastBlockNumber
      : null;
    this.state.anchoredBlock = latest.hasAnchor ? latest.lastBlockNumber : null;
    this.state.nextSeq = latest.nextSeq;
  }

  private async checkLag(): Promise<void> {
    const age = this.now() - this.lastFinalChange;
    if (age > this.settings.lagAfterMs) {
      await this.alerter.raise(
        "lag",
        "high",
        `no anchor was finalized for ${Math.round(age / 60_000)} minutes`,
      );
    } else {
      this.alerter.clear("lag");
    }
  }

  /** The anchor the contract expects next: built once, then kept until the contract moves. */
  private async current(
    latest: AnchorSnapshot,
    head: bigint,
  ): Promise<Flight | null> {
    const basis = `${latest.nextSeq}:${latest.lastAnchorHash}`;
    if (this.flight?.basis === basis) return this.flight;
    if (this.flight) {
      // The contract moved on: our anchor landed, or (rarely) someone else's did.
      this.alerter.clear(`stuck:${this.flight.seq}`);
      this.alerter.clear(`conflict:${this.flight.seq}`);
      this.flight = null;
    }

    const plan = await planWindow(this.rox, {
      head,
      lastAnchored: latest.hasAnchor ? latest.lastBlockNumber : null,
      safetyMargin: this.settings.safetyMargin,
      maxWindow: this.settings.maxWindow,
      epochSeconds: this.settings.epochSeconds,
    });
    if (!plan) return null;

    // First, because it needs one header: a wrong validator list must not cost a whole window per tick.
    let tipHash: string;
    try {
      tipHash = await verifyTip(
        this.rox,
        plan.tip,
        this.settings.validators,
        latest.roxGenesisHash,
      );
    } catch (e) {
      if (!(e instanceof ValidatorSetError)) throw e;
      await this.alerter.raise(
        "validators",
        "critical",
        `not anchoring: ${e.message}. If the validators really changed, update ROX_VALIDATORS`,
      );
      return null;
    }
    this.alerter.clear("validators");

    let previous: AnchorRecord | null = null;
    if (latest.hasAnchor) {
      const seq = latest.nextSeq - 1n;
      previous = (await this.anchors.anchors(seq, seq, latest.baseBlock))[0]!;
    }
    // The next window must link to the previous anchor's block, so a false anchor stops us here.
    const anchor = await buildAnchor(this.rox, plan, previous, tipHash, {
      batchSize: this.settings.headerBatchSize,
      fetchAhead: this.settings.fetchAhead,
    });
    this.mismatchSeen = false;
    this.alerter.clear("mismatch");
    if (anchor.seq !== latest.nextSeq)
      throw new Error(
        `built anchor ${anchor.seq}, the contract expects ${latest.nextSeq}`,
      );
    console.log(
      `anchor ${anchor.seq}: blocks ${plan.from} to ${plan.tip}, hash ${anchor.blockHash}`,
    );
    this.flight = {
      seq: anchor.seq,
      basis,
      anchor,
      attempt: 0,
      submission: null,
      failedAt: null,
      conflictSince: null,
    };
    return this.flight;
  }

  /**
   * Send the current attempt's key. For a key the signer knows this only reads
   * its submission; after a restart it walks past the attempts that failed.
   */
  private async advance(f: Flight): Promise<void> {
    for (;;) {
      let sub: Submission;
      try {
        sub = await this.signer.submit({
          to: this.settings.contract,
          callData: f.anchor.callData,
          idempotencyKey: this.idempotencyKey(f.seq, f.attempt),
        });
      } catch (e) {
        if (!(e instanceof IdempotencyConflict)) throw e;
        if (!(await this.conflictIsOver(f))) return;
        f.attempt++;
        f.submission = null;
        continue;
      }
      f.conflictSince = null;
      this.alerter.clear(`conflict:${f.seq}`);
      if (sub.id !== f.submission?.id) {
        f.submission = {
          id: sub.id,
          seenAt: this.now(),
          watchedFailing: sub.status.state !== "failed",
        };
        f.failedAt = null;
        console.log(
          `anchor ${f.seq} attempt ${f.attempt}: submission ${sub.id} (${sub.status.state})`,
        );
      }

      if (sub.status.state === "failed") {
        if (!(await this.mayTryAgain(f, sub))) return;
        f.attempt++;
        f.submission = null;
        f.failedAt = null;
        continue;
      }
      if (sub.status.state === "unknown") {
        await this.alerter.raise(
          `unknown:${f.seq}`,
          "high",
          `anchor ${f.seq} is on hold: the signer reports a status we do not act on (${sub.status.detail ?? "no detail"})`,
        );
        return;
      }
      await this.checkStuck(f, sub.status.state);
      return;
    }
  }

  /**
   * The attempt failed for good. True once the next attempt may be sent: the
   * contract still expects this seq, and the back-off has passed.
   */
  private async mayTryAgain(f: Flight, sub: Submission): Promise<boolean> {
    // Read again: the failure report may be older than what Base shows now.
    const now = await this.anchors.snapshot("latest");
    if (!now || now.nextSeq !== f.seq) return false;
    const reason = sub.status.detail ?? "no reason given";
    if (f.failedAt === null) {
      f.failedAt = this.now();
      if (f.submission!.watchedFailing) {
        await this.alerter.raise(
          `failed:${f.seq}:${f.attempt}`,
          "high",
          `anchor ${f.seq} attempt ${f.attempt} failed (${reason}); the next attempt follows after a back-off`,
        );
      } else {
        console.log(`anchor ${f.seq} attempt ${f.attempt} had failed (${reason})`);
      }
    }
    // A failure watched here waits for the back-off. One found already failed
    // (after a restart) is older than this process: it waits only once, from the
    // start, so a restart loop cannot send attempts back to back.
    const waited = f.submission!.watchedFailing
      ? this.now() - f.failedAt
      : this.now() - this.startedAt;
    const delay = f.submission!.watchedFailing
      ? Math.min(RETRY_BASE_MS * 2 ** f.attempt, RETRY_MAX_MS)
      : RETRY_BASE_MS;
    return waited >= delay;
  }

  /**
   * Our key is taken by a different call: the settings changed while an anchor
   * was in flight. True once that call cannot land any more, so the next key is
   * safe: nothing of ours is unfinished and the contract still expects this seq.
   */
  private async conflictIsOver(f: Flight): Promise<boolean> {
    f.conflictSince ??= this.now();
    if (await this.signer.hasUnfinished()) {
      if (this.now() - f.conflictSince > this.settings.stuckAfterMs) {
        await this.alerter.raise(
          `conflict:${f.seq}`,
          "high",
          `anchor ${f.seq} attempt ${f.attempt} was sent with other data, likely before a settings change; waiting for it to finish`,
        );
      }
      return false;
    }
    const now = await this.anchors.snapshot("latest");
    if (!now || now.nextSeq !== f.seq) return false;
    console.log(
      `anchor ${f.seq} attempt ${f.attempt} was sent with other data and is finished; using the next key`,
    );
    f.conflictSince = null;
    return true;
  }

  private async checkStuck(f: Flight, signerSays: string): Promise<void> {
    const age = this.now() - f.submission!.seenAt;
    if (age > this.settings.stuckAfterMs) {
      await this.alerter.raise(
        `stuck:${f.seq}`,
        "high",
        `anchor ${f.seq} has not landed ${Math.round(age / 60_000)} minutes after submission (signer says ${signerSays})`,
      );
    }
  }

  /** RoxCustody allows 100 characters and no "|". */
  private idempotencyKey(seq: bigint, attempt: number): string {
    const { baseChainId, contract } = this.settings;
    return `roxchain-anchor:${baseChainId}:${contract.toLowerCase()}:${seq}:${attempt}`;
  }
}
