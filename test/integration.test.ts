/**
 * Real Besu devnet, real contract on anvil, real Postgres, the shipped CLI.
 * Run through tools/integration.sh, which sets the environment.
 *
 * RoxCustody is NOT covered: anchors are sent with anvil's public dev keys by a
 * signer that exists only in this file.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Contract, ContractFactory, JsonRpcProvider, NonceManager, Wallet } from 'ethers';
import { Alerter, AnchorReader, JsonRpc, ROXCHAIN_ANCHOR_ABI, encodeAnchorCall } from '../packages/core/src/index.ts';
import { parseValidators } from '../packages/relayer/src/config.ts';
import { Relayer, checkSetup } from '../packages/relayer/src/relayer.ts';
import type { AnchorSigner, SubmissionStatus } from '../packages/relayer/src/signer.ts';
import { PgStore } from '../packages/relayer/src/store.ts';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set; run tools/integration.sh`);
  return v;
};
const contract = env('ANCHOR_CONTRACT');
const validators = parseValidators(env('ROX_VALIDATORS'));
const provider = new JsonRpcProvider(env('BASE_RPC_URL'), undefined, { cacheTimeout: -1 });
const rox = new JsonRpc(env('ROX_RPC_URL'));
const anchors = new AnchorReader(new JsonRpc(env('BASE_RPC_URL')), contract);

class AnvilKeySigner implements AnchorSigner {
  sent = new Map<string, string>();
  private readonly wallet: Wallet;
  private readonly sender: NonceManager;
  constructor(key: string) {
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
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt) return { state: 'broadcast', txHash };
    return { state: receipt.status === 1 ? 'mined' : 'failed', txHash };
  }
  async address() {
    return this.wallet.address;
  }
}

const servers: Server[] = [];
async function serve(handler: RequestListener): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
async function bodyOf(req: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

/** A RoxChain node that lies about one block. */
const lyingNode = (badBlock: number) =>
  serve(async (req, res) => {
    const upstream = await fetch(env('ROX_RPC_URL'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: await bodyOf(req),
    });
    const replies = (await upstream.json()) as { result: { number?: string; gasUsed?: string } }[];
    for (const r of replies) if (r.result?.number === '0x' + badBlock.toString(16)) r.result.gasUsed = '0x5208';
    res.end(JSON.stringify(replies));
  });

function cli(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', ['dist/rox-verify.mjs', ...args], { env: { ...process.env, ...extraEnv } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

let store = await openStore();
function openStore() {
  return PgStore.open(env('TEST_DATABASE_URL'), `84532:${contract.toLowerCase()}`, (e) => {
    throw e;
  });
}
after(async () => {
  await store.close();
  servers.forEach((s) => s.close());
  provider.destroy();
});

const makeRelayer = (signer: AnchorSigner) =>
  new Relayer({
    rox, anchors, store, signer, alerter: new Alerter('integration'),
    settings: {
      baseChainId: 84532n, contract, intervalMs: 3000, safetyMargin: 2n, maxWindow: 1000n,
      stuckAfterMs: 60_000, lagAfterMs: 120_000, validators,
    },
  });
async function runUntil(relayer: Relayer, done: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 120; i++) {
    await relayer.tick();
    assert.equal(relayer.state.halted, null);
    if (await done()) return;
    await sleep(300);
  }
  throw new Error('the relayer did not get there in time');
}
const finalizedUpTo = (seq: bigint) => async () => (await store.get(seq))?.status === 'FINALIZED';

const signer = new AnvilKeySigner(env('TEST_SUBMITTER_KEY'));

test('the relayer anchors and finalizes several windows', async () => {
  await checkSetup(rox, anchors, { roxChainId: 1337n, maxWindow: 1000n });
  await runUntil(makeRelayer(signer), finalizedUpTo(2n));
  assert.ok((await anchors.snapshot('finalized'))!.nextSeq >= 3n);
});

test('it resumes after a restart without a duplicate', async () => {
  const next = (await anchors.snapshot('latest'))!.nextSeq;
  const first = makeRelayer(signer);
  for (let i = 0; i < 100 && !(await store.get(next)); i++) {
    await first.tick();
    await sleep(100);
  }
  await store.close(); // the process dies with an anchor in flight
  store = await openStore();
  await runUntil(makeRelayer(signer), finalizedUpTo(next));
  const row = (await store.get(next))!;
  assert.equal(row.attempt, 0);
  const hashes = [...signer.sent.values()];
  const receipts = await Promise.all(hashes.map((h) => provider.getTransactionReceipt(h)));
  assert.ok(receipts.every((r) => r === null || r.status === 1), 'no reverted duplicate');
});

test('the admin rotates the submitter and the sequence continues', async () => {
  const fallback = new AnvilKeySigner(env('TEST_FALLBACK_KEY'));
  // Let the old signer's anchor land first, as the runbook says.
  await runUntil(makeRelayer(signer), async () => (await store.open()).length === 0);
  const admin = new Contract(contract, ROXCHAIN_ANCHOR_ABI, new Wallet(env('TEST_ADMIN_KEY'), provider));
  await (await admin.getFunction('setSubmitter')(await fallback.address())).wait();
  const before = signer.sent.size;
  const next = (await anchors.snapshot('latest'))!.nextSeq;
  const old = makeRelayer(signer);
  await old.tick();
  assert.equal(signer.sent.size, before, 'the old signer sends nothing');
  await runUntil(makeRelayer(fallback), finalizedUpTo(next));
});

test('rox-verify: verdicts and exit codes', async () => {
  const last = (await anchors.snapshot('finalized'))!.lastBlockNumber;
  const hash = (await rox.header(3n)).hash;
  const cases: [string[], number, RegExp][] = [
    [['block', '3'], 0, /^VERIFIED: block 3/],
    [['block', '3', '--hash', hash], 0, /^VERIFIED/],
    [['block', '3', '--hash', '0x' + '00'.repeat(32)], 1, /^WRONG_HASH/],
    [['range', '0', String(last)], 0, /^VERIFIED: blocks 0/],
    [['block', '99999999'], 2, /^NOT_YET_ANCHORED/],
    [['chain'], 0, /^VERIFIED: genesis to block/],
    [['chain', '--from-seq', '1'], 0, /^VERIFIED: anchor 1 to block/],
    [['anchors', '--limit', '2'], 0, /final/],
  ];
  for (const [args, code, out] of cases) {
    const r = await cli(args);
    assert.equal(r.code, code, `${args.join(' ')}: ${r.out}${r.err}`);
    assert.match(r.out, out);
  }
  assert.equal((await cli(['block', '3'], { ROX_RPC_URL: env('BASE_RPC_URL') })).code, 3, 'wrong network');
  assert.equal((await cli(['block', '3'], { ANCHOR_CONTRACT: '0x' + '42'.repeat(20) })).code, 3, 'no contract');
  assert.equal((await cli(['block', 'x'])).code, 3, 'bad argument');
  assert.equal(JSON.parse((await cli(['block', '3', '--json'])).out).status, 'VERIFIED');
});

test('rox-verify catches a lying node, and the watcher alerts about it', async () => {
  const ROX_RPC_URL = await lyingNode(4);
  assert.equal((await cli(['block', '3'], { ROX_RPC_URL })).code, 1);
  assert.equal((await cli(['chain'], { ROX_RPC_URL })).code, 1);

  const alerts: { severity: string; key: string }[] = [];
  const hook = await serve(async (req, res) => {
    alerts.push(JSON.parse(await bodyOf(req)));
    res.end();
  });
  const watcher = spawn('node', ['dist/rox-verify.mjs', 'chain', '--follow', '--interval', '1', '--webhook', hook], {
    env: { ...process.env, ROX_RPC_URL }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && alerts.length === 0; i++) await sleep(200);
  await sleep(2500);
  const closed = new Promise((r) => watcher.on('close', r));
  watcher.kill('SIGTERM');
  assert.equal(await closed, 0, 'stops cleanly');
  assert.deepEqual(alerts.map((a) => [a.key, a.severity]), [['mismatch', 'critical']], 'one alert, not one per check');
});

test('relayer dry run prints the next anchor and refuses to submit', async () => {
  const run = (args: string[], extra: Record<string, string> = {}) =>
    new Promise<{ code: number | null; text: string }>((resolve) => {
      const c = spawn('node', ['dist/relayer.mjs', ...args], { env: { ...process.env, ...extra } });
      let text = '';
      c.stdout.on('data', (d) => (text += d));
      c.stderr.on('data', (d) => (text += d));
      c.on('close', (code) => resolve({ code, text }));
    });
  // Without a new block behind the safety margin there is nothing to print.
  const { lastBlockNumber } = (await anchors.snapshot('latest'))!;
  for (let i = 0; i < 60 && (await rox.blockNumber()) <= lastBlockNumber + 2n; i++) await sleep(500);
  const dry = await run(['--dry-run']);
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /callData +0x/);
  assert.match(dry.text, /a quorum of the trusted validators signed/);
  assert.match((await run(['--dry-run'], { ROX_VALIDATORS: '' })).text, /NOT CHECKED/);
  const stranger = '0:0x' + '42'.repeat(20);
  assert.equal((await run(['--dry-run'], { ROX_VALIDATORS: stranger })).code, 1, 'wrong validators');
  assert.match((await run([])).text, /anchoring is off/);
  assert.match((await run([], { ANCHORING_ENABLED: 'true' })).text, /CUSTODY_API_URL, CUSTODY_API_KEY and CUSTODY_WALLET_ID are required/);
});

// Last: it spoils the contract the other tests use. Follows "Replace the contract" in docs/guide.md.
test('after a false anchor: the relayer halts, and a replacement contract takes over', async () => {
  const thief = new AnvilKeySigner(env('TEST_FALLBACK_KEY')); // the submitter since the rotation test
  await runUntil(makeRelayer(thief), async () => (await store.open()).length === 0);
  const good = (await anchors.snapshot('latest'))!;
  const blockNumber = good.lastBlockNumber + 1n;
  const callData = encodeAnchorCall({
    seq: good.nextSeq, blockNumber, blockHash: '0x' + '66'.repeat(32), windowRoot: '0x' + '77'.repeat(32),
  });
  await provider.waitForTransaction((await thief.submit({ to: contract, callData, idempotencyKey: 'thief' })).submissionId);

  const honest = makeRelayer(thief);
  for (let i = 0; i < 60 && !honest.state.halted; i++) {
    await honest.tick();
    await sleep(500);
  }
  assert.match(honest.state.halted!, /does not link/);

  // 1. Cut the thief off.
  const admin = new Wallet(env('TEST_ADMIN_KEY'), provider);
  const old = new Contract(contract, ROXCHAIN_ANCHOR_ABI, admin);
  await (await old.getFunction('setSubmitter')(admin.address)).wait();
  // 2. Find the last good anchor.
  for (let i = 0; i < 60 && (await anchors.snapshot('finalized'))!.nextSeq <= good.nextSeq; i++) await sleep(500);
  const audit = await cli(['chain']);
  assert.equal(audit.code, 1, audit.out + audit.err);
  assert.match(audit.out, new RegExp(`anchor ${good.nextSeq}, block ${blockNumber}[^]*to block ${good.lastBlockNumber} checked out`));
  assert.equal((await cli(['range', '0', String(good.lastBlockNumber)])).code, 0, 'the old contract still proves its good part');
  // 3. Deploy a new contract with a new submitter.
  const signer = new AnvilKeySigner(env('TEST_SUBMITTER_KEY'));
  const artifact = JSON.parse(readFileSync('contracts/out/RoxChainAnchor.sol/RoxChainAnchor.json', 'utf8'));
  const deployed = await new ContractFactory(artifact.abi, artifact.bytecode.object, admin).deploy(
    good.roxChainId, good.roxGenesisHash, 10_000n, admin.address, await signer.address(),
  );
  await deployed.waitForDeployment();
  const replacement = await deployed.getAddress();
  // 4. Anchor again from block 0, with the same database.
  const newStore = await PgStore.open(env('TEST_DATABASE_URL'), `84532:${replacement.toLowerCase()}`, (e) => {
    throw e;
  });
  try {
    const relayer = new Relayer({
      rox, anchors: new AnchorReader(new JsonRpc(env('BASE_RPC_URL')), replacement), store: newStore, signer,
      alerter: new Alerter('integration'),
      settings: {
        baseChainId: 84532n, contract: replacement, intervalMs: 3000, safetyMargin: 2n, maxWindow: 1000n,
        stuckAfterMs: 60_000, lagAfterMs: 120_000, validators,
      },
    });
    await runUntil(relayer, async () => (await newStore.get(0n))?.status === 'FINALIZED');
  } finally {
    await newStore.close();
  }
  const again = await cli(['range', '0', String(blockNumber)], { ANCHOR_CONTRACT: replacement });
  assert.equal(again.code, 0, again.out + again.err);
  assert.equal((await cli(['chain'], { ANCHOR_CONTRACT: replacement })).code, 0);
});
