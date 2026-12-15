/**
 * Rehearsal of RoxChain after block 3,500,000: a block per second when there
 * are transactions, a block per minute when idle. The devnet imitates it with
 * IDLE_SECONDS between idle blocks (devnet/qbftConfigFile.idle.json).
 *
 * Checks that anchors keep coming on time with only a few blocks each, that
 * neither the relayer nor the watcher raises a false alert, and that both still
 * alert when anchoring really stops. Run through tools/idle-rehearsal.sh.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { JsonRpcProvider, Wallet } from 'ethers';
import { Alerter, AnchorReader, JsonRpc } from '../packages/core/src/index.ts';
import type { AlertSeverity } from '../packages/core/src/index.ts';
import { parseValidators } from '../packages/relayer/src/config.ts';
import { Relayer } from '../packages/relayer/src/relayer.ts';
import { MemoryStore } from '../packages/relayer/test/support/stubs.ts';
import { AnvilKeySigner } from './support/anvil-signer.ts';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set; run tools/idle-rehearsal.sh`);
  return v;
};
const IDLE_SECONDS = Number(env('IDLE_SECONDS'));
const INTERVAL_MS = 10_000;
const LAG_AFTER_MS = 30_000;
const contract = env('ANCHOR_CONTRACT');
const rox = new JsonRpc(env('ROX_RPC_URL'));
const anchors = new AnchorReader(new JsonRpc(env('BASE_RPC_URL')), contract);
const base = new JsonRpcProvider(env('BASE_RPC_URL'), undefined, { cacheTimeout: -1 });
const roxProvider = new JsonRpcProvider(env('ROX_RPC_URL'), undefined, { cacheTimeout: -1, staticNetwork: true, pollingInterval: 100 });
after(() => {
  base.destroy();
  roxProvider.destroy();
});

class RecordingAlerter extends Alerter {
  raised: string[] = [];
  override async raise(key: string, _severity: AlertSeverity, message: string): Promise<void> {
    this.raised.push(`${key}: ${message}`);
  }
}

const timestamp = async (n: number) => Number((await rox.call<{ timestamp: string }>('eth_getBlockByNumber', ['0x' + n.toString(16), false])).timestamp);

test('idle blocks come every IDLE_SECONDS, and a transaction gets a block at once', async () => {
  const head = Number(await rox.blockNumber());
  const gaps: number[] = [];
  for (let n = head - 4; n <= head; n++) gaps.push((await timestamp(n)) - (await timestamp(n - 1)));
  // A slow consensus round can stretch a gap, as on any QBFT network; none may be shorter.
  assert.ok(gaps.every((g) => g >= IDLE_SECONDS), `gaps between idle blocks: ${gaps.join(', ')}`);
  assert.ok(gaps.filter((g) => g === IDLE_SECONDS).length >= 3, `gaps between idle blocks: ${gaps.join(', ')}`);

  // Zero base fee and a minimum gas price of 0: a new, empty account can send.
  const sender = Wallet.createRandom().connect(roxProvider);
  const sent = Date.now();
  const tx = await sender.sendTransaction({ to: sender.address, value: 0, gasPrice: 0, type: 0 });
  await tx.wait(1, 20_000);
  const waited = Date.now() - sent;
  assert.ok(waited < 3_000, `the transaction waited ${waited} ms for a block`);
});

test('anchors keep coming on time, without false alerts; both alert when anchoring stops', async () => {
  const webhook: string[] = [];
  const hook = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    webhook.push((JSON.parse(body) as { key: string; text: string }).text);
    res.end();
  });
  await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
  const watcher = spawn(
    'node',
    ['dist/rox-verify.mjs', 'chain', '--follow', '--interval', '2', '--max-lag', '1', '--webhook', `http://127.0.0.1:${(hook.address() as AddressInfo).port}`],
    { env: process.env, stdio: 'ignore' },
  );
  try {
    const alerter = new RecordingAlerter('idle');
    const signer = new (class extends AnvilKeySigner {
      down = false;
      override async submit(req: { to: string; callData: string; idempotencyKey: string }) {
        if (this.down) throw new Error('custody is down');
        return super.submit(req);
      }
    })(env('TEST_SUBMITTER_KEY'), base);
    const relayer = new Relayer({
      rox, anchors, store: new MemoryStore(), alerter, signer,
      settings: {
        baseChainId: 84532n, contract, intervalMs: INTERVAL_MS, safetyMargin: 1n, maxWindow: 1000n,
        stuckAfterMs: 60_000, lagAfterMs: LAG_AFTER_MS, validators: parseValidators(env('ROX_VALIDATORS')),
      },
    });

    // Phase 1: longer than the watcher's one-minute lag limit.
    const landed: { at: number; seq: bigint }[] = [];
    const start = (await anchors.snapshot('latest'))!.nextSeq;
    const until = Date.now() + 80_000;
    while (Date.now() < until) {
      await relayer.tick();
      assert.equal(relayer.state.halted, null);
      const seq = relayer.state.nextSeq!;
      if (landed.at(-1)?.seq !== seq) landed.push({ at: Date.now(), seq });
      await sleep(500);
    }
    const snap = (await anchors.snapshot('latest'))!;
    const made = await anchors.anchors(start, snap.nextSeq - 1n, snap.baseBlock);
    assert.ok(made.length >= 5, `${made.length} anchors in 80 s`);
    const sizes = made.slice(1).map((a, i) => Number(a.blockNumber - made[i]!.blockNumber));
    const most = Math.ceil((INTERVAL_MS / 1000 + 2 * IDLE_SECONDS) / IDLE_SECONDS) + 1;
    assert.ok(sizes.every((s) => s >= 1 && s <= most), `blocks per anchor: ${sizes.join(', ')}`);
    const gaps = landed.slice(2).map((l, i) => l.at - landed[i + 1]!.at);
    assert.ok(gaps.every((g) => g < INTERVAL_MS + 3 * IDLE_SECONDS * 1000), `ms between anchors: ${gaps.join(', ')}`);
    assert.equal(alerter.raised.length, 0, `relayer alerts while the chain is idle: ${alerter.raised.join(' | ')}`);
    assert.equal(webhook.length, 0, `watcher alerts while the chain is idle: ${webhook.join(' | ')}`);

    // Phase 2: the signer stops working. Both must notice.
    signer.down = true;
    const deadline = Date.now() + 100_000;
    while (Date.now() < deadline && !(alerter.raised.some((a) => a.startsWith('lag:')) && webhook.some((w) => w.includes('no new final anchor')))) {
      await relayer.tick();
      await sleep(500);
    }
    assert.ok(alerter.raised.some((a) => a.startsWith('lag:')), `relayer alerts: ${alerter.raised.join(' | ')}`);
    assert.ok(webhook.some((w) => w.includes('no new final anchor')), `watcher alerts: ${webhook.join(' | ')}`);
  } finally {
    watcher.kill();
    hook.close();
  }
});
