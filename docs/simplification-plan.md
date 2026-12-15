# Simplification plan

**Goal:** fewer parts to run.
- Remove the web page; the HTTP API is how other systems integrate.
- Control the anchoring rhythm from settings, without changing the contract.
- Removing the relayer's Postgres database was considered and set aside: see step 4.

**The contract stays as it is.** It can be deployed to Base Sepolia now: nothing in this plan changes it.

## What this plan is built on

| Fact | Effect |
|---|---|
| RoxChain makes a block every second until block 3,500,000 | |
| After block 3,500,000: a block per second when there are transactions, a block per minute when idle | A count of blocks no longer says how much time passed: 600 blocks can be 10 minutes or 10 hours |
| The anchoring rhythm must be set from `.env` | No contract change when it changes |
| No web page is needed, only endpoints to integrate with | The API stays; the web page goes |

## How the anchoring rhythm is controlled

**Anchor on time, with a block limit.** Every `ANCHOR_INTERVAL_MIN` minutes, the relayer anchors every new block, up to `MAX_WINDOW` blocks per anchor. If more blocks are waiting, it sends the next anchor at once instead of waiting.

**This is how the relayer already works.** A fixed number of blocks per anchor would not work after block 3,500,000: with 600 blocks per anchor, an idle chain would be anchored only every 10 hours.

| Setting | Meaning | Default | Can change |
|---|---|---|---|
| `ANCHOR_INTERVAL_MIN` | Minutes between anchors | 10 | Any time: edit `.env`, restart the relayer |
| `MAX_WINDOW` | Most blocks in one anchor | 10,000 | Any time, up to the contract's limit |
| `SAFETY_MARGIN` | Blocks to stay behind the RoxChain head | 2 | Any time |

**What this gives with the defaults:**

| Situation | Blocks per anchor | Anchors |
|---|---|---|
| Before block 3,500,000 (1 block per second) | about 600 | every 10 minutes |
| After it, busy (1 block per second) | about 600 | every 10 minutes |
| After it, idle (1 block per minute) | about 10 | every 10 minutes |
| Catching up the ~1.81 million existing blocks | 10,000 | about 181, sent one after another |

**The contract only sets a ceiling.** Its `MAX_STEP`, 10,000, is fixed at deployment and exists only so that a bad anchor can't jump to a huge block number. `MAX_WINDOW` can be anything up to it; the relayer refuses to start if it is higher. To allow a higher ceiling, choose it before deploying (step 2).

**`SAFETY_MARGIN` costs time when idle.** After block 3,500,000, 2 blocks can mean 2 minutes. QBFT blocks are final at once, and the relayer checks the validators' signatures, so 1 is also safe.

## Why `windowRoot` stays

`windowRoot` is the Merkle root of every block hash in an anchor's window. It allows one block to be proven with about 14 hashes, instead of reading up to 10,000 headers.

The first version of this plan removed it, because it assumed small, fixed windows of 600 blocks. With windows of up to 10,000 blocks, it is worth keeping:
- **It enables a proof endpoint for integrators.** Someone who can't reach a RoxChain node can check a block against Base without trusting our API. That matters for a private chain with one public node.
- **It can't be added later.** Once the contract is deployed, it would need a new contract.
- **It costs almost nothing:** one value in each anchor's event, and 84 lines of code.

## Steps

| Step | Change | Size | Before Sepolia? | Status |
|---|---|---|---|---|
| 1 | Remove the web page | S | No | Done |
| 2 | Choose the contract's ceiling at deployment | S | Yes | Done |
| 3 | Make the API the integration point | M | No | Done |
| 4 | Relayer without Postgres | L | No | Not now: Postgres stays |
| 5 | Remove Postgres from setup, CI and documentation | S | No | Dropped with step 4 |
| 6 | Rehearse the slower block rhythm | S | No | Done |
| 7 | Update the improvement plan | S | No | Done |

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

### 4. Relayer without Postgres: not now

**Decision (15 December 2026): Postgres stays.**

**What was considered.** Take the record of the anchor in flight from RoxCustody's transaction list instead of our own table.

**What RoxCustody's source showed** (`roxcustody-corporate-api`):
- `GET /transactions` can filter by wallet, receiver, type and status, and sorts by id. It returns the status, `createdAt`, `updatedAt` and the Base transaction hash.
- It does not return which anchor a transaction was for. The idempotency key is not selected, and `data` is `null` for contract calls. No endpoint finds a transaction by its key.
- The idempotency key is ours: custody prefixes it with the vault id and keeps it unique. The same key with the same call returns the existing transaction; with a different call, it answers `409`.

A relayer without a database is possible from this: wait while any of our contract calls is unfinished, and change the key after each failure. It was set aside because:
1. **Losing the database is harmless.** The relayer continues from the contract, and Base rejects a duplicate of the one anchor that may be in flight. Postgres needs no backups, only one container.
2. **The safety-critical part would depend on an API we do not control.** Its list behaviour was read from source code, not from a documented guarantee. A changed filter or a new status could make the relayer send twice, or wait forever.
3. **The gain is small:** about 300 lines and one container, for a rewrite of the anchoring loop and of many integration tests.
4. **The anchors are not predictable,** because the window depends on the head and on `.env` settings. The custody list would become a second database rather than none.

**If one container less ever matters:** replace Postgres with SQLite behind the existing `AnchorStore` interface. The design, the safety rules and the tests stay the same; a file lock replaces the Postgres lock.

### 5. Remove Postgres from setup, CI and documentation: dropped

Not needed while Postgres stays.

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
- Step 8 (Merkle proof) is now an API endpoint, as the web page is gone.
- Steps 6 (parallel header fetching), 7 (saving the watcher's progress) and 9 (second node) stay.

## Order

1. **Done:** steps 1, 2, 3, 6 and 7. Step 4 is set aside and step 5 dropped.
2. **Next:** deploy to Base Sepolia, and measure how long one anchor takes through custody.
3. **Then:** steps 6 to 9 of `docs/improvement-plan.md`, starting with saving the watcher's progress.
