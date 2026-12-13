/**
 * Whoever signs and sends anchors. Production uses RoxCustody (CustodySigner).
 * The relayer treats everything reported here as a hint: whether an anchor
 * landed is decided only by reading the contract on Base.
 */
export interface AnchorSigner {
  /**
   * Submit the call. Repeating the same idempotencyKey with the same call
   * MUST return the original submission instead of sending a second one.
   */
  submit(req: { to: string; callData: string; idempotencyKey: string }): Promise<{ submissionId: string }>;
  getStatus(submissionId: string): Promise<SubmissionStatus>;
  /** The address that appears as msg.sender; must equal contract.submitter(). */
  address(): Promise<string>;
}

export interface SubmissionStatus {
  /** `unknown`: a status the relayer must not act on, e.g. a compliance hold. */
  state: 'pending' | 'broadcast' | 'mined' | 'failed' | 'unknown';
  txHash?: string | undefined;
  detail?: string | undefined;
}
