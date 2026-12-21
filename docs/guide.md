# RoxChain anchoring guide

What it is, how it works, how to use it, and how to run it in production.

Status: **working end to end on a local setup. Not deployed on any public network yet.** The exact rules are in [spec/SPEC.md](../spec/SPEC.md).

All commands run from the root of this repository.

## 1. What it does

RoxChain is run by its own validators, so an outsider has to trust them not to rewrite history.

Anchoring removes most of that need. Every few minutes, the hash of a recent RoxChain block is written to a contract on **Base**, a public network Rox does not control. Nobody, including Rox, can edit or delete what is written there. Anyone can then compare RoxChain with it, without an account and without asking Rox.

### Why one block hash is enough

Each block contains the hash of the block before it. Changing an old block changes its hash, which changes the next block's hash, and so on up to the newest one. The anchored hash would then no longer match. So one hash covers **all blocks before it**, including their transactions, receipts and balances.

### What it proves, and what it does not

| It proves | It does not prove |
|---|---|
| A block has not changed since it was anchored | That the block's content was correct or honest in the first place |
| A whole range, or the full history up to the last anchor, is intact | Anything about blocks newer than the last anchor |
| A block has exactly the hash you were given | That the transaction list a node shows you belongs to that block (the tool checks block headers only, for now) |

## 2. How it works

```
 RoxChain                    Relayer                     RoxCustody              Base
 blocks  ──read──►  check every block hash  ──call──►  sign and send  ──►  RoxChainAnchor
                    build the next anchor                                    contract
                            ▲                                                   │
                            └────────── read back: is it there? is it final? ───┤
                                                                                │
 RoxChain blocks ──read──►  Verifier (anyone)  ◄───────read the anchors─────────┘
```

| Part | Job |
|---|---|
| **Contract** (`RoxChainAnchor`) | Stores the anchors in order. They cannot be changed, and the contract cannot be upgraded or paused |
| **Relayer** | Reads RoxChain, checks every block, prepares the next anchor and asks RoxCustody to send it |
| **RoxCustody** | Holds the signing key and pays the fee. The relayer never sees the key |
| **Verifier** (`rox-verify`) | Lets anyone check a block, a range or the whole chain. Needs no access to Rox systems |
| **Watcher** | The verifier running all the time, sending an alert if something does not match |

### The life of one anchor

1. The relayer picks the next range of blocks: from the block after the last anchor to the last block of that block's 10-minute period, measured by the time in the block headers. The range is known once a block of the next period exists.
2. It checks that enough of the trusted validators signed the last block of the range, recalculates every block hash itself, and checks that each block links to the one before.
3. It asks RoxCustody to send the call, with an idempotency key made of the anchor's number and the attempt.
4. RoxCustody simulates the call, signs it and sends it to Base.
5. The relayer reads the contract until the anchor is there and Base has finalized it.

The relayer keeps no database. The range follows only from the contract and the block headers, so after a restart the relayer builds exactly the same call, and RoxCustody answers the same key with the transaction it already has.

### Who can do what

| Role | Held by | Can do |
|---|---|---|
| Submitter | A RoxCustody vault wallet | Only add the next anchor |
| Admin | A second RoxCustody vault, with no API key | Only replace the submitter |

If the submitter key were stolen, the thief could add false new anchors but could not touch old ones. The watcher would detect them, and the admin would replace the submitter. A false anchor cannot be removed, so anchoring then continues on a new contract: see [Replace the contract](#replace-the-contract).

### When something goes wrong

- **The relayer crashes:** it builds the same call again and sends it with the same key. RoxCustody returns the transaction it already has, so no duplicate is sent. If earlier attempts failed, it walks past their keys.
- **RoxCustody is down:** the relayer waits, alerts after three failures, and continues when custody is back.
- **An attempt fails for good:** if the contract still expects that anchor, the relayer sends it again with the next key, after a back-off.
- **The settings change while an anchor is in flight:** the new call no longer matches the key, and RoxCustody refuses it. The relayer waits until nothing of ours is unfinished in custody, then uses the next key.
- **A second relayer is started:** it finds the lease file held and refuses to start. Keep the file on a volume that both would share (`LOCK_FILE`; Docker Compose does this).
- **RoxChain's blocks do not add up:** the relayer alerts, submits nothing and reads them again. If they are still wrong, it stops until a person has looked.
- **A block names validators we do not trust:** the relayer alerts and anchors nothing until `ROX_VALIDATORS` is updated. See [The validator list](#the-validator-list).
- **Base holds a false anchor:** the next range does not link to it, so the relayer stops and alerts. A person must look before restarting it.

## 3. What has been tested

| Test | Result |
|---|---|
| Block hashes recalculated on the real RoxChain (20260), samples across the chain | All match |
| Anchors of real RoxChain blocks, signed by RoxCustody, sent to a local test chain | Passed |
| Same request sent twice | Same transaction returned, no duplicate |
| Wrong anchor number | Rejected before signing |
| Relayer killed right after sending | Recovered, no duplicate |
| RoxCustody services stopped and restarted | Waited, then continued |
| Public verifier against those anchors | Verified; a made-up hash was rejected |

These ran before the relayer dropped its database (16 December 2026). The new relayer passes the local end-to-end and idle tests, but has not yet run against RoxCustody itself: its key handling and the "anything unfinished" query need that run.

Still to do: the runs above with the new relayer, a public test network (Base Sepolia), then Base mainnet.

## 4. How to use it: check RoxChain

Anyone can do this. You need Node.js 22.18 or newer.

```bash
npm install && npm run build

export ROX_RPC_URL=https://ro-dev.roxchain.io
export BASE_RPC_URL=<a Base RPC>
export ANCHOR_CONTRACT=<the contract address>
```

There is no public contract address yet. With the local setup of section 6 running, `local/verify.sh` fills these in, for example `local/verify.sh block 5000`.

| You want to | Command |
|---|---|
| Check one block | `node dist/rox-verify.mjs block 5000` |
| Check that a block has a given hash | `node dist/rox-verify.mjs block 5000 --hash 0x...` |
| Check a range | `node dist/rox-verify.mjs range 100 6200` |
| Check everything anchored so far | `node dist/rox-verify.mjs chain` |
| Keep checking new anchors (watcher) | `node dist/rox-verify.mjs chain --follow --state watcher.json` |
| List recent anchors | `node dist/rox-verify.mjs anchors` |

Example:

```
$ node dist/rox-verify.mjs range 100 6200
VERIFIED: blocks 100 to 6200
  hash of block 6200: 0xf7de0f5bf3e64f55ce643deea67f78ef67283a2148dfea0a25b536723e5a3879
  anchor 11 on Base records block 6499: 0x69f3f2e481c1f2a2cd40a842a043f6007e85b86eb80266f7dcccf21c2298a1fd
  6400 headers recomputed and linked up to that anchor
```

### What the answer means

| Answer | Exit code | Meaning |
|---|---|---|
| `VERIFIED` | 0 | The blocks match an anchor that is final on Base |
| `MISMATCH` | 1 | This node's data contradicts the anchors. Try another RoxChain node, to tell a bad node from a rewritten chain |
| `WRONG_HASH` | 1 | The chain is fine, but the block does not have the hash you gave |
| `PENDING` | 2 | Matches, but Base has not finalized the anchor yet |
| `NOT_YET_ANCHORED` | 2 | The block is newer than the last anchor. Try again later |
| An error | 3 | The check could not run. This says nothing about the chain |

Always take the contract address from a source you trust. A fake contract would "verify" a fake chain.

## 5. How to use it: the HTTP API

For other systems, such as an explorer or Rox Register, that want a JSON answer. It only reads, so it needs no key or login of its own.

**[`docs/openapi.json`](openapi.json)** describes every endpoint, field and error in OpenAPI 3.1. Use it to generate a client, or import it into Postman or Swagger UI. The tests check every answer against it, so it stays accurate.

**Trust:** whoever calls the API trusts the server that runs it. People who want to check for themselves should use the command-line tool.

### Start it

On the local setup (section 6), after `start.sh`:

```bash
local/run-api.sh          # http://127.0.0.1:8080, Ctrl+C stops it
```

On a server:

```bash
cp .env.example .env                         # fill in ROX_RPC_URL, BASE_RPC_URL and ANCHOR_CONTRACT
docker compose up -d api                     # http://127.0.0.1:8080
```

Put it behind a reverse proxy, such as nginx, that adds HTTPS and a rate limit. The API has neither. If only known partners may call it, check an API key or their IP addresses in the proxy too.

**Browsers.** Other servers can always call the API. A web page in a browser can call it only from a website listed in `API_CORS_ORIGIN`. By default none is listed.

### Endpoints

All requests are `GET`.

| Endpoint | What it answers |
|---|---|
| `/v1/blocks/{number}` | Is this block unchanged? |
| `/v1/range?from=&to=` | Is every block in this range unchanged? |
| `/v1/anchors` | What are the newest anchors? |
| `/v1/status` | How far is RoxChain anchored? |
| `/health` | Is the API running? |

#### `GET /v1/blocks/{number}`

| Parameter | Required | Meaning |
|---|---|---|
| `number` | Yes | Block number, for example `5000` |
| `hash` | No | A hash to compare with this block, `0x` and 64 hex characters |

**Send `hash` when you are checking a record you hold**, such as a transaction receipt or a certificate that names a block and its hash. Without it, `VERIFIED` only says that the chain, as the API's RoxChain node serves it, matches the anchors. With it, `VERIFIED` also says that your hash is the real one, and `WRONG_HASH` says it is not.

```bash
curl "http://127.0.0.1:8080/v1/blocks/5000?hash=0xc2ab538aa2965c35eeaf98cf6668051f1ee772b1d96a94477500d493e1eff17d"
```

```json
{
  "status": "VERIFIED",
  "verified": true,
  "from": 5000,
  "to": 5000,
  "blockHash": "0xc2ab538aa2965c35eeaf98cf6668051f1ee772b1d96a94477500d493e1eff17d",
  "anchor": {
    "seq": 9,
    "blockNumber": 5499,
    "blockHash": "0xd333863ac16c4d209881c19e4d4f43e6ad42ad2f66e60395203c158713310a3b"
  },
  "headersChecked": 500,
  "contract": "0x5FbDB2315678afecb367f032d93F642f64180aa3"
}
```

| Field | Meaning |
|---|---|
| `verified` | **The field to use.** `true` only when `status` is `VERIFIED` |
| `status` | `VERIFIED`, `PENDING`, `NOT_YET_ANCHORED`, `MISMATCH` or `WRONG_HASH`, as explained in section 4 |
| `blockHash` | The recalculated hash of block `to`. `null` if it was not reached |
| `anchor` | The anchor on Base the block was checked against, or `null` |
| `headersChecked` | How many blocks were recalculated for this check |
| `contract` | The anchor contract used. Compare it with the published address |
| `lastAnchoredBlock` | Only with `NOT_YET_ANCHORED`: the newest anchored block |
| `mismatch` | Only with `MISMATCH`: the first bad `block` and the `reason` |

`"verified": false` does not always mean something is wrong. A block that is too new gives:

```json
{
  "status": "NOT_YET_ANCHORED",
  "verified": false,
  "from": 1600000,
  "to": 1600000,
  "blockHash": null,
  "anchor": null,
  "headersChecked": 0,
  "lastAnchoredBlock": 223499,
  "contract": "0x5FbDB2315678afecb367f032d93F642f64180aa3"
}
```

#### `GET /v1/range`

| Parameter | Required | Meaning |
|---|---|---|
| `from` | Yes | First block |
| `to` | Yes | Last block |
| `hash` | No | A hash to compare with the **last** block |

```bash
curl "http://127.0.0.1:8080/v1/range?from=5000&to=5400"
```

The answer has the same fields as for one block.

#### `GET /v1/anchors`

| Parameter | Required | Meaning |
|---|---|---|
| `limit` | No | How many anchors, 1 to 100 (default 20) |

```bash
curl "http://127.0.0.1:8080/v1/anchors?limit=1"
```

```json
{
  "contract": "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  "anchors": [
    {
      "seq": 445,
      "blockNumber": 223499,
      "blockHash": "0x2b87161ec6d3e7f0f3b328a89e2fd337f81dcc716ace8f5066094f2325f6cf86",
      "anchorHash": "0x4dcd4a075eca37e4b18d695220903a52497051182630a9e568585c89283a50ea",
      "final": true
    }
  ]
}
```

The newest anchor comes first. `final` is `true` once Base has finalized it.

#### `GET /v1/status`

```bash
curl http://127.0.0.1:8080/v1/status
```

```json
{
  "contract": "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  "roxChainId": 20260,
  "roxGenesisHash": "0x339caf85ca13b954e6c445b9c8c345bd354b14c10b506b2c46c70e927970b327",
  "anchors": 446,
  "lastAnchoredBlock": 223499,
  "lastFinalBlock": 223499
}
```

#### `GET /health`

Answers `{"ok":true}` while the API is running. It does not test the RoxChain or Base connection; `/v1/status` reads Base.

### Errors

An error means the check did not run. It says nothing about the blocks.

```json
{ "error": "BAD_REQUEST", "message": "the block must be a whole block number" }
```

| HTTP code | `error` | What to do |
|---|---|---|
| 400 | `BAD_REQUEST` | Correct the parameter named in `message` |
| 404 | `NOT_FOUND` | Check the URL |
| 405 | `METHOD_NOT_ALLOWED` | Use `GET` |
| 422 | `TOO_MANY_BLOCKS` | Ask for a smaller range, or use the command-line tool |
| 502 | `COULD_NOT_CHECK` | RoxChain or Base could not be read. Try again later |
| 503 | `BUSY` | Too many checks are running. Try again after the seconds in the `Retry-After` header |

`MISMATCH` and `WRONG_HASH` are answers, not errors, so they come with HTTP 200.

### Call it from a NestJS app

```ts
const { data } = await firstValueFrom(
  this.httpService.get(`${VERIFY_API_URL}/v1/blocks/${blockNumber}`, {
    params: { hash },
    timeout: 60_000,
  }),
);
if (!data.verified) {
  // data.status says why
}
```

Allow a long timeout. A first check can take from about 2 seconds to over a minute, depending on how many blocks it must read; a block already verified is answered at once.

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `ROX_RPC_URL`, `BASE_RPC_URL`, `ANCHOR_CONTRACT` | Required | Where to read RoxChain, Base and the anchors |
| `API_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Address to listen on |
| `API_PORT` | `8080` | Port |
| `API_MAX_HEADERS` | `20000` | Most blocks one request may check |
| `API_MAX_CONCURRENT` | `4` | Checks running at the same time |
| `API_CORS_ORIGIN` | none | Websites allowed to call it from a browser: `*` for any, or a comma-separated list such as `https://explorer.example,https://app.example` |

`API_MAX_HEADERS` must be at least as large as the relayer's `MAX_WINDOW`. Otherwise blocks far from their anchor always answer `TOO_MANY_BLOCKS`. The defaults fit together.

## 6. How to use it: run the local setup

For developers at Rox: this anchors real RoxChain blocks through RoxCustody on your own machine, with a local test chain in place of Base. It needs the RoxCustody source in `~/roxcustody` (or set `ROXCUSTODY_DIR`), already built, with its MySQL, Redis and RabbitMQ containers running.

### Every day

```bash
local/start.sh                 # test chain, RoxCustody, signing nodes
local/run-relayer.sh           # anchors until Ctrl+C
local/run-api.sh               # optional: the HTTP API, in another terminal
local/verify.sh block 5000     # check a block, in another terminal
local/stop.sh                  # stop the relayer and API first, with Ctrl+C
```

It uses small ranges of 500 blocks, so a new anchor appears every few seconds while it catches up.

### The first time

1. Run `local/start.sh`.
2. In RoxCustody, create a vault of type *internal* with the Base Sepolia ETH asset. Note its vault id, wallet id and wallet address. Custody checks fees against the balance in its own database, so that wallet also needs a balance there.
3. Deploy the contract on the test chain: `local/deploy.sh <wallet address>`
4. Create the vault's API key with your custody login: `node local/get-api-key.mjs <vault id> <wallet id>`

Everything this creates stays in `local/.data/`, which git ignores: the API key, logs, and the test chain with its contract and anchors. Do not delete it unless you want to start over.

> **Use the custody API key in one program only.** If two programs use the same key, RoxCustody treats it as stolen and deletes it. Do not run two relayers, and do not use the key in Postman.

## 7. How to use it: go to production

Do all of this on **Base Sepolia** first (`BASE_CHAIN_ID=84532`), then on **Base mainnet** (`8453`).

1. **Create two RoxCustody vaults**, each with a wallet on Base:
   - the **anchoring vault**, with an API key. It adds the anchors.
   - the **admin vault**, without an API key. It can only replace the anchoring vault's wallet.

2. **Deploy the contract once**, from any wallet with a little ETH on Base. That wallet gets no rights. The command asks for its private key:

   ```bash
   cd contracts
   git clone --depth 1 --branch v1.9.7 https://github.com/foundry-rs/forge-std lib/forge-std
   export ROX_CHAIN_ID=20260
   export ROX_GENESIS_HASH=0x339caf85ca13b954e6c445b9c8c345bd354b14c10b506b2c46c70e927970b327
   export ANCHOR_ADMIN=<admin vault wallet address>
   export ANCHOR_SUBMITTER=<anchoring vault wallet address>
   export ANCHOR_MAX_STEP=10000   # optional: most blocks per anchor, 10000 if not set
   forge script script/Deploy.s.sol --rpc-url <Base RPC> --broadcast --interactives 1
   cd ..
   ```

   Check the values on [Basescan](https://basescan.org). The admin, chain id, genesis hash and the ceiling of blocks per anchor (`MAX_STEP`) can never be changed; a mistake means deploying again. See [deploy-base-sepolia.md](deploy-base-sepolia.md#2-set-the-values) for choosing the ceiling.

3. **Send ETH on Base to the anchoring vault's wallet.** It pays the fee for each anchor.

4. **Copy `.env.example` to `.env`** and fill it in:

   | Setting | Meaning |
   |---|---|
   | `ROX_RPC_URL`, `ROX_CHAIN_ID` | RoxChain node, and `20260` |
   | `ROX_VALIDATORS` | Who signs RoxChain blocks. See [The validator list](#the-validator-list) |
   | `BASE_RPC_URL`, `BASE_CHAIN_ID` | Base node, and `84532` or `8453` |
   | `ANCHOR_CONTRACT` | The address from step 2 |
   | `CUSTODY_API_URL`, `CUSTODY_API_KEY`, `CUSTODY_WALLET_ID` | RoxCustody address ending in `/api/integration`, the anchoring vault's API key, its wallet id |
   | `ANCHOR_INTERVAL_MIN` | Length of the periods an anchor covers, in minutes (default 10). Changing it while an anchor is in flight makes the relayer wait for that anchor first |
   | `MAX_WINDOW` | Most blocks per anchor (default 1,000). It can be changed at any time, up to the contract's `MAX_STEP`. Larger makes checks of old blocks slower |
   | `FETCH_AHEAD` | RoxChain requests in flight at once while reading headers (default 4, at most 64). Lower it if the node limits requests |
   | `ALERT_WEBHOOK_URL` | Where alerts are sent. Set it in production |

5. **Test without sending anything:**

   ```bash
   docker compose run --rm --no-deps relayer --dry-run
   ```

   The `signatures` line must say that a quorum of the trusted validators signed.

6. **Start anchoring:** set `ANCHORING_ENABLED=true` in `.env`, then:

   ```bash
   docker compose up -d
   docker compose logs -f relayer
   ```

   Run exactly one relayer. The first run catches up from block 0, one 10-minute period after another: about 3,000 anchors of 600 blocks for a chain of 1.8 million blocks. Reading and checking the headers takes about 15 minutes, at about 1,800 blocks per second from the public node; each anchor also has to go through RoxCustody and Base, one at a time.

7. **Start the watcher and the API**, ideally on another machine that uses a different RoxChain node. They need only `ROX_RPC_URL`, `BASE_RPC_URL`, `ANCHOR_CONTRACT` and `ALERT_WEBHOOK_URL` in `.env`:

   ```bash
   docker compose up -d watcher api
   ```

   Put a reverse proxy with HTTPS and a rate limit in front of the API.

   The watcher saves its progress in the `watcher` volume and continues from it after a restart. The first start checks the whole chain from genesis, which can take hours. After that it checks only new anchors, and once a week it checks everything from genesis again in the background (`--full-every <hours>`). Deleting the volume makes it start over.

8. **Publish the contract address** where people will look for it: the website, the documentation and this repository. To publish the downloads too, push a version tag such as `v0.1.0`; GitHub then builds and attaches `rox-verify.mjs` and the API.

### Anchoring rhythm and alert timings

Until block 3,500,000, RoxChain makes a block every second. From then on, a block every 2 seconds when there are transactions and every minute when idle. The relayer anchors one period of `ANCHOR_INTERVAL_MIN` minutes at a time, by the time in the block headers, so the rhythm of anchors does not change: 600 blocks per anchor before block 3,500,000, at most 300 when busy after it, and about 10 when idle. An anchor goes out once the first block of the next period exists: about a second after the period ends, or up to a minute when idle.

| Setting | Default | On an idle chain |
|---|---|---|
| `ANCHOR_INTERVAL_MIN` | 10 | Unchanged |
| `SAFETY_MARGIN` | 0 blocks | Each block of margin is up to another minute. The relayer already waits for a block after the range, QBFT blocks are final at once, and it checks the validators' signatures |
| `LAG_AFTER_MIN` (relayer) and `--max-lag` (watcher) | 3 × interval + 30, and 60 | Must stay above `ANCHOR_INTERVAL_MIN` + (`SAFETY_MARGIN` + 1) minutes + the time Base takes to finalize. The defaults leave room; check Base's finalization time on Sepolia |

`npm run test:idle` rehearses this on a local network whose idle blocks come every 5 seconds. It checks three things:
- anchors keep coming on time;
- neither the relayer nor the watcher raises a false alert;
- both alert when anchoring really stops.

### Watching its health

The relayer serves two pages on port 9464:

- `/health` answers 200 when all is well, and 503 when the relayer has halted or stopped making progress.
- `/metrics` has numbers for Prometheus, such as `roxanchor_finalized_block` and `roxanchor_halted`.

| Alert | What to do |
|---|---|
| `RoxChain data does not add up, reading it again` | Nothing if it happens once. If it keeps coming back, check the RoxChain node |
| `not anchoring: ... names validators` | Ask whoever runs the validators whether they changed. If yes, update `ROX_VALIDATORS`. If no, the RoxChain node cannot be trusted |
| `anchoring stopped` | Find out why before restarting: RoxChain data did not add up, or Base holds an anchor we did not make |
| `the contract accepts X, but the signer is Y` | The wrong wallet is configured, or the admin replaced the submitter |
| `has not landed ... after submission` | Check the transaction in RoxCustody, and the wallet's ETH balance |
| `no anchor was finalized for ...` | Check the relayer log, RoxCustody and the Base RPC |
| `RoxCustody rejected the API key` | The key was probably deleted because two programs used it. Generate a new one and find the second program |

The watcher sends these, from `rox-verify`:

| Alert | What to do |
|---|---|
| `RoxChain does not match its anchors` | Check with another RoxChain node. If it agrees, history was changed after it was anchored: treat it as an incident |
| `the full check from genesis found ...` | The same, for a block older than the saved progress. It repeats every round until the chain checks out again |
| `no new final anchor for ...` | The relayer is not anchoring. Check its health page and log |
| `cannot verify, ... failures in a row` | The watcher cannot read RoxChain or Base. Check its RPC URLs |
| `cannot save progress to ...` | Check the `watcher` volume. Until it is fixed, a restart checks again from genesis |

### The validator list

The relayer anchors only blocks that enough RoxChain validators signed: 3 of 4, for example. `ROX_VALIDATORS` says who they are, with the first block each list applies to:

```
ROX_VALIDATORS=0:<address>,<address>,<address>,<address>
```

**Whoever runs the validators must confirm the list from their own records.** A list taken only from a RoxChain node protects against nothing, because a compromised node can name its own validators. To get a list to compare with:

```bash
node tools/list-validators.ts --rpc https://ro-dev.roxchain.io
```

**When the validators change**, add the new list after a semicolon, with the first block it applies to, and restart the relayer. Keep the earlier ones, which are needed to anchor older blocks:

```
ROX_VALIDATORS=0:<old addresses>;1900000:<new addresses>
```

Until then the relayer waits and sends an alert, so agree on this before each change. Nothing is lost: the waiting blocks are anchored afterwards.

### Replace the contract

Needed if a false anchor was added, for example with a stolen submitter key. It cannot be removed, the relayer halts, and a check of the whole chain fails from that point.

1. **Stop the relayer**, and use the admin vault to replace the submitter with a wallet you control: `setSubmitter(<address>)`. Nothing more can then be added by the thief.
2. **Find the last good anchor:** run `node dist/rox-verify.mjs chain`. It names the first bad anchor and the last block that checked out.
3. **Deploy a new contract** as in step 2 of this section, with a new anchoring vault.
4. **Set the new values in `.env`:** `ANCHOR_CONTRACT`, `CUSTODY_API_KEY` and `CUSTODY_WALLET_ID`. Start the relayer; it anchors again from block 0. Its idempotency keys name the contract, so they do not clash with the old ones.
5. **Update the watcher and the API** with the new address.
6. **Publish the new address**, and say up to which block the old contract is valid. Up to there, it still proves when the blocks were first anchored.

The integration test carries out steps 1 to 4 on a local network.

## 8. Running the tests

```bash
npm test                                                    # quick tests, needs Foundry
BESU=/path/to/besu npm run test:integration        # full test, also needs Besu
```
