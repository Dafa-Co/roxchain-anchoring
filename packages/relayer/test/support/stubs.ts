import { roxChainAnchorInterface } from '../../../core/src/index.ts';
import { FakeAnchors, SUBMITTER } from '../../../core/test/support/fakes.ts';
import type { AnchorSigner, SubmissionStatus } from '../../src/signer.ts';
import type { AnchorPatch, AnchorRow, AnchorStore, NewAnchor } from '../../src/store.ts';

export class MemoryStore implements AnchorStore {
  rows = new Map<bigint, AnchorRow>();
  async insert(a: NewAnchor) {
    if (this.rows.has(a.seq)) throw new Error('duplicate seq');
    this.rows.set(a.seq, {
      ...a, status: 'PREPARED', attempt: 0, submissionId: null, txHash: null, lastError: null,
      notBefore: null, submittedAt: null, finalizedAt: null,
    });
  }
  async update(seq: bigint, patch: AnchorPatch) {
    const row = this.rows.get(seq);
    if (!row) throw new Error('not stored');
    this.rows.set(seq, { ...row, ...patch });
  }
  async get(seq: bigint) {
    return this.rows.get(seq) ?? null;
  }
  async latest() {
    return [...this.rows.values()].sort((a, b) => Number(b.seq - a.seq))[0] ?? null;
  }
  async open() {
    return [...this.rows.values()].filter((r) => r.status !== 'FINALIZED').sort((a, b) => Number(a.seq - b.seq));
  }
}

/**
 * Scripted signer for state-machine tests. It only follows the AnchorSigner
 * contract; it is NOT a model of RoxCustody, whose behaviour is tested against
 * the real service.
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

  async submit(req: { to: string; callData: string; idempotencyKey: string }) {
    const crash = this.crash;
    this.crash = null;
    if (crash === 'before') throw new Error('signer unreachable');
    let s = this.submissions.find((x) => x.key === req.idempotencyKey);
    if (s && s.callData !== req.callData) throw new Error('409 idempotency conflict');
    if (!s) {
      s = { id: `sub-${this.submissions.length}`, key: req.idempotencyKey, callData: req.callData, status: { state: 'pending' } };
      this.submissions.push(s);
    }
    if (crash === 'after') throw new Error('timeout after accepting');
    return { submissionId: s.id };
  }
  async getStatus(id: string) {
    return this.submissions.find((s) => s.id === id)!.status;
  }
  async address() {
    return this.who;
  }

  /** Execute the newest submission on the fake contract. */
  mine(): void {
    const s = this.submissions.at(-1)!;
    const [seq, blockNumber, blockHash, windowRoot] = roxChainAnchorInterface.decodeFunctionData('anchor', s.callData);
    if (seq !== BigInt(this.anchors.list.length)) {
      s.status = { state: 'failed', detail: 'WrongSeq' };
      return;
    }
    this.anchors.append(blockNumber, blockHash, windowRoot);
    s.status = { state: 'mined', txHash: '0x' + '11'.repeat(32) };
  }
}
