# roxchain-anchor

Anchors **RoxChain** (Hyperledger Besu, QBFT) block history to **Base**, so
anyone can verify that a RoxChain block, a range of blocks, or the whole chain
has not been altered since it was anchored. You only need a public Base RPC and
read access to RoxChain block headers. You don't need to trust Rox.

> Status: contract, spec, verifier (CLI, watcher, HTTP API) and relayer are
> built and tested locally. Block hashes are confirmed on real RoxChain
> (20260) blocks. The relayer has anchored real RoxChain blocks through a local
> RoxCustody to a local test chain. Nothing is deployed on a public network.

**[Read the full guide](docs/guide.md)**: how it works, the API reference, and how to run it in production.

## Verify it yourself

```bash
npm install && npm run build          # dist/rox-verify.mjs is one file, needs only Node
export ROX_RPC_URL=... BASE_RPC_URL=... ANCHOR_CONTRACT=0x...

node dist/rox-verify.mjs block 1200                 # one block
node dist/rox-verify.mjs block 1200 --hash 0x...    # and that it has this hash
node dist/rox-verify.mjs range 1000 2000            # a range
node dist/rox-verify.mjs chain                      # everything from genesis
node dist/rox-verify.mjs anchors                    # list recent anchors
```

| Result | Exit code | Meaning |
|---|---|---|
| `VERIFIED` | 0 | The data matches an anchor that is final on Base |
| `MISMATCH` | 1 | This node's data contradicts the anchors. Try another node to tell a bad node from a rewritten chain |
| `WRONG_HASH` | 1 | The chain matches, but the block does not have the hash you passed |
| `PENDING` | 2 | Matches, but Base has not finalized the anchor yet |
| `NOT_YET_ANCHORED` | 2 | No anchor covers the block yet |
| error | 3 | Could not check. Says nothing about the chain |

Get the contract address from a source you trust: a fake contract would
"verify" a fake chain. The tool checks block headers; it does not yet check the
transactions a node lists for a block against that block's header.

A full `chain` run is long on a long chain: about 1,800 headers per second
from the public node, so roughly 5 hours per year of 1-second blocks.
`--fetch-ahead <n>` sets how many requests run at once (default 4); lower it
if the node limits requests.

**Watcher.** `chain --follow` checks everything once, then each new anchor as it
becomes final. It alerts on a mismatch, on missing anchors and on repeated RPC
failures. With `--state <file>` it saves its progress and continues from there
after a restart; if the contract's record of the saved anchor has changed, that
is a mismatch. Blocks it has already checked are not read again, so it also
checks the whole chain from genesis again in the background, once a week by
default (`--full-every <hours>`). Without `--state`, every start begins at genesis.

```bash
docker build --target watcher -t roxchain-anchor-watcher .
docker run -d --restart unless-stopped -v roxchain-watcher:/var/lib/rox-verify \
  -e ROX_RPC_URL -e BASE_RPC_URL -e ANCHOR_CONTRACT -e ALERT_WEBHOOK_URL roxchain-anchor-watcher
```

**HTTP API.** For apps that want an answer without running the check themselves.
It is read-only and needs no key. Whoever calls it trusts the server; the CLI
checks for itself. [`docs/openapi.json`](docs/openapi.json) describes it for
client generators. Browsers may call it only from the websites in
`API_CORS_ORIGIN`.

```bash
export ROX_RPC_URL=... BASE_RPC_URL=... ANCHOR_CONTRACT=0x...
node dist/verify-api.mjs                             # http://127.0.0.1:8080

docker build --target api -t roxchain-anchor-api .
docker run -d --restart unless-stopped -p 127.0.0.1:8080:8080 \
  -e ROX_RPC_URL -e BASE_RPC_URL -e ANCHOR_CONTRACT roxchain-anchor-api
```

| Request | Answer |
|---|---|
| `GET /v1/blocks/5000` | Is block 5000 unchanged? Add `?hash=0x...` to also check its hash |
| `GET /v1/range?from=100&to=6200` | The same for a range |
| `GET /v1/anchors?limit=20` | Newest anchors (up to 100) |
| `GET /v1/status` | Contract, chain and how far it is anchored |
| `GET /health` | The server is running |

`verified` is true only for `VERIFIED`; `status` has the values in the table
above, always with HTTP 200. Errors have `error` and `message`: 400
`BAD_REQUEST`, 422 `TOO_MANY_BLOCKS`, 502 `COULD_NOT_CHECK` (says nothing about
the blocks), 503 `BUSY`. Settings: `API_HOST`, `API_PORT`, `API_MAX_HEADERS`
(20000), `API_MAX_CONCURRENT` (4) and `API_CORS_ORIGIN` (none). It has no TLS or per-user rate limit: put
it behind a reverse proxy that does both.

## How it works

```
RoxChain blocks ──► relayer: verify headers and signatures, take the tip
                        │
                        ▼  anchor(seq, blockNumber, blockHash)
                 Base: RoxChainAnchor  (submitter = RoxCustody vault, admin = second RoxCustody vault)
                        ▲
verifier: findAnchor(N) → walk headers N…tip from any RoxChain RPC → compare
```

Each anchored block hash commits to every earlier block through `parentHash`,
and to all transactions, receipts and state through the header roots. See
[spec/SPEC.md](spec/SPEC.md).

## Layout

| Path | What |
|---|---|
| `spec/SPEC.md` | Normative spec: QBFT block hash, anchor hash, verification |
| `packages/core` | Block hash, anchor hash, header walk, contract reader, RPC client |
| `packages/verifier` | `rox-verify` CLI, watcher, HTTP API and library |
| `packages/relayer` | Anchoring loop, RoxCustody signer, single-instance lease |
| `contracts/` | `RoxChainAnchor.sol` (Foundry), tests, deploy script |
| `test-vectors/` | Real Besu QBFT headers with expected hashes |
| `devnet/` | Local 4-validator QBFT network with RoxChain's forks (Cancun, zero base fee); `qbftConfigFile.idle.json` imitates RoxChain's slower idle blocks |
| `tools/collect-vectors.ts` | Recompute hashes from any RoxChain RPC and write vectors |
| `tools/list-validators.ts` | Print who signs RoxChain blocks and where that changed |
| `tools/integration.sh` | Full local test of everything except RoxCustody |
| `tools/idle-rehearsal.sh` | The relayer and watcher on a chain with slow idle blocks |
| `local/` | Scripts to run everything on one machine with RoxCustody |
| `docker-compose.yml` | Production stack: relayer, watcher, API |
| `docs/guide.md` | Full guide: how it works, API reference, going to production |

## Requirements

- Node.js ≥ 22.18 (runs TypeScript directly; no build step)
- Foundry (`forge`, `anvil`, `cast`)
- Besu (only for the local devnet), e.g. `BESU=/path/to/besu`

## Quick start

```bash
npm install
git clone --depth 1 --branch v1.9.7 https://github.com/foundry-rs/forge-std contracts/lib/forge-std

npm test                 # unit tests + contract tests
npm run typecheck

BESU=/path/to/besu npm run test:integration   # devnet + anvil, end to end
BESU=/path/to/besu npm run test:idle          # slow idle blocks, about 4 minutes
```

### Check hashes against a real RoxChain node

```bash
node tools/collect-vectors.ts --rpc https://<roxchain-rpc> --from 1000 --count 50 --out test-vectors/roxchain-20260.json
```

## Relayer

```bash
cp .env.example .env      # fill it in
node --env-file=.env packages/relayer/src/main.ts --dry-run
```

A dry run verifies the next window and prints the exact call without sending
anything. The real loop needs `ANCHORING_ENABLED=true`, `ROX_VALIDATORS` and the
`CUSTODY_*` settings. Give each relayer its own RoxCustody API key: custody
deletes a key when two processes use it.

How the loop stays safe:

- It keeps no database. Each anchor covers one `ANCHOR_INTERVAL_MIN` period by
  the block timestamps, so the call for a `seq` follows from the contract and the
  headers alone. After a crash it builds the same call and resends it with the
  same idempotency key; custody returns the transaction it already has.
- One anchor is in flight at a time. A lease file (`LOCK_FILE`) refuses a second relayer.
- A new attempt is made only after the signer reports a final failure and the
  contract still expects that `seq`.
- Inclusion and finality are read from the contract. The signer's word is a hint.
- It anchors only a block signed by a quorum of the validators in
  `ROX_VALIDATORS`, so a compromised RoxChain node cannot pass off a false chain.
- It **halts** and alerts if RoxChain headers do not add up twice in a row, for
  example when the next range does not link to a false anchor on Base. Restart it
  after someone has looked.

`/metrics` (Prometheus) and `/health` are on port 9464.

## Security model (v1)

- `submitter`: can only append the next anchor. In production it's a
  RoxCustody vault wallet (MPC).
- `admin`: can only replace the submitter. It's a second RoxCustody
  vault with no API key, used by hand only.
- Old anchors can't be edited or deleted, and one anchor can advance at most
  10,000 blocks (`MAX_STEP`).
- A compromised submitter could append false anchors, which watchers detect.
  Replacing the submitter stops more of them, but a false anchor can't be
  removed: the way back is a new contract. See
  [Replace the contract](docs/guide.md#replace-the-contract).
- Planned: on-chain QBFT seal verification, so anchors don't depend on
  trusting the submitter.
