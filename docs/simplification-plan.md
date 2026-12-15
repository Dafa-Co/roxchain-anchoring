# Simplification plan

**Goal:** fewer parts to run.
- Remove the relayer's Postgres database.
- Remove the web page; the HTTP API is how other systems integrate.
- Control the anchoring rhythm from settings, without changing the contract.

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
| 4 | Relayer without Postgres | L | No | Waiting for RoxCustody |
| 5 | Remove Postgres from setup, CI and documentation | S | No | After step 4 |
| 6 | Rehearse the slower block rhythm | S | No | Done |
| 7 | Update the improvement plan | S | No |  |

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

**Why the database exists today:** the call depends on the RoxChain head when it is built. After a crash, the relayer could build a different call for the same anchor number, so it saves the call and its RoxCustody submission id before sending.

**What replaces it:** RoxCustody's list of transactions. The anchoring vault is used only for anchoring, so every transaction it sends to the contract is ours. Custody's `GET /transactions?search=<contract address>` lists them.

Each tick:
1. Read `nextSeq` from the contract.
2. Read the newest custody transactions sent to the contract.
3. **One is still in progress** (pending, broadcasting, or a state we don't act on): wait for it. The contract decides when it has landed. Use its creation time for the "has not landed" alert.
4. **The newest one failed and the contract still expects this anchor:** retry after the delay, timed from when it failed.
5. **None is in progress:** if the interval has passed, build the next anchor and send it. The idempotency key is `roxchain-anchor:<base chain>:<contract>:<seq>:<last block>:<attempt>`, where `<attempt>` counts the failed custody transactions for this anchor.

| Job | Today | Without the database |
|---|---|---|
| Find the anchor in flight after a restart | `submission_id` column | Custody's list |
| Count attempts | `attempt` column | Failed transactions for this anchor in custody's list |
| Retry timing | `not_before` column | Time of the failure in custody |
| When the next anchor is due | `prepared_at` column | Time of the newest custody transaction |
| Send an HTTP request again safely | Idempotency key | Same |
| Notice a false anchor on Base | Compare with the saved row | The next window must link to the last anchor's block hash. A false hash stops the relayer, as it already does. The watcher checks every anchor |
| Only one relayer | Postgres lock | One container. Two relayers would share the API key, which custody deletes |

**Remove:** `store.ts`, `reconcile`, `requireSameAnchor`, the "not made from this database" alert, the `pg` dependency and `DATABASE_URL`.

**Confirm with the custody team first:**
- The transaction list includes the status, the creation and update times, and the idempotency key or the call data. Either tells which anchor a transaction was for.
- It can be searched by contract address and is sorted newest first.
- Idempotency keys never expire.

**If custody can't promise these, keep Postgres.** It works and is tested. This step is the only one that depends on custody.

**Done when** tests cover:
- a crash after sending, before the answer was read;
- a restart while a transaction is in progress;
- a restart in the middle of retries;
- a failure followed by a retry;
- a false anchor on Base, which must stop the relayer.

### 5. Remove Postgres from setup, CI and documentation

**Change**
- `docker-compose.yml`: remove the `db` service and its volume.
- `.env.example` and `.env`: remove `DATABASE_URL` and `POSTGRES_PASSWORD`.
- `.github/workflows/ci.yml`: remove the Postgres service.
- `tools/integration.sh` and the `local/` scripts: remove the database container.
- `README.md`, `docs/guide.md` and `docs/deploy-base-sepolia.md`: update the settings and the one-container rule.

**Done when** `docker compose up -d` starts only the relayer, and a dry run works.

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

In `docs/improvement-plan.md`:
- Step 2 (Postgres tests in CI): replaced by this plan if step 4 is done.
- Step 6 (fetching headers in parallel): keep. It shortens the catch-up of 181 anchors.
- Step 7 (saving the watcher's progress): keep.
- Step 8 (Merkle proof): keep, as an API endpoint instead of the web page.
- Step 9 (second node): keep, optional.

## Order

1. **Now:** step 2, then deploy to Base Sepolia. Measure how long one anchor takes through custody.
2. **Next:** steps 1, 3 and 6. They don't depend on custody.
3. **Once custody confirms its list and keys:** steps 4 and 5.
