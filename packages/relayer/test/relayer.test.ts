import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SigningKey, id, keccak256 } from 'ethers';
import { Pool } from 'pg';
import { Alerter, computeQbftBlockHash } from '../../core/src/index.ts';
import type { AlertSeverity, ValidatorSet } from '../../core/src/index.ts';
import { FakeAnchors, FakeRox, VALIDATORS, addressesOf, nameValidators, seal } from '../../core/test/support/fakes.ts';
import { planWindow } from '../src/builder.ts';
import { loadConfig, parseValidators } from '../src/config.ts';
import { mapCustodyStatus } from '../src/custody-signer.ts';
import { renderMetrics } from '../src/http.ts';
import { Relayer, checkSetup } from '../src/relayer.ts';
import { PgStore } from '../src/store.ts';
import type { AnchorStore } from '../src/store.ts';
import { MemoryStore, ScriptedSigner } from './support/stubs.ts';

console.log = () => {};
console.error = () => {};

const MIN = 60_000;
const databaseUrl = process.env.TEST_DATABASE_URL;
const opened: PgStore[] = [];
after(async () => void (await Promise.all(opened.map((s) => s.close()))));

class RecordingAlerter extends Alerter {
  raised: { key: string; severity: AlertSeverity }[] = [];
  override async raise(key: string, severity: AlertSeverity) {
    this.raised.push({ key, severity });
  }
  has = (prefix: string) => this.raised.some((r) => r.key.startsWith(prefix));
}

async function setup(store: AnchorStore, opts: { blocks?: number; maxWindow?: bigint; validators?: ValidatorSet[] } = {}) {
  const rox = new FakeRox(opts.blocks ?? 13);
  const anchors = new FakeAnchors(rox.blocks[0]!.hash);
  const signer = new ScriptedSigner(anchors);
  const alerter = new RecordingAlerter('test');
  const clock = { t: Date.UTC(2026, 0, 1) };
  const start = () =>
    new Relayer({
      rox, anchors, store, signer, alerter,
      now: () => clock.t,
      settings: {
        baseChainId: 84532n, contract: '0x' + 'c0'.repeat(20), intervalMs: 10 * MIN, safetyMargin: 2n,
        maxWindow: opts.maxWindow ?? 1000n, stuckAfterMs: 15 * MIN, lagAfterMs: 60 * MIN, headerBatchSize: 4,
        validators: opts.validators ?? [{ from: 0n, validators: VALIDATORS }],
      },
    });
  return { rox, anchors, signer, alerter, clock, store, start };
}

const backends: [string, () => Promise<AnchorStore>][] = [['memory', async () => new MemoryStore()]];
if (databaseUrl) {
  backends.push(['postgres', async () => {
    const s = await PgStore.open(databaseUrl, `test:${randomUUID()}`, () => {});
    opened.push(s);
    return s;
  }]);
}

for (const [name, makeStore] of backends) {
  const t = (title: string, fn: (store: AnchorStore) => Promise<void>) => test(`[${name}] ${title}`, async () => fn(await makeStore()));

  t('PREPARED → SUBMITTED → INCLUDED → FINALIZED, then the next window', async (store) => {
    const { anchors, signer, clock, rox, start } = await setup(store);
    const r = start();
    await r.tick();
    let row = (await store.get(0n))!;
    assert.deepEqual([row.status, row.blockNumber, row.attempt], ['SUBMITTED', 10n, 0]);
    assert.equal(signer.submissions[0]!.key, `roxchain-anchor:84532:0x${'c0'.repeat(20)}:0:0`);

    signer.mine();
    await r.tick();
    row = (await store.get(0n))!;
    assert.equal(row.status, 'INCLUDED');
    assert.equal(await store.get(1n), null, 'not due yet');

    anchors.finalCount = 1;
    await r.tick();
    assert.equal((await store.get(0n))!.status, 'FINALIZED');

    rox.grow(5);
    clock.t += 10 * MIN;
    await r.tick();
    signer.mine();
    anchors.finalCount = 2;
    await r.tick();
    row = (await store.get(1n))!;
    assert.deepEqual([row.status, row.blockNumber], ['FINALIZED', 15n]);
    assert.equal(r.state.halted, null);
    assert.equal(r.state.finalizedBlock, 15n);
  });

  t('only one anchor is in flight', async (store) => {
    const { signer, clock, rox, start } = await setup(store);
    const r = start();
    await r.tick();
    rox.grow(50);
    clock.t += 60 * MIN;
    await r.tick();
    await r.tick();
    assert.equal(signer.submissions.length, 1);
    assert.equal(await store.get(1n), null);
  });

  t('catch-up ignores the interval and respects MAX_WINDOW', async (store) => {
    const { signer, start, anchors } = await setup(store, { blocks: 40, maxWindow: 10n });
    const r = start();
    for (let i = 0; i < 6; i++) {
      await r.tick();
      if (signer.submissions.at(-1)!.status.state === 'pending') signer.mine();
    }
    // 0-9, 10-19, 20-29 right away; 30-37 fits in one window, so it waits for the interval.
    assert.deepEqual(anchors.list.map((a) => a.blockNumber), [9n, 19n, 29n]);
  });

  t('crash after submit: a restart resends the same key and call, no duplicate', async (store) => {
    const { signer, rox, start } = await setup(store);
    signer.crash = 'after';
    await start().tick();
    assert.equal((await store.get(0n))!.status, 'PREPARED');
    rox.grow(20); // the chain moved on, the stored call must not
    const r = start();
    await r.tick();
    const row = (await store.get(0n))!;
    assert.deepEqual([row.status, row.blockNumber, row.attempt], ['SUBMITTED', 10n, 0]);
    assert.equal(signer.submissions.length, 1);
  });

  t('crash after submit, and it landed before the restart', async (store) => {
    const { signer, start } = await setup(store);
    signer.crash = 'after';
    await start().tick();
    signer.mine();
    const r = start();
    await r.tick();
    assert.equal((await store.get(0n))!.status, 'INCLUDED');
    assert.equal(signer.submissions.length, 1);
    assert.equal(r.state.halted, null);
  });

  t('signer unreachable: retried with the same attempt, alert after three failures', async (store) => {
    const { signer, start, alerter } = await setup(store);
    const r = start();
    for (let i = 0; i < 3; i++) {
      signer.crash = 'before';
      await r.tick();
    }
    assert.ok(alerter.has('errors'));
    await r.tick();
    assert.equal((await store.get(0n))!.attempt, 0);
    assert.equal(signer.submissions.length, 1);
    assert.equal(r.state.consecutiveErrors, 0);
  });

  t('final failure: new key after a back-off, same call data', async (store) => {
    const { signer, start, alerter, clock } = await setup(store);
    const r = start();
    await r.tick();
    signer.submissions[0]!.status = { state: 'failed', detail: 'INSUFFICIENTGASFEES' };
    await r.tick();
    let row = (await store.get(0n))!;
    assert.deepEqual([row.status, row.attempt, row.lastError], ['PREPARED', 1, 'INSUFFICIENTGASFEES']);
    assert.ok(alerter.has('failed:0:0'));
    await r.tick();
    assert.equal(signer.submissions.length, 1, 'waits for the back-off');
    clock.t += MIN;
    await r.tick();
    row = (await store.get(0n))!;
    assert.equal(row.status, 'SUBMITTED');
    assert.match(signer.submissions[1]!.key, /:0:1$/);
    assert.equal(signer.submissions[1]!.callData, signer.submissions[0]!.callData);
  });

  t('the signer reports failure but the anchor did land: no new attempt', async (store) => {
    const { signer, start } = await setup(store);
    const r = start();
    await r.tick();
    signer.mine();
    signer.submissions[0]!.status = { state: 'failed' };
    await r.tick();
    const row = (await store.get(0n))!;
    assert.deepEqual([row.status, row.attempt], ['INCLUDED', 0]);
  });

  t('"mined" from the signer is not believed until Base shows it', async (store) => {
    const { signer, start, clock, alerter } = await setup(store);
    const r = start();
    await r.tick();
    signer.submissions[0]!.status = { state: 'mined', txHash: '0xabc' };
    await r.tick();
    const row = (await store.get(0n))!;
    assert.deepEqual([row.status, row.txHash], ['SUBMITTED', '0xabc']);
    clock.t += 16 * MIN;
    await r.tick();
    assert.ok(alerter.has('stuck:0'));
  });

  t('a signer that cannot report a status does not hide a late anchor', async (store) => {
    const { signer, start, clock, alerter } = await setup(store);
    const r = start();
    await r.tick();
    signer.getStatus = async () => {
      throw new Error('timed out');
    };
    clock.t += 16 * MIN;
    await r.tick();
    assert.ok(alerter.has('stuck:0'));
    assert.equal((await store.get(0n))!.status, 'SUBMITTED');
    assert.equal(signer.submissions.length, 1);
  });

  t('unknown signer status: hold and alert, never resubmit', async (store) => {
    const { signer, start, clock, alerter } = await setup(store);
    const r = start();
    await r.tick();
    signer.submissions[0]!.status = { state: 'unknown', detail: 'COMPLIANCE_RULE' };
    clock.t += 60 * MIN;
    await r.tick();
    assert.ok(alerter.has('unknown:0'));
    assert.equal(signer.submissions.length, 1);
  });

  t('Base reorg before finality: followed up again, lands again', async (store) => {
    const { signer, start, anchors } = await setup(store);
    const r = start();
    await r.tick();
    signer.mine();
    await r.tick();
    const landed = anchors.list.pop()!;
    await r.tick();
    assert.equal((await store.get(0n))!.status, 'SUBMITTED');
    anchors.list.push(landed);
    anchors.finalCount = 1;
    await r.tick();
    assert.equal((await store.get(0n))!.status, 'FINALIZED');
  });

  t('one bad read: alert, read again, then anchor normally', async (store) => {
    const { signer, start, alerter, rox } = await setup(store);
    const good = rox.blocks;
    rox.tamper(6, 'block');
    const r = start();
    await r.tick();
    assert.equal(r.state.halted, null);
    assert.deepEqual(alerter.raised, [{ key: 'mismatch', severity: 'high' }]);
    assert.equal(signer.submissions.length, 0);
    assert.equal(await store.get(0n), null, 'nothing was stored');
    rox.blocks = good;
    await r.tick();
    assert.equal(r.state.halted, null);
    assert.equal((await store.get(0n))!.status, 'SUBMITTED');
  });

  t('a good read in between starts the count again', async (store) => {
    const { signer, start, rox, clock } = await setup(store);
    const r = start();
    const flip = (bad: boolean) => {
      const good = rox.blocks;
      if (bad) rox.tamper(good.length - 4, 'block');
      return () => void (rox.blocks = good);
    };
    let restore = flip(true);
    await r.tick();
    restore();
    await r.tick();
    signer.mine();
    rox.grow(10);
    clock.t += 10 * MIN;
    restore = flip(true);
    await r.tick();
    assert.equal(r.state.halted, null, 'the first bad read since the last good one');
    restore();
    await r.tick();
    assert.equal((await store.get(1n))!.status, 'SUBMITTED');
  });

  t('an RPC failure between two bad reads does not start the count again', async (store) => {
    const { signer, start, rox } = await setup(store);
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

  t('tampered RoxChain headers: halt, nothing submitted, stays halted', async (store) => {
    for (const rehash of ['none', 'block'] as const) {
      const { signer, start, alerter, rox } = await setup(store);
      rox.tamper(6, rehash);
      const r = start();
      await r.tick();
      assert.equal(r.state.halted, null, 'read again first');
      await r.tick();
      assert.ok(r.state.halted);
      assert.ok(alerter.raised.some((a) => a.key === 'halted' && a.severity === 'critical'));
      await r.tick();
      assert.equal(signer.submissions.length, 0);
      assert.equal(await store.get(0n), null);
    }
  });

  t('history rewritten after an anchor: the next window does not link, halt', async (store) => {
    const { signer, start, rox, clock } = await setup(store);
    const r = start();
    await r.tick();
    signer.mine();
    rox.tamper(5, 'chain');
    rox.grow(10);
    clock.t += 10 * MIN;
    await r.tick();
    await r.tick();
    assert.match(r.state.halted!, /does not link/);
    assert.equal(signer.submissions.length, 1);
  });

  t('a false chain that links but is not signed: halt, nothing stored', async (store) => {
    const { signer, start, rox } = await setup(store);
    rox.tamper(6, 'chain'); // every hash and link is right; only the signatures are missing
    const r = start();
    await r.tick();
    await r.tick();
    assert.match(r.state.halted!, /block 10 is signed by 0 trusted validators, 3 are needed/);
    assert.equal(signer.submissions.length, 0);
    assert.equal(await store.get(0n), null);
  });

  t('other validators than the trusted ones: alert and hold, then continue once configured', async (store) => {
    const { signer, start, alerter, rox } = await setup(store);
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
    assert.equal(rox.requested, 3, 'one header per tick, not the whole window');

    const updated = (await setup(store, { validators: [{ from: 0n, validators: VALIDATORS }, { from: 8n, validators: addressesOf(others) }] })).start();
    (updated as unknown as { rox: FakeRox }).rox.blocks = rox.blocks;
    await updated.tick();
    assert.equal((await store.get(0n))!.status, 'SUBMITTED');
  });

  t('the node shows a signed block first and another one in the window: halt', async (store) => {
    const { signer, start, rox } = await setup(store);
    const honest = rox.blocks;
    const headers = rox.headers.bind(rox);
    rox.tamper(6, 'chain');
    const forged = rox.blocks;
    rox.headers = async (from, to) => {
      rox.blocks = from === to ? honest : forged;
      return headers(from, to);
    };
    const r = start();
    await r.tick();
    await r.tick();
    assert.match(r.state.halted!, /two different blocks 10/);
    assert.equal(signer.submissions.length, 0);
  });

  t('someone else filled our seq with other data: halt', async (store) => {
    const { start, anchors } = await setup(store);
    const r = start();
    await r.tick();
    anchors.append(10n, keccak256('0x01'), keccak256('0x02'));
    await r.tick();
    assert.match(r.state.halted!, /not the one we stored/);
  });

  t('a fake anchor for a future block: alert and hold', async (store) => {
    const { start, anchors, signer, alerter } = await setup(store);
    anchors.append(1_000_000n, keccak256('0x01'), keccak256('0x02'));
    await start().tick();
    assert.ok(alerter.has('ahead'));
    assert.equal(signer.submissions.length, 0);
  });

  t('lost database: warns, checks the link, continues the sequence', async (store) => {
    const { start, anchors, rox, alerter } = await setup(store);
    anchors.anchorTo(rox, 5);
    const r = start();
    await r.tick();
    assert.ok(alerter.has('foreign:0'));
    const row = (await store.get(1n))!;
    assert.deepEqual([row.status, row.blockNumber], ['SUBMITTED', 10n]);
  });

  t('submitter rotated away from us: alert, nothing submitted', async (store) => {
    const { start, anchors, signer, alerter } = await setup(store);
    anchors.submitter = '0x' + '99'.repeat(20);
    await start().tick();
    assert.ok(alerter.has('submitter'));
    assert.equal(signer.submissions.length, 0);
  });

  t('no finalized anchor for too long raises the lag alert', async (store) => {
    const { start, clock, alerter } = await setup(store);
    const r = start();
    await r.tick();
    clock.t += 61 * MIN;
    await r.tick();
    assert.ok(alerter.has('lag'));
  });
}

test('[postgres] a second relayer for the same deployment is refused', { skip: !databaseUrl }, async () => {
  const deployment = `test:${randomUUID()}`;
  const first = await PgStore.open(databaseUrl!, deployment, () => {});
  await assert.rejects(PgStore.open(databaseUrl!, deployment, () => {}), /already running/);
  await first.close();
  const again = await PgStore.open(databaseUrl!, deployment, () => {});
  await again.close();
});

test('a halt alert that was not delivered is sent again', async (t) => {
  const { rox, anchors, signer, clock, store } = await setup(new MemoryStore());
  let up = false;
  const post = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: up ? 200 : 500 }));
  const r = new Relayer({
    rox, anchors, store, signer,
    alerter: new Alerter('test', { webhookUrl: 'http://alerts.test', now: () => clock.t }),
    now: () => clock.t,
    settings: {
      baseChainId: 84532n, contract: '0x' + 'c0'.repeat(20), intervalMs: 10 * MIN, safetyMargin: 2n,
      maxWindow: 1000n, stuckAfterMs: 15 * MIN, lagAfterMs: 60 * MIN,
      validators: [{ from: 0n, validators: VALIDATORS }],
    },
  });
  const sent = () => post.mock.calls.filter((c) => JSON.parse(String(c.arguments[1]!.body)).key === 'halted').length;
  rox.tamper(6, 'block');
  await r.tick();
  await r.tick();
  assert.ok(r.state.halted);
  assert.equal(sent(), 1);
  up = true;
  await r.tick();
  assert.equal(sent(), 2, 'tried again after the failure');
  await r.tick();
  assert.equal(sent(), 2, 'delivered: not repeated yet');
  clock.t += 60 * MIN;
  await r.tick();
  assert.equal(sent(), 3, 'repeated every hour while halted');
  assert.equal(signer.submissions.length, 0);
});

test('planWindow', () => {
  const p = { safetyMargin: 2n, maxWindow: 10n };
  assert.equal(planWindow({ ...p, head: 1n, lastAnchored: null }), null);
  assert.deepEqual(planWindow({ ...p, head: 2n, lastAnchored: null }), { from: 0n, tip: 0n, behind: false });
  assert.deepEqual(planWindow({ ...p, head: 11n, lastAnchored: null }), { from: 0n, tip: 9n, behind: false });
  assert.deepEqual(planWindow({ ...p, head: 12n, lastAnchored: null }), { from: 0n, tip: 9n, behind: true });
  assert.equal(planWindow({ ...p, head: 7n, lastAnchored: 5n }), null);
  assert.deepEqual(planWindow({ ...p, head: 8n, lastAnchored: 5n }), { from: 6n, tip: 6n, behind: false });
});

test('checkSetup refuses a wrong network, genesis or window size', async () => {
  const { rox, anchors } = await setup(new MemoryStore());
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
  assert.deepEqual([c.enabled, c.intervalMs, c.safetyMargin, c.maxWindow, c.httpHost], [false, 600_000, 2n, 10_000n, '127.0.0.1']);
  assert.throws(
    () => loadConfig({ ...good, ROX_RPC_URL: 'ftp://x', ANCHOR_CONTRACT: '0x12', MAX_WINDOW: '0', BASE_CHAIN_ID: '' }),
    (e: Error) => ['ROX_RPC_URL', 'ANCHOR_CONTRACT', 'MAX_WINDOW', 'BASE_CHAIN_ID'].every((n) => e.message.includes(n)),
  );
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
  const { start } = await setup(new MemoryStore());
  const r = start();
  assert.doesNotMatch(renderMetrics(r.state), /rox_head/);
  await r.tick();
  assert.match(renderMetrics(r.state), /^roxanchor_rox_head_block 12$/m);
  assert.match(renderMetrics(r.state), /^roxanchor_halted 0$/m);
});

test('[postgres] first starts at the same moment do not collide', { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const schema = `race_${randomUUID().replaceAll('-', '')}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  const url = `${databaseUrl}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  try {
    const stores = await Promise.all([0, 1, 2, 3].map((n) => PgStore.open(url, `race:${n}`, () => {})));
    await Promise.all(stores.map((s) => s.close()));
  } finally {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }
});
