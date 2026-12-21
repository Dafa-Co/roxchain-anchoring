import { NonceManager, Wallet } from 'ethers';
import type { JsonRpcProvider } from 'ethers';
import { IdempotencyConflict } from '../../packages/relayer/src/signer.ts';
import type { AnchorSigner, Submission, SubmissionStatus } from '../../packages/relayer/src/signer.ts';

/**
 * Sends anchors with one of anvil's public dev keys, in place of RoxCustody.
 * For the integration tests only. Its memory of keys plays the part of
 * custody's database, so one instance stands for one custody across restarts.
 */
export class AnvilKeySigner implements AnchorSigner {
  sent = new Map<string, { hash: string; callData: string }>();
  private readonly provider: JsonRpcProvider;
  private readonly wallet: Wallet;
  private readonly sender: NonceManager;
  constructor(key: string, provider: JsonRpcProvider) {
    this.provider = provider;
    this.wallet = new Wallet(key, provider);
    this.sender = new NonceManager(this.wallet);
  }
  async submit(req: { to: string; callData: string; idempotencyKey: string }): Promise<Submission> {
    let tx = this.sent.get(req.idempotencyKey);
    if (tx && tx.callData !== req.callData) throw new IdempotencyConflict(`key ${req.idempotencyKey} was used for another call`);
    if (!tx) {
      tx = { hash: (await this.sender.sendTransaction({ to: req.to, data: req.callData })).hash, callData: req.callData };
      this.sent.set(req.idempotencyKey, tx);
    }
    return { id: tx.hash, status: await this.status(tx.hash) };
  }
  async hasUnfinished() {
    for (const { hash } of this.sent.values()) if ((await this.status(hash)).state === 'broadcast') return true;
    return false;
  }
  async address() {
    return this.wallet.address;
  }
  private async status(txHash: string): Promise<SubmissionStatus> {
    const receipt = await this.provider.getTransactionReceipt(txHash);
    if (!receipt) return { state: 'broadcast', txHash };
    return { state: receipt.status === 1 ? 'mined' : 'failed', txHash };
  }
}
