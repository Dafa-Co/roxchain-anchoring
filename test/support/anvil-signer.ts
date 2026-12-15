import { NonceManager, Wallet } from 'ethers';
import type { JsonRpcProvider } from 'ethers';
import type { AnchorSigner, SubmissionStatus } from '../../packages/relayer/src/signer.ts';

/**
 * Sends anchors with one of anvil's public dev keys, in place of RoxCustody.
 * For the integration tests only.
 */
export class AnvilKeySigner implements AnchorSigner {
  sent = new Map<string, string>();
  private readonly provider: JsonRpcProvider;
  private readonly wallet: Wallet;
  private readonly sender: NonceManager;
  constructor(key: string, provider: JsonRpcProvider) {
    this.provider = provider;
    this.wallet = new Wallet(key, provider);
    this.sender = new NonceManager(this.wallet);
  }
  async submit(req: { to: string; callData: string; idempotencyKey: string }) {
    let hash = this.sent.get(req.idempotencyKey);
    if (!hash) {
      hash = (await this.sender.sendTransaction({ to: req.to, data: req.callData })).hash;
      this.sent.set(req.idempotencyKey, hash);
    }
    return { submissionId: hash };
  }
  async getStatus(txHash: string): Promise<SubmissionStatus> {
    const receipt = await this.provider.getTransactionReceipt(txHash);
    if (!receipt) return { state: 'broadcast', txHash };
    return { state: receipt.status === 1 ? 'mined' : 'failed', txHash };
  }
  async address() {
    return this.wallet.address;
  }
}
