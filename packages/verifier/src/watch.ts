import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Alerter, AnchorRecord } from "@roxchain-anchor/core";
import { ChainAuditor } from "./verify.ts";
import type { AuditResult, VerifyContext } from "./verify.ts";

/**
 * What the watcher keeps between runs: the newest anchor it verified, and when
 * a check from genesis last passed. Tied to one contract on one Base network.
 */
export interface WatchState {
  baseChainId: bigint;
  contract: string;
  anchor: AnchorRecord | null;
  /** When the last full check from genesis started, if one has passed. */
  fullCheckAt: number | null;
}

const VERSION = 1;

/** Read the state file. A missing file is normal; anything wrong comes back as a warning. */
export function loadState(
  path: string,
  expected: { baseChainId: bigint; contract: string },
): { state?: WatchState; warning?: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    return { warning: `cannot read ${path}: ${(e as Error).message}` };
  }
  try {
    const raw = JSON.parse(text);
    if (raw.version !== VERSION) throw new Error(`unknown version ${raw.version}`);
    const state: WatchState = {
      baseChainId: BigInt(raw.baseChainId),
      contract: String(raw.contract),
      anchor:
        raw.anchor === null
          ? null
          : {
              seq: BigInt(raw.anchor.seq),
              blockNumber: BigInt(raw.anchor.blockNumber),
              blockHash: hash(raw.anchor.blockHash),
              anchorHash: hash(raw.anchor.anchorHash),
            },
      fullCheckAt: raw.fullCheckAt === null ? null : Date.parse(raw.fullCheckAt),
    };
    if (state.fullCheckAt !== null && Number.isNaN(state.fullCheckAt)) throw new Error("fullCheckAt is not a date");
    if (state.baseChainId !== expected.baseChainId || state.contract.toLowerCase() !== expected.contract.toLowerCase()) {
      return {
        warning: `${path} is for contract ${state.contract} on Base chain ${state.baseChainId}, not ${expected.contract} on ${expected.baseChainId}`,
      };
    }
    return { state };
  } catch (e) {
    return { warning: `${path} is damaged: ${(e as Error).message}` };
  }
}

/** Write to a temporary file, then rename: a crash leaves the old file or the new one, never half of one. */
export function saveState(path: string, state: WatchState): void {
  const a = state.anchor;
  const text = JSON.stringify(
    {
      version: VERSION,
      baseChainId: state.baseChainId.toString(),
      contract: state.contract,
      anchor: a && {
        seq: a.seq.toString(),
        blockNumber: a.blockNumber.toString(),
        blockHash: a.blockHash,
        anchorHash: a.anchorHash,
      },
      fullCheckAt: state.fullCheckAt === null ? null : new Date(state.fullCheckAt).toISOString(),
    },
    null,
    2,
  );
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text + "\n");
  renameSync(tmp, path);
}

function hash(v: unknown): string {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${String(v)} is not a hash`);
  return v;
}

export interface WatcherOptions {
  baseChainId: bigint;
  /** The anchor contract's address. */
  contract: string;
  alerter: Alerter;
  /** Alert if no new anchor became final for this long. */
  maxLagMs: number;
  /**
   * How often to check the whole chain from genesis again, beside the normal
   * checks. Resuming from a saved anchor only checks what is new, so without it
   * a change to old blocks would go unnoticed.
   */
  fullEveryMs: number;
  /** Where to keep progress between runs. Without it, every start checks from genesis. */
  statePath?: string;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * `rox-verify chain --follow`: checks each new final anchor and alerts on a
 * mismatch, on lag and on repeated failures. One `tick()` is one round.
 */
export class Watcher {
  private readonly ctx: VerifyContext;
  private readonly opts: WatcherOptions;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly auditor: ChainAuditor;
  private state: WatchState;
  /** The main auditor started at genesis: its first full pass counts as a full check. */
  private readonly fromGenesisAt: number | null;
  private fullRun: Promise<void> | null = null;
  private lastProgress: number;
  private lastSeq: bigint | undefined;
  private failures = 0;

  /** @param fromSeq without saved progress, start at this anchor and trust the one before it (--from-seq). */
  constructor(ctx: VerifyContext, opts: WatcherOptions, fromSeq = 0n) {
    this.ctx = ctx;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? console.error;
    const identity = { baseChainId: opts.baseChainId, contract: opts.contract };
    let saved: WatchState | undefined;
    if (opts.statePath) {
      const { state, warning } = loadState(opts.statePath, identity);
      if (warning) this.log(`${warning}; checking from genesis`);
      saved = state;
    }
    this.state = saved ?? { ...identity, anchor: null, fullCheckAt: null };
    const a = this.state.anchor;
    this.auditor = a ? new ChainAuditor(ctx, a.seq + 1n, a) : new ChainAuditor(ctx, fromSeq);
    this.fromGenesisAt = a || fromSeq > 0n ? null : this.now();
    this.lastProgress = this.now();
    if (a) this.log(`continuing after anchor ${a.seq} (block ${a.blockNumber}), saved in ${opts.statePath}`);
  }

  /** One round. Never throws: problems become alerts, and the next round tries again. */
  async tick(): Promise<AuditResult | undefined> {
    const { alerter } = this.opts;
    let r: AuditResult;
    try {
      r = await this.auditor.advance();
    } catch (e) {
      this.failures++;
      this.log(`check failed: ${(e as Error).message}`);
      if (this.failures >= 3)
        await alerter.raise("rpc", "high", `cannot verify, ${this.failures} failures in a row: ${(e as Error).message}`);
      return undefined;
    }
    this.failures = 0;
    alerter.clear("rpc");
    if (r.status === "MISMATCH") {
      await alerter.raise(
        "mismatch",
        "critical",
        `RoxChain does not match its anchors at block ${r.mismatch!.block}: ${r.mismatch!.reason}`,
      );
      return r;
    }
    alerter.clear("mismatch");
    if (r.nextSeq !== this.lastSeq) {
      this.lastSeq = r.nextSeq;
      this.lastProgress = this.now();
      alerter.clear("lag");
    } else if (this.now() - this.lastProgress > this.opts.maxLagMs) {
      await alerter.raise("lag", "high", `no new final anchor for ${Math.round((this.now() - this.lastProgress) / 60_000)} minutes`);
    }
    if (this.fromGenesisAt !== null && this.state.fullCheckAt === null && r.status === "VERIFIED") {
      this.state.fullCheckAt = this.fromGenesisAt;
    }
    this.state.anchor = this.auditor.lastChecked ?? null;
    await this.save();
    this.startFullCheckIfDue();
    return r;
  }

  /** The full check from genesis that is running, if any. For tests and shutdown. */
  fullCheck(): Promise<void> | null {
    return this.fullRun;
  }

  private startFullCheckIfDue(): void {
    const last = this.state.fullCheckAt;
    // Never passed: due now, unless the main check itself is the one from genesis.
    const due = last === null ? this.fromGenesisAt === null : this.now() - last >= this.opts.fullEveryMs;
    if (this.fullRun || !due) return;
    const started = this.now();
    this.log("starting the periodic full check from genesis");
    this.fullRun = new ChainAuditor(this.ctx)
      .advance()
      .then(async (r) => {
        if (r.status === "MISMATCH") {
          await this.opts.alerter.raise(
            "full-mismatch",
            "critical",
            `the full check from genesis found that RoxChain does not match its anchors at block ${r.mismatch!.block}: ${r.mismatch!.reason}`,
          );
          return; // not marked as passed: it runs again next round, and alerts while it fails
        }
        this.opts.alerter.clear("full-mismatch");
        this.state.fullCheckAt = started;
        await this.save();
        this.log(`full check from genesis passed: ${r.nextSeq} anchors`);
      })
      .catch((e: Error) => this.log(`full check from genesis failed, trying again next round: ${e.message}`))
      .finally(() => {
        this.fullRun = null;
      });
  }

  private async save(): Promise<void> {
    if (!this.opts.statePath) return;
    try {
      saveState(this.opts.statePath, this.state);
      this.opts.alerter.clear("state");
    } catch (e) {
      await this.opts.alerter.raise(
        "state",
        "high",
        `cannot save progress to ${this.opts.statePath}: ${(e as Error).message}. A restart would check from genesis`,
      );
    }
  }
}
