# Simplification plan

**Goal:** fewer parts to run.
- Remove the web page; the HTTP API is how other systems integrate.
- Control the anchoring rhythm from settings, without changing the contract.
- Remove the relayer's Postgres database: anchor windows follow block timestamps, so the relayer can rebuild everything from the contract and RoxCustody (step 4).
- Remove `windowRoot` from the contract: with small windows, the headers themselves are a short enough proof (step 8).

**The contract changes once, before Base Sepolia:** step 8 removes `windowRoot`. Nothing else in this plan touches it.

## What this plan is built on

| Fact | Effect |
|---|---|
| RoxChain makes a block every second until block 3,500,000 | |
| After block 3,500,000: a block every 2 seconds when there are transactions, a block every 60 seconds when idle | A count of blocks no longer says how much time passed: 300 blocks can be 10 minutes or 5 hours |
| The anchoring rhythm must be set from `.env` | No contract change when it changes |
| No web page is needed, only endpoints to integrate with | The API stays; the web page goes |

## How the anchoring rhythm is controlled

**Anchor on time, with a block limit.** Every `ANCHOR_INTERVAL_MIN` minutes, the relayer anchors every new block, up to `MAX_WINDOW` blocks per anchor. If more blocks are waiting, it sends the next anchor at once instead of waiting.

**This is how the relayer already works.** A fixed number of blocks per anchor would not work after block 3,500,000: with 600 blocks per anchor, an idle chain would be anchored only every 10 hours.

Step 4 keeps this rhythm, but takes the time from block timestamps instead of the clock, so that a restarted relayer can rebuild each window exactly.

| Setting | Meaning | Default | Can change |
|---|---|---|---|
| `ANCHOR_INTERVAL_MIN` | Minutes between anchors | 10 | Any time: edit `.env`, restart the relayer |
| `MAX_WINDOW` | Most blocks in one anchor | 1,000 (was 10,000; see "Why `windowRoot` goes") | Any time, up to the contract's limit |
| `SAFETY_MARGIN` | Blocks to stay behind the RoxChain head | 2 | Any time |

**What this gives with the defaults:**

| Situation | Blocks per anchor | Anchors |
|---|---|---|
| Before block 3,500,000 (1 block per second) | about 600 | every 10 minutes |
| After it, busy (1 block every 2 seconds) | about 300 | every 10 minutes |
| After it, idle (1 block per minute) | about 10 | every 10 minutes |
| Catching up the ~1.81 million existing blocks | 1,000 | about 1,800, sent one after another |

**The contract only sets a ceiling.** Its `MAX_STEP`, 10,000, is fixed at deployment and exists only so that a bad anchor can't jump to a huge block number. `MAX_WINDOW` can be anything up to it; the relayer refuses to start if it is higher. To allow a higher ceiling, choose it before deploying (step 2).

**`SAFETY_MARGIN` costs time when idle.** After block 3,500,000, 2 blocks can mean 2 minutes. QBFT blocks are final at once, and the relayer checks the validators' signatures, so 1 is also safe.

## Why `windowRoot` goes

`windowRoot` is the Merkle root of every block hash in an anchor's window. It lets one block be proven with a handful of hashes instead of all the headers from that block up to the anchored one.

**Decision (16 December 2026): remove it, before Base Sepolia** (step 8). An earlier version of this plan kept it, for windows of up to 10,000 blocks. With the epoch windows of step 4 that reason is gone:
- **The windows are small.** After block 3,500,000 an anchor covers at most 300 blocks (2-second blocks, 10-minute epochs), and about 10 when the chain is idle. Before it, at most 600.
- **The headers are the proof.** To prove block X, the API sends the headers from X up to the anchored block. The client checks that each one links to the next, and that the last hash equals the `blockHash` on Base. Like a Merkle proof, this needs neither a RoxChain node nor trust in the API. It is a few hundred KB at most instead of a few hashes, and it is as strong as the full check, because it *is* the full check.
- **Nothing else needs it.** Each block hash already covers every earlier block through `parentHash`, so `blockHash` alone secures the window.
- **It can only be removed now.** Once the contract is deployed, removing it would need a new contract.

**Condition: `MAX_WINDOW` drops to 1,000.** Old blocks stay in their catch-up anchors for good. With windows of at most 1,000, no header proof is longer than 1,000 headers. With the epoch rule of step 4, old blocks are anchored 600 at a time anyway; `MAX_WINDOW` only caps the relayer until then, and any epoch that is unusually full.

## Steps

| Step | Change | Size | Before Sepolia? | Status |
|---|---|---|---|---|
| 1 | Remove the web page | S | No | Done |
| 2 | Choose the contract's ceiling at deployment | S | Yes | Done |
| 3 | Make the API the integration point | M | No | Done |
| 4 | Relayer without Postgres | L | No | Done, not yet run against RoxCustody |
| 5 | Remove Postgres from setup, CI and documentation | S | No | Done |
| 6 | Rehearse the slower block rhythm | S | No | Done |
| 7 | Update the improvement plan | S | No | Done |
| 8 | Remove `windowRoot` | M | Yes | Done |

Sizes: S is up to half a day, M is 1 to 2 days, L is 3 to 5 days. Each step is its own commit, with all tests passing.

### 1. Remove the web page

**Change**
- Delete `apps/verify-web/`.
- `package.json`: remove the `apps/*` workspace and the web page from `typecheck`. Refresh `package-lock.json`.
- `tools/build.ts`: stop building `dist/verify-web/`.
- `Dockerfile`: remove the line that copies its `package.json`.
- `.github/workflows/release.yml`: stop attaching `verify-web.zip`.
- `README.md` and `docs/guide.md`: remove the web page sections.

**Done when**
- `npm run typecheck`, `npm test` and `npm run build` pass.
- `docker compose build` works.

### 2. Choose the contract's ceiling at deployment

**Change**
- `contracts/script/Deploy.s.sol` reads `ANCHOR_MAX_STEP`, 10,000 if not set, instead of a constant.
- `docs/deploy-base-sepolia.md` explains the choice.
  - A higher ceiling allows larger `MAX_WINDOW` values later.
  - But checking a block costs up to `MAX_WINDOW` headers, so 10,000 is a sensible default.

**Done when** a dry run of the deployment shows the chosen value. Nothing is sent.

### 3. Make the API the integration point

**What exists:** `/v1/blocks/{number}`, `/v1/range`, `/v1/anchors`, `/v1/status` and `/health`. Each returns JSON with a `verified` field, and verified results are cached.

**Change**
- Add `docs/openapi.json` describing each endpoint, its fields and error answers, so integrators can generate a client. JSON rather than YAML, so the tests can read it without a YAML library.
- Make cross-origin access a setting, `API_CORS_ORIGIN`, off by default. Today the API allows every website, which only the web page needed.
- Document that the API must run behind a reverse proxy with HTTPS and a rate limit. Add an API key there if only known partners may call it.
- Later, when an integrator wants to check without trusting the API, add `GET /v1/blocks/{number}/proof`. This is step 8 of the improvement plan, adapted to the API.

**Done when**
- The tests check each endpoint's answer against `openapi.json`.
- A request from a browser is refused unless `API_CORS_ORIGIN` allows it.

### 4. Relayer without Postgres

**Decision (15 December 2026): Postgres stays. Reopened 16 December 2026: planned below.** The 15 December objections were that the anchors are not predictable, and that safety would rest on custody's transaction list. Both are answered by the design below.

**What the database does today.** It keeps, for the one anchor in flight:
- the exact call, because the window depends on the head when it was built;
- the attempt number, which is part of the idempotency key `…:<seq>:<attempt>`;
- when to retry, and when it was submitted, for the back-off and the "stuck" alert.

It also holds the lock that keeps a second relayer from starting.

#### What RoxCustody guarantees (read from source, 16 December 2026)

From `roxcustody-corporate-api` (commit `e85d13294`, 14 December 2026):

| Behaviour | Where |
|---|---|
| A known key with the same call returns the stored transaction, whatever its status. Nothing is re-sent, and the fee check is skipped. | `contract-calls.service.ts`, `checkEarlyIdempotency` |
| Two requests with one key at the same moment create one transaction: the key is unique in the database, and the second request gets the first one's transaction. | `transaction-utils.service.ts`, `safeInsertTransaction` |
| A known key with a different call answers `409`. The stored transaction is not touched. | `validateIdempotencyKeyMatching` |
| `COMPLETED`, `BLOCKCHAINREJECTED`, `ERROR`, `INSUFFICIENTGASFEES`, `CANCELLED` and `REJECTED` are final: a finished transaction is never updated again. Custody's own signing retries happen before a final status. | `finished-transactions-types.constants.ts`, `updateIfNotFinishedWithEvent` |
| Keys are never freed. Transactions are deleted only with a token asset; our wallet is the native coin. | `assets.service.ts`, `deleteAssetWithDependencies` |

This is the key itself, not the transaction list, so it is a firmer base than the idea set aside on 15 December. It is still not a documented promise: the tests in this step pin it down (see "Tests").

#### The chain's rhythm

| Period | Block time |
|---|---|
| Until block 3,500,000 | 1 second |
| After it, with transactions | 2 seconds |
| After it, idle | 60 seconds |

A count of blocks says nothing about time, and the head at any moment says nothing about where the last anchor should have ended. The window must be set by something that never changes once written: the **timestamp in each block header**. It is covered by the block hash and signed by the validators, and QBFT blocks are final at once.

#### The rule: one anchor per time epoch

Time is cut into epochs of `ANCHOR_INTERVAL_MIN` minutes, aligned to Unix time (with 10 minutes: 12:00, 12:10, 12:20 …). A block belongs to the epoch its timestamp falls in.

For anchor `seq`, with `from` the block after the last anchored one (0 for the first), the window ends at the last block of `from`'s epoch, or at `from + MAX_WINDOW − 1` if that comes first.

**No separate catch-up rule.** Old blocks fall in epochs too: at 1 block per second, a 10-minute epoch is 600 blocks, below `MAX_WINDOW`. The ~1.8 million existing blocks take about 3,000 anchors, sent one after another. A catch-up rule with windows of exactly `MAX_WINDOW` (1,000) would save only about 1,200 of them, for one more setting. Add it back only if Base Sepolia shows catching up is too slow.

The last block of an epoch is known once the first block of a later epoch exists. The relayer waits for that block and `SAFETY_MARGIN` blocks after it, then builds.

The window is therefore a function of the contract's state, the RoxChain headers and two settings (`ANCHOR_INTERVAL_MIN`, `MAX_WINDOW`), and of nothing else. A relayer that restarts at any moment builds the same call for the same `seq`, byte for byte.

**What this gives with the defaults:**

| Situation | Blocks per anchor | Sent |
|---|---|---|
| Before block 3,500,000 (1 s) | 600 | about 1 second after each 10-minute mark |
| After it, busy (2 s) | about 300 | about 2 seconds after the mark |
| After it, idle (60 s) | about 10 | up to 60 seconds after the mark |
| Mixed | whatever the epoch holds | when the first block after the mark exists |
| Catching up (1 s blocks) | 600 | one after another, about 3,000 in all |

**`SAFETY_MARGIN` should become 0.** It made sense when the window ended at the head. Now the relayer already waits for a block after the window, QBFT has no forks, and the validators' signatures on the last block are checked. On an idle chain every block of margin costs another minute.

#### The loop, without a database

Each tick, as today, reads the world and makes at most one step:

1. Read the contract at `latest`: `nextSeq`, the last anchored block and its anchor hash.
2. Find the window by the rule above. If its end is not known yet, stop.
3. Build the call, checking the headers and signatures as today.
4. **Find the current attempt:** send the call with key `…:<seq>:0`.
   - Custody returns a transaction that is not finished: it is in flight. Watch it, as `followUp` does today.
   - It returns a finished, failed one, and the contract still expects `seq`: send key `…:<seq>:1`, and so on. Wait first for the back-off, counted from when this process saw the failure.
   - The first unused key creates the next attempt.
   - It returns a completed one: wait for the contract to show it.
5. Inclusion and finality come from the contract, as today.

A known key costs custody one database read, so a tick normally makes one request, as today.

**When custody answers `409`.** Only a settings change while an anchor is in flight can cause this: the rebuilt call differs from the stored one. The relayer must not take a new key while the old call may still land. It asks the transaction list whether any contract call from our wallet is unfinished (the wallet belongs to the relayer alone):
- yes: wait, and alert if it lasts longer than `STUCK_AFTER_MIN`;
- no, and the contract still expects `seq`: that attempt failed, so move to the next key.

The list is used only here, and only to ask "is anything unfinished": if it were wrong, the worst case is waiting, or a duplicate that the contract refuses with `WrongSeq`.

**Why a duplicate can't do harm.** The contract accepts each `seq` once, so a second call for it reverts. That costs its gas, never a wrong anchor.

#### What replaces each part of the database

| Today | Without Postgres |
|---|---|
| Stored call | Rebuilt from the rule |
| `attempt` | Found from custody, key by key |
| `notBefore` | The back-off, counted from when this process saw the failure. Custody's `updatedAt` has no time zone (`dd MMMM, yyyy HH:mm:ss`), so it is not used. A failure found already failed, after a restart, waits once for 30 seconds from the start, then the relayer walks past it |
| `submittedAt`, for "stuck" | When this process first saw the submission. After a restart the "stuck" alert can come up to `STUCK_AFTER_MIN` later; the "lag" alert does not depend on it |
| "Is this anchor ours?" check after inclusion | Dropped: the next window must link to that anchor's block hash, so a false anchor still stops the relayer in `buildAnchor` |
| "Foreign anchor" alert | Dropped, as there is nothing to compare with |
| Advisory lock: one relayer per contract | A lease file on a small volume (`LOCK_FILE`), renewed every 20 seconds. Another relayer may take it once it is 2 minutes old, or at once if its holder is a dead process on the same host. Node.js has no `flock`. It still matters: two relayers on one API key cancel each other's tokens, and custody then deletes the key. |

#### Changes

- `builder.ts`: `planWindow` takes block timestamps, `ANCHOR_INTERVAL_MIN` and `MAX_WINDOW`, and returns the window or "not known yet".
- `relayer.ts`: the loop above. `reconcile` shrinks to reading the contract.
- `custody-signer.ts`: `submit` returns the transaction's status and times; a `409` becomes its own error; add the "anything unfinished?" list query.
- `config.ts`: `SAFETY_MARGIN` defaults to 0.
- `main.ts`: the file lock instead of `PgStore`.
- Delete `store.ts` and the `pg` dependency.

#### Tests

- **Rule:** windows end at epoch marks; the 60-second idle rhythm; the `MAX_WINDOW` cut; old blocks caught up epoch by epoch; the same window whatever the head.
- **Restarts:** kill the relayer at every point of a tick; it sends the same key and call again, and Base gets each `seq` once.
- **Failures:** a failed attempt, then a restart: the next key is used, after the back-off.
- **Settings change in flight:** `409`, the relayer waits, then continues.
- **Custody's behaviour,** against custody itself in the integration test: a failed key sent again returns the failed transaction; a key with a different call answers `409`. If custody changes, these fail first.
- **Idle rehearsal (step 6), redone:** with 5-second idle blocks and 20-second epochs, anchors end at each epoch mark.

**Done when** the relayer runs with no database, every test above passes, and a restart at any moment never makes custody create a second transaction for one `seq`.

**Size:** L. It does not touch the contract, and can be done before or after Base Sepolia: the database holds nothing that has to be moved.

**Result** (16 December 2026)
- `planWindow` (`builder.ts`) applies the rule with a few header reads: the timestamps of the first and last candidate blocks, then a binary search for the first block of the next epoch.
- `relayer.ts` keeps the built anchor and the attempt in memory only. A known key is sent again on each tick to read its status, so a tick makes one custody request, as before.
- `custody-signer.ts`: `submit` returns the transaction and its status; a `409` becomes `IdempotencyConflict`; `hasUnfinished` asks `GET /transactions?filters[walletId]=…&filters[status]=notin(<finished>)&limit=1`.
- `lease.ts` replaces the Postgres lock. `store.ts` and the `pg` dependency are gone.
- Tests: 105 unit tests, `npm run test:integration` (113) and `npm run test:idle` pass. In the idle rehearsal, 10-second epochs and 5-second idle blocks gave anchors on time, with no false alert.
- **Not yet tested against RoxCustody itself:** the key handling was read from its source, and the `hasUnfinished` query has not been sent to a real custody. The custody tests in this repository use a fake `fetch`.

### 5. Remove Postgres from setup, CI and documentation

Done, with step 4.
- `docker-compose.yml`: remove the `db` service, `DATABASE_URL` and `POSTGRES_PASSWORD`; add the lock volume.
- `.env.example`, `README.md`, `docs/guide.md`, `docs/deploy-base-sepolia.md`: remove Postgres.
- `.github/workflows/ci.yml`: remove the Postgres service.

**Done when** `docker compose up` starts the relayer with no database, and CI passes.

### 6. Rehearse the slower block rhythm

**Change**
- Add a devnet mode with `emptyblockperiodseconds` above `blockperiodseconds`, 5 and 1 seconds, to imitate the chain after block 3,500,000 in a short test.
- Check the alert timings.
  - The relayer's "no anchor was finalized" alert and the watcher's `--max-lag` must not fire on an idle chain.
  - They still fire if anchoring really stops.
- Document the effect of `SAFETY_MARGIN` on an idle chain.

**Done when** the integration test anchors an idle chain on schedule, without false alerts.

**Result** (`npm run test:idle`, Besu 26.9):
- With a 10-second interval and 5-second idle blocks, at least 5 anchors landed in 80 seconds, each less than 25 seconds after the previous one and covering at most 5 blocks.
- No false alerts. When the signer stopped, both the relayer and the watcher alerted.
- Besu includes a transaction within about a second, whenever it is sent during an idle period.
- **For the RoxChain operators:** set as a transition at block 20, the 5-second idle time took effect from block 1. Test the transition planned for block 3,500,000 on a test network first. Anchoring is not affected either way.

### 7. Update the improvement plan

Done. In `docs/improvement-plan.md`:
- Step 8 (Merkle proof) is now an API endpoint, as the web page is gone. Since 16 December it serves headers instead of a Merkle proof (step 8 of this plan).
- Steps 6 (parallel header fetching), 7 (saving the watcher's progress) and 9 (second node) stay.

### 8. Remove `windowRoot`

Why: see "Why `windowRoot` goes". Before Base Sepolia, because it changes the contract.

**Change**
- **Contract** (`contracts/src/RoxChainAnchor.sol`): `anchor(seq, blockNumber, blockHash)`. Drop `windowRoot` from the `Anchored` event and from the `anchorHash` preimage. Update `contracts/test/RoxChainAnchor.t.sol`.
- **Spec** (`spec/SPEC.md`): remove §4 (window Merkle root) and renumber. In §5 the anchor hash covers `roxChainId, roxGenesisHash, seq, blockNumber, blockHash, prevAnchorHash`. §8.1 drops the optional Merkle check; §8.3 compares `anchorHash` without a window root.
- **Core:** delete `packages/core/src/merkle.ts` and `merkle-anchor.test.ts`. Move `BlockRef` into `walk.ts`. Update `anchor.ts` (ABI, event, `computeAnchorHash`), `index.ts`, the package exports and the test fakes.
- **Relayer:** `builder.ts`, `relayer.ts`, `main.ts`, `store.ts` (the `window_root` column) and the test stubs. Step 4 deletes `store.ts` later anyway.
- **Verifier:** `verify.ts` stops recomputing the root; the links and `anchorHash` are still checked.
- **`MAX_WINDOW`** defaults to 1,000 in `config.ts`, `.env.example` and the guide.
- **Test vectors:** regenerate `test-vectors/*.json` with `tools/collect-vectors.ts`.
- **Docs:** `README.md` (diagram and package table) and `docs/guide.md`.

**Done when**
- `forge test`, `npm run typecheck`, `npm test` and the integration test pass.
- `grep -ri "windowroot\|merkle"` finds nothing outside the plans.
- A dry run of the deployment shows the new `anchor` signature.

**Result** (16 December 2026):
- `forge test`: 21 passed. `npm run typecheck` is clean. `npm run test:integration`: 132 passed, including the Postgres store and the devnet run.
- New anchor hash spec vector: `0x28a4240c…1ebadb`, then `0x3fbff41b…1136e7` (`packages/core/test/anchor.test.ts` and the contract test).
- `SPEC.md` is version 0.2, with sections renumbered from 4 on: §7 is verification, §8 the relayer.
- The test vectors keep their headers; only the `windowRoot` field went.
- An existing relayer database drops its `window_root` column at the next start.

## Order

1. **Done:** steps 1 to 8.
2. **Next:** run the new relayer against RoxCustody locally (`local/`), then deploy to Base Sepolia and measure how long one anchor takes through custody.
3. **After that:** steps 6 to 9 of `docs/improvement-plan.md`, starting with saving the watcher's progress.
