# Improvement plan

Nine changes from the design review of 14 December 2026. Steps 1 to 5 come before the first public deployment (Base Sepolia). Steps 6 to 9 can follow it.

RoxChain is a private chain with one public node for now, so nothing before Base Sepolia depends on a second node.

The architecture stays as it is: the contract is the source of truth, the exact call is stored before it is sent, and one anchor is in flight at a time.

## Overview

| Step | Change | Why | Size | Depends on | Status |
|---|---|---|---|---|---|
| 1 | Repeat the halt alert | The most important alert can be lost | S | | Done |
| 2 | Run the Postgres tests in CI | The real store is never tested there | S | | Done |
| 3 | Limit how far one anchor can advance, and rehearse replacing the contract | One bad submission can block the contract for good | M | | Done |
| 4 | Recheck before halting | One bad reply stops the relayer until a person restarts it | S | 1 | Done |
| 5 | Verify the validators' signatures | The relayer trusts a single RoxChain node | L | 4 | Done |
| | **Base Sepolia** | | | 1 to 5 | |
| 6 | Fetch headers in parallel | Catch-up takes about 90 minutes | S | | Done |
| 7 | Save the watcher's progress | Every restart begins again at genesis | M | | Done |
| 8 | Check one block through the API, with its headers as the proof | Checking a block needs a RoxChain node | M | Simplification steps 4 and 8 | |
| 9 | Optional: compare with a second RoxChain node | A second source, once one is available | M | 4 | |

Rough sizes: S is up to half a day, M is 1 to 2 days, L is 3 to 5 days. Make each step its own pull request.

## Decisions needed first

| Decision | Needed for | Suggestion |
|---|---|---|
| Most blocks one anchor may advance. It cannot be changed after deployment | Step 3 | 10,000. `MAX_WINDOW` (1,000) can be raised up to it later |
| Who confirms the validator list, and how changes are announced | Step 5 | The RoxChain operators, before each change |
| Which node can be the second one | Step 9 | A validator reached over the private network. It need not be public |

## Before Base Sepolia

### 1. Repeat the halt alert

**Problem.** `Relayer.tick()` returns at once when the relayer is halted. If the webhook fails on the first try, the alert is never sent again.

**Change**, in `packages/relayer/src/relayer.ts`:
- While halted, raise the `halted` alert on every tick, then return. `Alerter` already limits a delivered alert to once an hour and retries one that failed.

**Done when**
- A test with a webhook that fails once and then works shows that the alert is delivered on a later tick.
- A halted relayer still submits nothing.

### 2. Run the Postgres tests in CI

**Problem.** The relayer tests run against Postgres only when `TEST_DATABASE_URL` is set. CI does not set it, so it only tests the in-memory store.

**Change**, in `.github/workflows/ci.yml`:
- Add a `postgres:17-alpine` service with a health check, the version used in `docker-compose.yml`.
- Set `TEST_DATABASE_URL` for the test step.

**Done when**
- The CI log shows the `[postgres]` tests passing and none skipped.

### 3. Limit how far one anchor can advance

**Problem.** `anchor()` accepts any higher block number. A stolen submitter key, or a bug, could anchor block `2^64 - 1`. Every later anchor is then rejected, even after the admin replaces the submitter. The contract cannot be upgraded, so this must be fixed before deployment.

**Contract**, in `contracts/src/RoxChainAnchor.sol`:
- Add an immutable `MAX_STEP`, set in the constructor. Reject zero.
- Reject an anchor more than `MAX_STEP` blocks after the previous one. For the first anchor, count from block 0.

**Everything that uses the contract**
- `packages/core`: add `MAX_STEP` to the ABI and `AnchorReader`.
- `checkSetup`: refuse to start if `MAX_WINDOW` is larger than `MAX_STEP`. Otherwise every catch-up anchor would be rejected.
- Update `Deploy.s.sol`, `tools/integration.sh`, `local/deploy.sh`, the test fakes, section 6 of `spec/SPEC.md` and the deployment steps in `docs/guide.md`.

**What this does not solve.** A thief can still add false anchors one step at a time, and a false anchor cannot be removed. After one, the relayer halts and full-chain checks fail from that point. The only way back is a new contract, so write and rehearse this procedure:

1. Stop the relayer and replace the submitter, so that nothing more is added.
2. Run `rox-verify chain` to find the last good anchor.
3. Deploy a new contract with a new submitter wallet.
4. Point `ANCHOR_CONTRACT` at it and anchor again from block 0. The database keeps each contract's rows apart, so it needs no cleaning.
5. Publish the new address, and say up to which anchor the old contract is valid. The old one still proves when those blocks were first anchored.

Also correct the security section of the README. It says that the admin replacing the submitter is enough.

**Done when**
- Contract tests cover exactly `MAX_STEP`, one block more, the first anchor, and `2^64 - 1`.
- The replacement procedure is in `docs/guide.md` and has been carried out once on the local setup.

### 4. Recheck before halting

**Problem.** One malformed reply from the RoxChain node halts the relayer until a person restarts it.

**Change**, in `packages/relayer/src/relayer.ts`:
- On the first mismatch in RoxChain data, alert and submit nothing. Read again on the next tick, and halt if it fails again.
- A successful read in between starts the count again. An RPC failure does not, because it says nothing about the data.
- Keep halting at once when Base holds a different anchor from the one stored.

**Done when**
- Tests cover one bad reply followed by a good one, two bad replies in a row, and an RPC failure between two bad replies.
- The existing tests that expect a halt after one tick are updated.

### 5. Verify the validators' signatures

**Problem.** The relayer reads one RoxChain node. It checks that blocks link together, but a compromised node can serve a false continuation that also links, and the relayer would anchor it permanently.

The signatures show that the validators themselves committed the block. The node cannot forge them, so this works with a single node.

**Feasibility.** Already confirmed on the headers in `test-vectors/`: all 20 real RoxChain blocks and all 20 signed devnet blocks have 3 valid signatures from 4 validators, which is the quorum.

**How the check works**
1. Take the header of the window's last block and check that its hash is the one about to be anchored.
2. Build the signed hash: the same header encoding as SPEC section 3, but keep the round number and empty only the list of signatures.
3. Recover the signer of each signature. Count each trusted validator once.
4. Require at least `ceil(2n / 3)` of the `n` trusted validators.

Only the last block needs this, because it commits to all the earlier ones.

**The trusted list must not come from the header being checked**, since a false header can name its own validators. The RoxChain operators must confirm it from their own records, not from the public node. Keep it in configuration, as a list of sets with the first block each applies to. Catch-up needs this: old blocks may have been signed by a different set.

**Change**
- New file `packages/core/src/seals.ts` with the check above.
- A tool that scans RoxChain and prints every change of validators, so the operators can compare it with their records.
- `Relayer.prepare`: run the check before storing the anchor. If the header names a different set from the trusted one, alert and wait for the configuration to be updated. If the quorum is missing, treat it as a mismatch, as in step 4.
- The test fakes re-hash copied headers, which makes their signatures invalid. Have them sign with test keys.
- Add the signed hash to `spec/SPEC.md`.

**Done when**
- Both vector files pass.
- Tests reject a missing quorum, the same signature twice, a signer outside the list, and a header that lists its own validators.

This does not help if a quorum of the validators is compromised: they can sign a false block.

It also protects the relayer, not the contract: a stolen submitter key can still bypass it. Checking signatures inside the contract would close that gap and remains the plan for a later version.

## Ready for Base Sepolia

- [ ] Steps 1 to 5 are merged and CI passes, with no skipped tests.
- [ ] `npm run test:integration` passes.
- [ ] The contract replacement has been rehearsed.
- [ ] The RoxChain operators have confirmed the trusted validator list.
- [ ] A test alert has reached the people who must act on it.

## After Base Sepolia

### 6. Fetch headers in parallel

**Problem.** `walkHeaders` reads only one batch ahead, so a distant node leaves it waiting. The guide estimates 90 minutes for 1.7 million blocks.

**Change**, in `packages/core/src/walk.ts`:
- Add a `fetchAhead` option: the number of batches requested ahead. Start with 4. Still hash and link strictly in order.
- Add a relayer setting and a `rox-verify` option for it, because public nodes limit requests.
- Keep 1 for the API, which often stops early and would waste the extra requests.

**Done when**
- Time for 50,000 real blocks is measured with 1, 4 and 8, and the default follows from that.
- Tests cover replies arriving out of order, and a failed batch while others are still running.

**Result.** 50,000 blocks from the public node `ro-dev.roxchain.io`, 100 headers per request, each run on a different range so the node's cache does not help:

| Requests at once | Time | Blocks per second |
|---|---|---|
| 1 | 100.8 s | 496 |
| 4 | 28.1 s and 26.5 s | 1,779 and 1,884 |
| 8 | 24.9 s and 24.7 s | 2,011 and 2,023 |
| 16 | 25.1 s | 1,995 |

The default is 4: it gets most of the gain, and 8 adds only about 10% while doubling the load on the node. Beyond 8, hashing is the limit, not the node. The setting is `FETCH_AHEAD` for the relayer and `--fetch-ahead` for `rox-verify` (both at most 64). The API keeps 1.

### 7. Save the watcher's progress

**Problem.** After a restart, `chain --follow` starts from genesis. New anchors go unchecked until it has caught up.

**Change**, in `packages/verifier`:
- Add `--state <file>`. After each verified anchor, save the contract address, chain id and that anchor's record. Write to a temporary file and rename it, so a crash cannot leave half a file.
- On start, continue from the file. `ChainAuditor` already checks that the previous anchor has not changed on Base.
- If the file is damaged or belongs to another contract, warn and start from genesis.
- Run a full check from genesis beside the normal one, once a week by default. Without it, changes to old blocks would go unnoticed.
- Add a volume for the file in `docker-compose.yml`, writable by the `node` user.

**Done when**
- A restart continues from the saved anchor.
- Tests cover a damaged file, a file for another contract, and an old block that changed after the saved position.

### 8. Check one block through the API, with its headers as the proof

The web page this step first targeted was removed, and `windowRoot` is being removed (`docs/simplification-plan.md`, steps 1 and 8). The endpoint is for integrators who cannot reach a RoxChain node or do not want to trust the API.

**Problem.** Checking one block reads every header from it up to its anchor. Today that needs a RoxChain node, and up to 10,000 headers.

**Why headers and not a Merkle proof.** With epoch windows (simplification plan, step 4), an anchor covers at most 300 blocks after block 3,500,000, about 10 when the chain is idle, at most 600 before, and never more than `MAX_WINDOW` (1,000). Sending those headers is a few hundred KB at most. The check is the same one `rox-verify block` already does, so it needs no new trust and nothing extra on-chain.

**API.** Add `GET /v1/blocks/{number}/proof`, which returns the anchor number and the headers from the block up to that anchor's block. Keep recent final windows in memory: each request for a window would otherwise read all its headers again.

**The client trusts none of that answer.** It reads only the contract, from a Base node it chooses:
1. Read this anchor and the one before it. The block must be after the previous anchored block, and at or before this one.
2. Require one header for each block from the asked block to the anchored block, numbered in order.
3. Recompute each header's hash (SPEC §3) and require each `parentHash` to equal the hash before it.
4. Require the last hash to equal the anchor's `blockHash` on Base.

**Where to use it**
- `rox-verify block`: add an option to take the headers from the API instead of a RoxChain node. The checks stay the same.

**No weaker than the full check.** It is the full check with headers from another source, so a result does not need to say which method was used.

**Done when**
- A block is verified against Base with headers from the API only, without a RoxChain node.
- Tests reject a changed header, a missing or extra header, a wrong order, a block outside the window and a wrong anchor number.
- The first window and a window of 1 block are covered.
- Section 7.1 of `spec/SPEC.md` describes the steps above.

### 9. Optional: compare with a second RoxChain node

**Why.** After step 5, a compromised node can no longer pass off a false block. A second node adds an independent source, and shows sooner when the first one is faulty. It need not be public: the relayer could reach one of the validators over the private network.

**Change**
- Add the optional setting `ROX_CHECK_RPC_URL`. `checkSetup` checks that node's chain id and genesis block too.
- `Relayer.prepare`: before storing the anchor, read the window's last block from the second node, recompute its hash and compare. That block commits to every earlier one, so one header is enough.

| The second node | Result |
|---|---|
| Agrees | Store and submit the anchor |
| Is down, or does not have the block yet | Submit nothing, try again on the next tick |
| Disagrees | A mismatch: recheck, then halt, as in step 4 |

With this setting, anchoring needs both nodes to be up. A late anchor can be added later, but a false one cannot be removed.

**Done when**
- Tests cover each row of the table, and the relayer without the setting.

## Not planned

| Idea | Why not |
|---|---|
| Message queue or separate services | One anchor at a time needs neither, and both add ways to fail |
| Several relayers at once | Custody deletes an API key used by two programs, and a short outage only delays anchors |
| Letting the admin remove anchors | Nobody being able to change old anchors is the point of the system |
| Upgradeable contract | Same reason. A published replacement is open for everyone to see |
