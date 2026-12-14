import {
  ChainMismatchError,
  GENESIS_PREV_ANCHOR_HASH,
  ValidatorSetError,
  computeAnchorHash,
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
import type { AnchorSigner, SubmissionStatus } from "./signer.ts";
import type { AnchorRow, AnchorStore } from "./store.ts";

export interface RelayerSettings {
  baseChainId: bigint;
  contract: string;
  intervalMs: number;
  safetyMargin: bigint;
  maxWindow: bigint;
  /** Who may sign RoxChain blocks. Must not come from the RoxChain node. */
  validators: readonly ValidatorSet[];
  /** Alert if a submission has not landed for this long. */
  stuckAfterMs: number;
  /** Alert if no anchor was finalized for this long. */
  lagAfterMs: number;
  headerBatchSize?: number | undefined;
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

/**
 * The anchoring loop. `tick()` reads the world, makes at most one step of
 * progress and returns, so a crash at any point resumes from the database and
 * the contract.
 *
 * Safety rules:
 *  - the exact call is stored before it is first submitted, and never changes;
 *  - one anchor in flight: seq + 1 is built only once seq is in the contract;
 *  - a new attempt (new idempotency key) only after the signer reports a final
 *    failure AND the contract still expects this seq;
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
  private readonly store: AnchorStore;
  private readonly signer: AnchorSigner;
  private readonly alerter: Alerter;
  private readonly settings: RelayerSettings;
  private readonly now: () => number;
  private lastFinalChange: number;
  /** The last read of RoxChain headers did not add up; a second one in a row halts. */
  private mismatchSeen = false;

  constructor(deps: {
    rox: RoxSource;
    anchors: AnchorSource;
    store: AnchorStore;
    signer: AnchorSigner;
    alerter: Alerter;
    settings: RelayerSettings;
    now?: () => number;
  }) {
    this.rox = deps.rox;
    this.anchors = deps.anchors;
    this.store = deps.store;
    this.signer = deps.signer;
    this.alerter = deps.alerter;
    this.settings = deps.settings;
    this.now = deps.now ?? Date.now;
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
    await this.reconcile(latest, finalized);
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

    const row =
      (await this.store.get(latest.nextSeq)) ??
      (await this.prepare(latest, head));
    if (!row) return;
    if (row.status === "PREPARED") await this.submit(row);
    else await this.followUp(row);
  }

  private observe(
    latest: AnchorSnapshot,
    finalized: AnchorSnapshot | null,
  ): void {
    const count = finalized?.nextSeq ?? 0n;
    if (
      this.state.finalizedSeqCount !== null &&
      count > this.state.finalizedSeqCount
    )
      this.lastFinalChange = this.now();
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

  /** Bring stored rows in line with what the contract says at `latest` and `finalized`. */
  private async reconcile(
    latest: AnchorSnapshot,
    finalized: AnchorSnapshot | null,
  ): Promise<void> {
    for (const row of await this.store.open()) {
      if (finalized && finalized.nextSeq > row.seq) {
        await this.requireSameAnchor(row, finalized);
        await this.store.update(row.seq, {
          status: "FINALIZED",
          finalizedAt: new Date(this.now()),
          lastError: null,
        });
        this.alerter.clear(`stuck:${row.seq}`);
        console.log(`anchor ${row.seq} (block ${row.blockNumber}) is final`);
      } else if (latest.nextSeq > row.seq) {
        await this.requireSameAnchor(row, latest);
        if (row.status !== "INCLUDED") {
          await this.store.update(row.seq, {
            status: "INCLUDED",
            lastError: null,
          });
          this.alerter.clear(`stuck:${row.seq}`);
          console.log(
            `anchor ${row.seq} (block ${row.blockNumber}) is on Base`,
          );
        }
      } else if (row.status === "INCLUDED") {
        // Base reorged, or this RPC node is behind: wait for it to land (again).
        await this.store.update(row.seq, {
          status: row.submissionId ? "SUBMITTED" : "PREPARED",
        });
        console.error(
          `anchor ${row.seq} is no longer visible on Base, following it up again`,
        );
      }
    }
    const newest = await this.store.latest();
    if (latest.nextSeq > 0n && (!newest || newest.seq < latest.nextSeq - 1n)) {
      // Our database was lost or replaced, or somebody else used the submitter wallet. The next
      // window must link to that anchor's hash, so a false one still stops us in buildAnchor.
      await this.alerter.raise(
        `foreign:${latest.nextSeq - 1n}`,
        "high",
        `anchor ${latest.nextSeq - 1n} is on Base but was not made from this database`,
      );
    }
  }

  /** The anchor at row.seq must be exactly ours; its anchorHash also covers the window root. */
  private async requireSameAnchor(
    row: AnchorRow,
    at: AnchorSnapshot,
  ): Promise<void> {
    const from = row.seq === 0n ? 0n : row.seq - 1n;
    const records = await this.anchors.anchors(from, row.seq, at.baseBlock);
    const onChain = records.at(-1)!;
    const expected = computeAnchorHash({
      roxChainId: at.roxChainId,
      roxGenesisHash: at.roxGenesisHash,
      seq: row.seq,
      blockNumber: row.blockNumber,
      blockHash: row.blockHash,
      windowRoot: row.windowRoot,
      prevAnchorHash:
        row.seq === 0n ? GENESIS_PREV_ANCHOR_HASH : records[0]!.anchorHash,
    });
    if (!same(onChain.anchorHash, expected)) {
      throw new HaltError(
        `anchor ${row.seq} on Base (block ${onChain.blockNumber}, ${onChain.blockHash}) is not the one we stored ` +
          `(block ${row.blockNumber}, ${row.blockHash})`,
      );
    }
  }

  private async prepare(
    latest: AnchorSnapshot,
    head: bigint,
  ): Promise<AnchorRow | null> {
    const plan = planWindow({
      head,
      lastAnchored: latest.hasAnchor ? latest.lastBlockNumber : null,
      safetyMargin: this.settings.safetyMargin,
      maxWindow: this.settings.maxWindow,
    });
    if (!plan) return null;
    const newest = await this.store.latest();
    const due =
      !newest ||
      this.now() - newest.preparedAt.getTime() >= this.settings.intervalMs;
    if (!due && !plan.behind) return null;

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
    const built = await buildAnchor(
      this.rox,
      plan,
      previous,
      tipHash,
      this.settings.headerBatchSize,
    );
    this.mismatchSeen = false;
    this.alerter.clear("mismatch");
    if (built.seq !== latest.nextSeq)
      throw new Error(
        `built anchor ${built.seq}, the contract expects ${latest.nextSeq}`,
      );
    await this.store.insert({ ...built, preparedAt: new Date(this.now()) });
    console.log(
      `anchor ${built.seq} prepared: blocks ${plan.from} to ${plan.tip}, hash ${built.blockHash}`,
    );
    return this.store.get(built.seq);
  }

  private async submit(row: AnchorRow): Promise<void> {
    if (row.notBefore && row.notBefore.getTime() > this.now()) return;
    // After a crash or timeout we may have submitted this already: the same key makes that harmless.
    const { submissionId } = await this.signer.submit({
      to: this.settings.contract,
      callData: row.callData,
      idempotencyKey: this.idempotencyKey(row),
    });
    await this.store.update(row.seq, {
      status: "SUBMITTED",
      submissionId,
      submittedAt: new Date(this.now()),
    });
    console.log(
      `anchor ${row.seq} submitted (attempt ${row.attempt}, submission ${submissionId})`,
    );
  }

  private async followUp(row: AnchorRow): Promise<void> {
    let status: SubmissionStatus;
    try {
      status = await this.signer.getStatus(row.submissionId!);
    } catch (e) {
      // Not knowing the status must not hide that the anchor is late.
      await this.checkStuck(row, "status unavailable");
      throw e;
    }
    if (status.txHash && status.txHash !== row.txHash)
      await this.store.update(row.seq, { txHash: status.txHash });

    if (status.state === "failed") {
      // Read again: the failure report may be older than what Base shows now.
      const now = await this.anchors.snapshot("latest");
      if (!now || now.nextSeq !== row.seq) return;
      const delay = Math.min(RETRY_BASE_MS * 2 ** row.attempt, RETRY_MAX_MS);
      const reason = status.detail ?? "no reason given";
      await this.store.update(row.seq, {
        status: "PREPARED",
        attempt: row.attempt + 1,
        submissionId: null,
        txHash: null,
        submittedAt: null,
        lastError: reason,
        notBefore: new Date(this.now() + delay),
      });
      await this.alerter.raise(
        `failed:${row.seq}:${row.attempt}`,
        "high",
        `anchor ${row.seq} attempt ${row.attempt} failed (${reason}); next attempt in ${Math.round(delay / 1000)}s`,
      );
      return;
    }
    if (status.state === "unknown") {
      await this.alerter.raise(
        `unknown:${row.seq}`,
        "high",
        `anchor ${row.seq} is on hold: the signer reports a status we do not act on (${status.detail ?? "no detail"})`,
      );
      return;
    }
    await this.checkStuck(row, status.state);
  }

  private async checkStuck(row: AnchorRow, signerSays: string): Promise<void> {
    const age = this.now() - (row.submittedAt ?? row.preparedAt).getTime();
    if (age > this.settings.stuckAfterMs) {
      await this.alerter.raise(
        `stuck:${row.seq}`,
        "high",
        `anchor ${row.seq} has not landed ${Math.round(age / 60_000)} minutes after submission (signer says ${signerSays})`,
      );
    }
  }

  /** RoxCustody allows 100 characters and no "|". */
  private idempotencyKey(row: AnchorRow): string {
    const { baseChainId, contract } = this.settings;
    return `roxchain-anchor:${baseChainId}:${contract.toLowerCase()}:${row.seq}:${row.attempt}`;
  }
}
