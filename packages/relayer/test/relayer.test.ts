import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SigningKey, id, keccak256 } from 'ethers';
import { Alerter, computeQbftBlockHash } from '../../core/src/index.ts';
import type { AlertSeverity, ValidatorSet } from '../../core/src/index.ts';
import { FakeAnchors, FakeRox, VALIDATORS, addressesOf, nameValidators, seal } from '../../core/test/support/fakes.ts';
import { planWindow } from '../src/builder.ts';
import { loadConfig, parseValidators } from '../src/config.ts';
import { mapCustodyStatus } from '../src/custody-signer.ts';
import { renderMetrics } from '../src/http.ts';
import { Relayer, checkSetup } from '../src/relayer.ts';
import type { RelayerSettings } from '../src/relayer.ts';
import { ScriptedSigner } from './support/stubs.ts';

console.log = () => {};
console.error = () => {};

const MIN = 60_000;
const KEY = `roxchain-anchor:84532:0x${'c0'.repeat(20)}`;

class RecordingAlerter extends Alerter {
  raised: { key: string; severity: AlertSeverity }[] = [];
  override async raise(key: string, severity: AlertSeverity) {
    this.raised.push({ key, severity });
  }
  has = (prefix: string) => this.raised.some((r) => r.key.startsWith(prefix));
}

/**
 * Blocks one second apart from block 1 (genesis is at time 0), 10-second epochs:
 * genesis is anchored already, the next windows are 1-9, 10-19, 20-29 ...
 * Each is known once the first block of the next epoch exists.
 */
function setup(opts: { blocks?: number; validators?: ValidatorSet[]; settings?: Partial<RelayerSettings> } = {}) {
  const rox = new FakeRox(opts.blocks ?? 13);
  const anchors = new FakeAnchors(rox.blocks[0]!.hash);
  anchors.anchorTo(rox, 0);
  const signer = new ScriptedSigner(anchors);
  const alerter = new RecordingAlerter('test');
  const clock = { t: Date.UTC(2026, 0, 1) };
  const settings: RelayerSettings = {
    baseChainId: 84532n, contract: '0x' + 'c0'.repeat(20), epochSeconds: 10, safetyMargin: 0n,
    maxWindow: 1000n, stuckAfterMs: 15 * MIN, lagAfterMs: 60 * MIN, headerBatchSize: 4,
    validators: opts.validators ?? [{ from: 0n, validators: VALIDATORS }],
    ...opts.settings,
  };
  const start = (changes: Partial<RelayerSettings> = {}) =>
    new Relayer({ rox, anchors, signer, alerter, now: () => clock.t, settings: { ...settings, ...changes } });
  const tips = () => anchors.list.slice(1).map((a) => a.blockNumber);
  return { rox, anchors, signer, alerter, clock, start, tips };
}

const sent = (signer: ScriptedSigner) =>
  signer.submissions.map((s) => {
    const n = BigInt('0x' + s.callData.slice(74, 138));
    return `${s.key.slice(KEY.length + 1)} block ${n}`;
  });

test('anchors epoch by epoch: submitted, landed, final, then the next window', async () => {
  const { anchors, signer, rox, start, tips } = setup();
  const r = start();
  await r.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9']);
  assert.equal(signer.submissions[0]!.key, `${KEY}:1:0`);

  signer.mine();
  anchors.finalCount = 2;
  await r.tick();
  assert.equal(signer.submissions.length, 1, 'blocks 10-19 are not over until block 20 exists');
  assert.equal(r.state.finalizedBlock, 9n);

  rox.grow(8); // up to block 20
  await r.tick();
  signer.mine();
  await r.tick();
  assert.deepEqual(tips(), [9n, 19n]);
  assert.equal(r.state.halted, null);
});

test('planWindow: the end of the epoch, whatever the head', async () => {
  const rox = new FakeRox(1);
  rox.grow(40); // blocks 1-40, a second apart
  const plan = (head: bigint, lastAnchored: bigint | null, more: { maxWindow?: bigint; safetyMargin?: bigint; epochSeconds?: number } = {}) =>
    planWindow(rox, { head, lastAnchored, maxWindow: 1000n, safetyMargin: 0n, epochSeconds: 10, ...more });
  assert.deepEqual(await plan(0n, null), null, 'genesis epoch not over');
  assert.deepEqual(await plan(1n, null), { from: 0n, tip: 0n }, 'genesis is alone in its epoch');
  assert.equal(await plan(9n, 0n), null, 'block 10 does not exist yet');
  for (const head of [10n, 11n, 25n, 40n]) assert.deepEqual(await plan(head, 0n), { from: 1n, tip: 9n }, `head ${head}`);
  assert.deepEqual(await plan(40n, 9n), { from: 10n, tip: 19n });
  assert.equal(await plan(10n, 0n, { safetyMargin: 1n }), null, 'block 10 must be a margin behind the head');
  assert.deepEqual(await plan(11n, 0n, { safetyMargin: 1n }), { from: 1n, tip: 9n });
  assert.deepEqual(await plan(40n, 0n, { maxWindow: 4n }), { from: 1n, tip: 4n }, 'MAX_WINDOW cuts first');
  assert.deepEqual(await plan(40n, 4n, { maxWindow: 4n }), { from: 5n, tip: 8n });
  assert.deepEqual(await plan(40n, 8n, { maxWindow: 4n }), { from: 9n, tip: 9n }, 'then the epoch ends');
  assert.deepEqual(await plan(6n, 4n, { maxWindow: 2n }), { from: 5n, tip: 6n }, 'the cut needs no later block');
  assert.equal(await plan(0n, 0n), null, 'nothing new');
});

test('planWindow: an idle chain, a block a minute, 10-minute epochs', async () => {
  const rox = new FakeRox(2); // genesis and block 1 at 1_700_000_001
  rox.grow(30, 60);
  // Block 1 is 201 s into its epoch: blocks 1-7 end that one, then 10 blocks per epoch.
  const p = (last: bigint) => planWindow(rox, { head: 31n, lastAnchored: last, maxWindow: 1000n, safetyMargin: 0n, epochSeconds: 600 });
  assert.deepEqual(await p(0n), { from: 1n, tip: 7n });
  assert.deepEqual(await p(7n), { from: 8n, tip: 17n });
  assert.deepEqual(await p(17n), { from: 18n, tip: 27n });
  assert.equal(await p(27n), null, 'block 38 does not exist yet');
});

test('only one anchor is in flight', async () => {
  const { signer, rox, start } = setup();
  const r = start();
  await r.tick();
  rox.grow(50);
  await r.tick();
  await r.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9']);
});

test('catching up: past epochs one after another, cut at MAX_WINDOW', async () => {
  for (const [maxWindow, expected] of [[1000n, [9n, 19n, 29n]], [4n, [4n, 8n, 9n, 13n, 17n, 19n]]] as const) {
    const { signer, start, tips } = setup({ blocks: 31 });
    const r = start({ maxWindow });
    for (let i = 0; i < 12; i++) {
      await r.tick();
      if (signer.submissions.at(-1)?.status.state === 'pending') signer.mine();
    }
    assert.deepEqual(tips().slice(0, expected.length), [...expected]);
    assert.ok(tips().at(-1)! <= 29n, 'blocks 30 on wait for block 40');
  }
});

test('restart with an anchor in flight: the same key and call, no second submission', async () => {
  for (const crash of [null, 'after'] as const) {
    const { signer, rox, start } = setup();
    signer.crash = crash;
    await start().tick();
    rox.grow(20); // the chain moved on: the window must not
    const r = start();
    await r.tick();
    await r.tick();
    assert.deepEqual(sent(signer), ['1:0 block 9'], `crash ${crash}`);
    assert.equal(r.state.halted, null);
  }
});

test('landed before the restart: the next window follows', async () => {
  const { signer, rox, start, tips } = setup({ blocks: 21 });
  await start().tick();
  signer.mine();
  rox.grow(2);
  await start().tick();
  assert.deepEqual(tips(), [9n]);
  assert.deepEqual(sent(signer), ['1:0 block 9', '2:0 block 19']);
});

test('signer unreachable: alert after three failures, then the same key', async () => {
  const { signer, start, alerter } = setup();
  const r = start();
  for (let i = 0; i < 3; i++) {
    signer.crash = 'before';
    await r.tick();
  }
  assert.ok(alerter.has('errors'));
  await r.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9']);
  assert.equal(r.state.consecutiveErrors, 0);
});

test('final failure: the next key after a back-off, same call data', async () => {
  const { signer, start, alerter, clock } = setup();
  const r = start();
  await r.tick();
  signer.submissions[0]!.status = { state: 'failed', detail: 'INSUFFICIENTGASFEES' };
  await r.tick();
  assert.ok(alerter.has('failed:1:0'));
  clock.t += 29_000;
  await r.tick();
  assert.equal(signer.submissions.length, 1, 'waits for the back-off');
  clock.t += 1_000;
  await r.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9', '1:1 block 9']);
  assert.equal(signer.submissions[1]!.callData, signer.submissions[0]!.callData);

  signer.submissions[1]!.status = { state: 'failed' };
  await r.tick();
  clock.t += 59_000;
  await r.tick();
  assert.equal(signer.submissions.length, 2, 'the back-off doubles');
  clock.t += 1_000;
  await r.tick();
  assert.equal(signer.submissions.length, 3);
});

test('failures found after a restart: one short wait, then past them to a new key', async () => {
  const { signer, start, clock, alerter } = setup();
  await start().tick();
  signer.submissions[0]!.status = { state: 'failed' };
  signer.submissions.push({ ...signer.submissions[0]!, id: 'sub-1', key: `${KEY}:1:1` });
  const r = start();
  await r.tick();
  assert.equal(signer.submissions.length, 2, 'not straight after a start');
  clock.t += 30_000;
  await r.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9', '1:1 block 9', '1:2 block 9']);
  assert.ok(!alerter.has('failed:'), 'old failures are logged, not alerted again');
});

test('the signer reports failure but the anchor did land: no new attempt', async () => {
  const { signer, start, clock } = setup();
  const r = start();
  await r.tick();
  signer.mine();
  signer.submissions[0]!.status = { state: 'failed' };
  clock.t += 60 * MIN;
  await r.tick();
  assert.equal(signer.submissions.length, 1);
});

test('"mined" from the signer is not believed until Base shows it', async () => {
  const { signer, start, clock, alerter } = setup();
  const r = start();
  await r.tick();
  signer.submissions[0]!.status = { state: 'mined', txHash: '0xabc' };
  await r.tick();
  assert.equal(r.state.nextSeq, 1n);
  clock.t += 16 * MIN;
  await r.tick();
  assert.ok(alerter.has('stuck:1'));
});

test('unknown signer status: hold and alert, never a new key', async () => {
  const { signer, start, clock, alerter } = setup();
  const r = start();
  await r.tick();
  signer.submissions[0]!.status = { state: 'unknown', detail: 'COMPLIANCE_RULE' };
  clock.t += 60 * MIN;
  await r.tick();
  assert.ok(alerter.has('unknown:1'));
  assert.equal(signer.submissions.length, 1);
});

test('Base reorg before finality: followed up again with the same key', async () => {
  const { signer, start, anchors, alerter, clock } = setup();
  const r = start();
  await r.tick();
  signer.mine();
  await r.tick();
  const landed = anchors.list.pop()!;
  await r.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9'], 'the signer says mined: no new attempt');
  clock.t += 16 * MIN;
  await r.tick();
  assert.ok(alerter.has('stuck:1'));
  anchors.list.push(landed);
  anchors.finalCount = 2;
  await r.tick();
  assert.equal(r.state.finalizedBlock, 9n);
});

test('settings changed with an anchor in flight: wait for it, then the next key', async () => {
  const { signer, start, clock, alerter } = setup();
  await start().tick();
  const r = start({ epochSeconds: 5 }); // the window would now end at block 4
  await r.tick();
  assert.equal(signer.submissions.length, 1, 'the old call may still land');
  clock.t += 16 * MIN;
  await r.tick();
  assert.ok(alerter.has('conflict:1'));

  signer.submissions[0]!.status = { state: 'failed' };
  await r.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9', '1:1 block 4']);

  // And if the old call lands instead, the new one is never sent.
  const other = setup();
  await other.start().tick();
  other.signer.mine();
  const after = other.start({ epochSeconds: 5 });
  await after.tick();
  assert.deepEqual(other.tips(), [9n]);
  assert.equal(other.signer.submissions.length, 1);
});

test('one bad read: alert, read again, then anchor normally', async () => {
  const { signer, start, alerter, rox } = setup();
  const good = rox.blocks;
  rox.tamper(6, 'block');
  const r = start();
  await r.tick();
  assert.equal(r.state.halted, null);
  assert.deepEqual(alerter.raised, [{ key: 'mismatch', severity: 'high' }]);
  assert.equal(signer.submissions.length, 0);
  rox.blocks = good;
  await r.tick();
  assert.equal(r.state.halted, null);
  assert.deepEqual(sent(signer), ['1:0 block 9']);
});

test('a good read in between starts the count again', async () => {
  const { signer, start, rox } = setup();
  const r = start();
  const flip = () => {
    const good = rox.blocks;
    rox.tamper(good.length - 6, 'block');
    return () => void (rox.blocks = good);
  };
  let restore = flip();
  await r.tick();
  restore();
  await r.tick();
  signer.mine();
  rox.grow(10);
  restore = flip();
  await r.tick();
  assert.equal(r.state.halted, null, 'the first bad read since the last good one');
  restore();
  await r.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9', '2:0 block 19']);
});

test('an RPC failure between two bad reads does not start the count again', async () => {
  const { signer, start, rox } = setup();
  rox.tamper(6, 'block');
  const r = start();
  await r.tick();
  rox.down = true;
  await r.tick();
  assert.equal(r.state.halted, null);
  rox.down = false;
  await r.tick();
  assert.ok(r.state.halted);
  assert.equal(signer.submissions.length, 0);
});

test('tampered RoxChain headers: halt, nothing submitted, stays halted', async () => {
  for (const rehash of ['none', 'block'] as const) {
    const { signer, start, alerter, rox } = setup();
    rox.tamper(6, rehash);
    const r = start();
    await r.tick();
    assert.equal(r.state.halted, null, 'read again first');
    await r.tick();
    assert.ok(r.state.halted);
    assert.ok(alerter.raised.some((a) => a.key === 'halted' && a.severity === 'critical'));
    await r.tick();
    assert.equal(signer.submissions.length, 0);
  }
});

test('history rewritten after an anchor: the next window does not link, halt', async () => {
  const { signer, start, rox } = setup();
  const r = start();
  await r.tick();
  signer.mine();
  rox.tamper(5, 'chain');
  rox.grow(10);
  await r.tick();
  await r.tick();
  assert.match(r.state.halted!, /does not link/);
  assert.equal(signer.submissions.length, 1);
});

test('a false anchor from someone else in our seq: the next window does not link, halt', async () => {
  const { start, anchors, rox } = setup();
  const r = start();
  await r.tick();
  anchors.append(9n, keccak256('0x01'));
  rox.grow(10);
  await r.tick();
  await r.tick();
  assert.match(r.state.halted!, /does not link/);
});

test('an honest anchor made elsewhere: the sequence continues from it', async () => {
  const { start, anchors, rox, signer } = setup();
  anchors.anchorTo(rox, 5);
  await start().tick();
  assert.deepEqual(sent(signer), ['2:0 block 9']);
});

test('a false chain that links but is not signed: halt, nothing sent', async () => {
  const { signer, start, rox } = setup();
  rox.tamper(6, 'chain'); // every hash and link is right; only the signatures are missing
  const r = start();
  await r.tick();
  await r.tick();
  assert.match(r.state.halted!, /block 9 is signed by 0 trusted validators, 3 are needed/);
  assert.equal(signer.submissions.length, 0);
});

test('other validators than the trusted ones: alert and hold, then continue once configured', async () => {
  const { signer, start, alerter, rox, anchors } = setup();
  const others = [1, 2, 3, 4].map((i) => new SigningKey(id(`new validator ${i}`)));
  for (let i = 8; i < rox.blocks.length; i++) {
    const h = nameValidators({ ...rox.blocks[i]!, parentHash: rox.blocks[i - 1]!.hash }, addressesOf(others));
    h.hash = computeQbftBlockHash(h);
    rox.blocks[i] = seal(h, others);
  }
  const r = start();
  rox.requested = 0;
  await r.tick();
  await r.tick();
  await r.tick();
  assert.equal(r.state.halted, null);
  assert.ok(alerter.raised.some((a) => a.key === 'validators' && a.severity === 'critical'));
  assert.equal(signer.submissions.length, 0);
  assert.ok(rox.requested <= 24, `${rox.requested} headers read: not the whole window every tick`);

  const updated = new Relayer({
    rox, anchors, signer, alerter: new RecordingAlerter('test'),
    settings: {
      baseChainId: 84532n, contract: '0x' + 'c0'.repeat(20), epochSeconds: 10, safetyMargin: 0n, maxWindow: 1000n,
      stuckAfterMs: 15 * MIN, lagAfterMs: 60 * MIN,
      validators: [{ from: 0n, validators: VALIDATORS }, { from: 8n, validators: addressesOf(others) }],
    },
  });
  await updated.tick();
  assert.deepEqual(sent(signer), ['1:0 block 9']);
});

test('the node shows a signed block first and another one in the window: halt', async () => {
  const { signer, start, rox } = setup();
  const honest = rox.blocks;
  const headers = rox.headers.bind(rox);
  rox.tamper(6, 'chain');
  const forged = rox.blocks;
  rox.headers = async (from, to) => {
    rox.blocks = from === to ? honest : forged;
    return headers(from, to);
  };
  const r = start({ headerBatchSize: 20 });
  await r.tick();
  await r.tick();
  assert.match(r.state.halted!, /two different blocks 9/);
  assert.equal(signer.submissions.length, 0);
});

test('a fake anchor for a future block: alert and hold', async () => {
  const { start, anchors, signer, alerter } = setup();
  anchors.append(1_000_000n, keccak256('0x01'));
  await start().tick();
  assert.ok(alerter.has('ahead'));
  assert.equal(signer.submissions.length, 0);
});

test('submitter rotated away from us: alert, nothing submitted', async () => {
  const { start, anchors, signer, alerter } = setup();
  anchors.submitter = '0x' + '99'.repeat(20);
  await start().tick();
  assert.ok(alerter.has('submitter'));
  assert.equal(signer.submissions.length, 0);
});

test('no finalized anchor for too long raises the lag alert', async () => {
  const { start, clock, alerter } = setup();
  const r = start();
  await r.tick();
  clock.t += 61 * MIN;
  await r.tick();
  assert.ok(alerter.has('lag'));
});

test('a halt alert that was not delivered is sent again', async (t) => {
  const { rox, anchors, signer, clock } = setup();
  let up = false;
  const post = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: up ? 200 : 500 }));
  const r = new Relayer({
    rox, anchors, signer,
    alerter: new Alerter('test', { webhookUrl: 'http://alerts.test', now: () => clock.t }),
    now: () => clock.t,
    settings: {
      baseChainId: 84532n, contract: '0x' + 'c0'.repeat(20), epochSeconds: 10, safetyMargin: 0n,
      maxWindow: 1000n, stuckAfterMs: 15 * MIN, lagAfterMs: 60 * MIN,
      validators: [{ from: 0n, validators: VALIDATORS }],
    },
  });
  const halts = () => post.mock.calls.filter((c) => JSON.parse(String(c.arguments[1]!.body)).key === 'halted').length;
  rox.tamper(6, 'block');
  await r.tick();
  await r.tick();
  assert.ok(r.state.halted);
  assert.equal(halts(), 1);
  up = true;
  await r.tick();
  assert.equal(halts(), 2, 'tried again after the failure');
  await r.tick();
  assert.equal(halts(), 2, 'delivered: not repeated yet');
  clock.t += 60 * MIN;
  await r.tick();
  assert.equal(halts(), 3, 'repeated every hour while halted');
  assert.equal(signer.submissions.length, 0);
});

test('checkSetup refuses a wrong network, genesis or window size', async () => {
  const { rox, anchors } = setup();
  await checkSetup(rox, anchors, { roxChainId: 1337n, maxWindow: 10_000n });
  await assert.rejects(checkSetup(rox, anchors, { roxChainId: 20260n, maxWindow: 10_000n }), /ROX_CHAIN_ID/);
  await assert.rejects(checkSetup(rox, anchors, { roxChainId: 1337n, maxWindow: 10_001n }), /MAX_WINDOW is 10001/);
  rox.tamper(0, 'chain');
  await assert.rejects(checkSetup(rox, anchors, { roxChainId: 1337n, maxWindow: 10_000n }), /genesis/);
});

test('config: defaults, and every problem reported at once', () => {
  const good = {
    ROX_RPC_URL: 'http://rox', ROX_CHAIN_ID: '20260', BASE_RPC_URL: 'https://base', BASE_CHAIN_ID: '8453',
    ANCHOR_CONTRACT: '0x' + 'c0'.repeat(20),
  };
  const c = loadConfig(good);
  assert.deepEqual(
    [c.enabled, c.epochSeconds, c.safetyMargin, c.maxWindow, c.httpHost, c.lockFile],
    [false, 600, 0n, 1_000n, '127.0.0.1', 'relayer.lock'],
  );
  assert.throws(
    () => loadConfig({ ...good, ROX_RPC_URL: 'ftp://x', ANCHOR_CONTRACT: '0x12', MAX_WINDOW: '0', BASE_CHAIN_ID: '' }),
    (e: Error) => ['ROX_RPC_URL', 'ANCHOR_CONTRACT', 'MAX_WINDOW', 'BASE_CHAIN_ID'].every((n) => e.message.includes(n)),
  );
  assert.equal(c.fetchAhead, 4);
  assert.equal(loadConfig({ ...good, FETCH_AHEAD: '64' }).fetchAhead, 64);
  for (const bad of ['0', '65', '2.5']) assert.throws(() => loadConfig({ ...good, FETCH_AHEAD: bad }), /FETCH_AHEAD must be/, bad);
});

test('config: validator sets', () => {
  const [a, b] = VALIDATORS as [string, string];
  assert.deepEqual(parseValidators(`0: ${a.toLowerCase()}, ${b} ;\n1200:${a}`), [
    { from: 0n, validators: [a, b] }, { from: 1200n, validators: [a] },
  ]);
  for (const bad of [a, `0:${a},${a}`, `5:${a};5:${b}`, '0:', `0:${a};`, '0:0x12']) assert.throws(() => parseValidators(bad), Error, bad);
  const env = { ROX_RPC_URL: 'http://rox', ROX_CHAIN_ID: '1', BASE_RPC_URL: 'http://base', BASE_CHAIN_ID: '2', ANCHOR_CONTRACT: '0x' + 'c0'.repeat(20) };
  assert.deepEqual(loadConfig(env).validators, []);
  assert.throws(() => loadConfig({ ...env, ROX_VALIDATORS: 'x' }), /ROX_VALIDATORS is not valid/);
});

test('config: custody settings are all or nothing', () => {
  const base = {
    ROX_RPC_URL: 'http://rox', ROX_CHAIN_ID: '1', BASE_RPC_URL: 'http://base', BASE_CHAIN_ID: '2',
    ANCHOR_CONTRACT: '0x' + 'c0'.repeat(20),
  };
  assert.equal(loadConfig(base).custody, undefined);
  assert.throws(() => loadConfig({ ...base, CUSTODY_API_KEY: 'k' }), /CUSTODY_API_URL is required[^]*CUSTODY_WALLET_ID is required/);
});

test('custody statuses: only known ones are acted on', () => {
  const state = (status: string) => mapCustodyStatus({ id: 1, status }).state;
  assert.deepEqual(['PENDING', 'BROADCASTING', 'COMPLETED'].map(state), ['pending', 'broadcast', 'mined']);
  for (const s of ['REJECTED', 'ERROR', 'INSUFFICIENTGASFEES', 'BLOCKCHAINREJECTED', 'CANCELLED']) assert.equal(state(s), 'failed');
  for (const s of ['COMPLIANCE_RULE', 'SOMETHING_NEW', 'toString']) assert.equal(state(s), 'unknown');
});

test('metrics leave out unknown values', async () => {
  const { start } = setup();
  const r = start();
  assert.doesNotMatch(renderMetrics(r.state), /rox_head/);
  await r.tick();
  assert.match(renderMetrics(r.state), /^roxanchor_rox_head_block 12$/m);
  assert.match(renderMetrics(r.state), /^roxanchor_halted 0$/m);
});
