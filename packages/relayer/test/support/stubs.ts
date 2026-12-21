import { roxChainAnchorInterface } from '../../../core/src/index.ts';
import { FakeAnchors, SUBMITTER } from '../../../core/test/support/fakes.ts';
import { IdempotencyConflict } from '../../src/signer.ts';
import type { AnchorSigner, Submission, SubmissionStatus } from '../../src/signer.ts';

/**
 * Scripted signer for state-machine tests. It follows the AnchorSigner contract,
 * which was read from RoxCustody's source: a known key with the same call returns
 * the existing submission, with another call it is refused. It is NOT a model of
 * RoxCustody, whose behaviour is tested against the real service.
 */
export class ScriptedSigner implements AnchorSigner {
  submissions: { id: string; key: string; callData: string; status: SubmissionStatus }[] = [];
  /** Throw on the next submit, before or after accepting the request. */
  crash: 'before' | 'after' | null = null;
  who = SUBMITTER;
  private readonly anchors: FakeAnchors;

  constructor(anchors: FakeAnchors) {
    this.anchors = anchors;
  }

  async submit(req: { to: string; callData: string; idempotencyKey: string }): Promise<Submission> {
    const crash = this.crash;
    this.crash = null;
    if (crash === 'before') throw new Error('signer unreachable');
    let s = this.submissions.find((x) => x.key === req.idempotencyKey);
    if (s && s.callData !== req.callData) throw new IdempotencyConflict('409 idempotency key does not match');
    if (!s) {
      s = { id: `sub-${this.submissions.length}`, key: req.idempotencyKey, callData: req.callData, status: { state: 'pending' } };
      this.submissions.push(s);
    }
    if (crash === 'after') throw new Error('timeout after accepting');
    return { id: s.id, status: s.status };
  }
  async hasUnfinished() {
    return this.submissions.some((s) => !['mined', 'failed'].includes(s.status.state));
  }
  async address() {
    return this.who;
  }

  /** Execute the newest submission on the fake contract. */
  mine(): void {
    const s = this.submissions.at(-1)!;
    const [seq, blockNumber, blockHash] = roxChainAnchorInterface.decodeFunctionData('anchor', s.callData);
    if (seq !== BigInt(this.anchors.list.length)) {
      s.status = { state: 'failed', detail: 'WrongSeq' };
      return;
    }
    this.anchors.append(blockNumber, blockHash);
    s.status = { state: 'mined', txHash: '0x' + '11'.repeat(32) };
  }
}
