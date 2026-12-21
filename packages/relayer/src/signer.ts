/**
 * Whoever signs and sends anchors. Production uses RoxCustody (CustodySigner).
 * The relayer treats everything reported here as a hint: whether an anchor
 * landed is decided only by reading the contract on Base.
 *
 * The relayer keeps no database, so the signer's idempotency is what stops a
 * second transaction for one anchor: see docs/simplification-plan.md, step 4.
 */
export interface AnchorSigner {
  /**
   * Submit the call. A known idempotencyKey with the same call MUST return the
   * submission it already has, whatever its state, without sending anything.
   * A known key with a different call MUST throw {@link IdempotencyConflict}.
   */
  submit(req: { to: string; callData: string; idempotencyKey: string }): Promise<Submission>;
  /** Whether any transaction from our wallet is not finished yet. */
  hasUnfinished(): Promise<boolean>;
  /** The address that appears as msg.sender; must equal contract.submitter(). */
  address(): Promise<string>;
}

export interface Submission {
  id: string;
  status: SubmissionStatus;
}

export interface SubmissionStatus {
  /**
   * `failed` MUST be final: such a submission is never sent later.
   * `unknown`: a status the relayer must not act on, e.g. a compliance hold.
   */
  state: 'pending' | 'broadcast' | 'mined' | 'failed' | 'unknown';
  txHash?: string | undefined;
  detail?: string | undefined;
}

/** The key is already used for a different call. Nothing was sent. */
export class IdempotencyConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdempotencyConflict';
  }
}
