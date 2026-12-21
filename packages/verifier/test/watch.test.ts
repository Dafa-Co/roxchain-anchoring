import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Alerter } from '../../core/src/index.ts';
import type { AlertSeverity } from '../../core/src/index.ts';
import { FakeAnchors, FakeRox } from '../../core/test/support/fakes.ts';
import { Watcher, loadState } from '../src/watch.ts';
import type { WatcherOptions } from '../src/watch.ts';

const CONTRACT = '0x' + 'c0'.repeat(20);
const HOUR = 3_600_000;

class RecordingAlerter extends Alerter {
  raised: string[] = [];
  override async raise(key: string, _severity: AlertSeverity, _message: string): Promise<void> {
    this.raised.push(key);
  }
}

/** 60 blocks, final anchors at 10 and 20. */
function chain() {
  const rox = new FakeRox(60);
  const anchors = new FakeAnchors(rox.blocks[0]!.hash);
  anchors.anchorTo(rox, 10);
  anchors.anchorTo(rox, 20);
  return { rox, anchors };
}

function watcher(rox: FakeRox, anchors: FakeAnchors, statePath: string, opts: Partial<WatcherOptions> = {}) {
  const alerter = new RecordingAlerter('test');
  const logged: string[] = [];
  let clock = 1_000_000;
  const w = new Watcher(
    { rox, anchors, batchSize: 4 },
    {
      baseChainId: 84532n, contract: CONTRACT, alerter, maxLagMs: HOUR, fullEveryMs: 168 * HOUR,
      statePath, now: () => clock, log: (m) => logged.push(m), ...opts,
    },
  );
  return { w, alerter, logged, advance: (ms: number) => (clock += ms) };
}

const tempState = () => join(mkdtempSync(join(tmpdir(), 'rox-watch-')), 'state.json');

test('a restart continues after the saved anchor', async () => {
  const { rox, anchors } = chain();
  const path = tempState();
  const first = await watcher(rox, anchors, path).w.tick();
  assert.deepEqual([first!.status, first!.nextSeq, first!.headersChecked], ['VERIFIED', 2n, 21n]);
  assert.ok(!existsSync(`${path}.tmp`), 'no temporary file is left behind');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).anchor.seq, '1');

  anchors.anchorTo(rox, 30);
  const again = watcher(rox, anchors, path);
  const r = await again.w.tick();
  assert.deepEqual([r!.status, r!.fromSeq, r!.nextSeq, r!.headersChecked], ['VERIFIED', 2n, 3n, 10n], 'only blocks 21 to 30');
  assert.ok(again.logged.some((m) => m.includes('continuing after anchor 1')));
  assert.equal(again.w.fullCheck(), null, 'the first pass from genesis was a full check, and it is recent');
});

test('a damaged file, or one for another contract, means checking from genesis', async () => {
  const { rox, anchors } = chain();
  const path = tempState();
  const cases: [string, string][] = [
    ['{"version":1,"baseChainId":"84532"', 'damaged'],
    [JSON.stringify({ version: 1, baseChainId: '84532', contract: '0x' + 'ab'.repeat(20), anchor: null, fullCheckAt: null }), 'is for contract'],
    [JSON.stringify({ version: 1, baseChainId: '8453', contract: CONTRACT, anchor: null, fullCheckAt: null }), 'on Base chain 8453'],
    [JSON.stringify({ version: 1, baseChainId: '84532', contract: CONTRACT, anchor: { seq: '1', blockNumber: '20', blockHash: '0x12', anchorHash: '0x34' }, fullCheckAt: null }), 'damaged'],
  ];
  for (const [content, says] of cases) {
    writeFileSync(path, content);
    const { w, logged } = watcher(rox, anchors, path);
    assert.ok(logged.some((m) => m.includes(says) && m.includes('checking from genesis')), `${says}: ${logged.join(' | ')}`);
    const r = await w.tick();
    assert.deepEqual([r!.fromSeq, r!.headersChecked], [0n, 21n]);
  }
});

test('no file yet is not a warning', async () => {
  const { rox, anchors } = chain();
  const path = tempState();
  assert.deepEqual(loadState(path, { baseChainId: 84532n, contract: CONTRACT }), {});
  const { logged } = watcher(rox, anchors, path);
  assert.deepEqual(logged, []);
});

test('a saved anchor that changed on Base is a mismatch, and progress stays where it was', async () => {
  const { rox, anchors } = chain();
  const path = tempState();
  await watcher(rox, anchors, path).w.tick();
  const saved = readFileSync(path, 'utf8');
  anchors.list[1] = { ...anchors.list[1]!, anchorHash: '0x' + '99'.repeat(32) };
  anchors.anchorTo(rox, 30);
  const { w, alerter } = watcher(rox, anchors, path);
  const r = await w.tick();
  assert.equal(r!.status, 'MISMATCH');
  assert.match(r!.mismatch!.reason, /anchor 1 changed on Base/);
  assert.deepEqual(alerter.raised, ['mismatch']);
  assert.equal(readFileSync(path, 'utf8'), saved);
});

test('an old block changed after the saved position: only the full check finds it, and it keeps alerting', async () => {
  const { rox, anchors } = chain();
  const path = tempState();
  await watcher(rox, anchors, path).w.tick();
  rox.tamper(5, 'block'); // before the saved anchor; later blocks unchanged
  anchors.anchorTo(rox, 30);

  const { w, alerter, advance } = watcher(rox, anchors, path);
  assert.equal((await w.tick())!.status, 'VERIFIED', 'resuming only checks blocks 21 to 30');
  assert.equal(w.fullCheck(), null, 'not due yet');

  advance(168 * HOUR);
  anchors.anchorTo(rox, 40); // keeps the lag alert out of this test
  assert.equal((await w.tick())!.status, 'VERIFIED');
  assert.ok(w.fullCheck(), 'due after a week');
  await w.fullCheck();
  assert.deepEqual(alerter.raised, ['full-mismatch']);
  await w.tick();
  await w.fullCheck();
  assert.deepEqual(alerter.raised, ['full-mismatch', 'full-mismatch'], 'not marked as passed, so it runs again');
});

test('a passing full check is saved, so a restart does not run it again', async () => {
  const { rox, anchors } = chain();
  const path = tempState();
  const one = watcher(rox, anchors, path);
  await one.w.tick();
  one.advance(200 * HOUR);
  anchors.anchorTo(rox, 30);
  await one.w.tick();
  await one.w.fullCheck();
  const saved = Date.parse(JSON.parse(readFileSync(path, 'utf8')).fullCheckAt);
  assert.equal(saved, 1_000_000 + 200 * HOUR);
  assert.deepEqual(one.alerter.raised, []);
});

test('without a state file it behaves as before: from genesis, with the usual alerts', async () => {
  const { rox, anchors } = chain();
  const { w, alerter, advance } = watcher(rox, anchors, '', { statePath: undefined });
  assert.equal((await w.tick())!.headersChecked, 21n);
  advance(2 * HOUR);
  await w.tick();
  assert.deepEqual(alerter.raised, ['lag']);
  rox.headers = async () => {
    throw new Error('node down');
  };
  anchors.anchorTo(rox, 30);
  for (let i = 0; i < 3; i++) assert.equal(await w.tick(), undefined);
  assert.deepEqual(alerter.raised, ['lag', 'rpc']);
});

test('progress that cannot be saved is an alert, not a crash', async () => {
  const { rox, anchors } = chain();
  const { w, alerter } = watcher(rox, anchors, join(tempState(), 'no-such-folder', 'state.json'));
  assert.equal((await w.tick())!.status, 'VERIFIED');
  assert.deepEqual(alerter.raised, ['state']);
});
