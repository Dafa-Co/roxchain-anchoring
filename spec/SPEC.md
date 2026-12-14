# RoxChain Anchor Specification

Version: 0.1 (draft) · Status: normative for v1

This document lets anyone independently implement anchoring and verification.
The reference implementation is `packages/core` (TypeScript) and
`contracts/src/RoxChainAnchor.sol`. Test vectors live in `test-vectors/`.

The key words MUST, MUST NOT and SHOULD are used as in RFC 2119.

## 1. Purpose

RoxChain is a Hyperledger Besu network using QBFT consensus. Its block
history is anchored to **Base** by recording, at intervals, the hash of a
RoxChain block in the `RoxChainAnchor` contract. Anyone can then check that
any RoxChain block, range of blocks, or the whole chain up to the latest
anchor has not been altered since it was anchored.

## 2. What an anchored block hash commits to

A Besu block header contains `parentHash`, `stateRoot`, `transactionsRoot`
and `receiptsRoot`. The block hash (§3) is a hash over the header. An anchored
block hash therefore commits to:

- every transaction and receipt (event log) in that block;
- the complete world state after that block;
- through `parentHash`, every earlier block back to genesis.

Anchoring proves that data is **unchanged since it was anchored**. It does
not prove the blocks were correctly executed.

## 3. QBFT on-chain block hash

For a header `H` with number `n`:

```
blockHash(H) = keccak256(RLP(fields(H')))
```

where `H'` equals `H` except for `extraData`:

- if `n == 0` (genesis): `extraData` is used unchanged;
- otherwise, `extraData` is decoded as the QBFT list
  `[vanity, validators, vote, round, commitSeals]` and re-encoded as
  `RLP([vanity, validators, vote, 0x (empty bytes), [] (empty list)])`.

The commit seals are excluded because validators sign the block after it is
proposed, and the round is zeroed so a block re-proposed in a later round keeps
its hash. Source: Besu `BftBlockHashing.calculateHashOfBftBlockOnchain` and
`QbftExtraDataCodec.encodeWithoutCommitSealsAndRoundNumber`.

`fields(H')` is the RLP list, in this order:

| # | Field | Encoding |
|---|---|---|
| 1 | parentHash | 32 bytes |
| 2 | ommersHash (`sha3Uncles`) | 32 bytes |
| 3 | coinbase (`miner`) | 20 bytes |
| 4 | stateRoot | 32 bytes |
| 5 | transactionsRoot | 32 bytes |
| 6 | receiptsRoot | 32 bytes |
| 7 | logsBloom | 256 bytes |
| 8 | difficulty | minimal big-endian scalar |
| 9 | number | scalar |
| 10 | gasLimit | scalar |
| 11 | gasUsed | scalar |
| 12 | timestamp | scalar |
| 13 | extraData | bytes (as defined above) |
| 14 | mixHash | 32 bytes |
| 15 | nonce | **fixed 8 bytes** |
| 16 | baseFeePerGas | scalar, if present |
| 17 | withdrawalsRoot | 32 bytes, if 16 present and this present |
| 18–19 | blobGasUsed, excessBlobGas | scalars, if 17 present and both present |
| 20 | parentBeaconBlockRoot | 32 bytes, if 18–19 present and this present |
| 21 | requestsHash | 32 bytes, if 20 present and this present |
| 22 | blockAccessListHash | 32 bytes, if 21 present and this present |
| 23 | slotNumber | scalar, if 22 present and this present |

A scalar is the minimal big-endian byte string (zero is the empty string).
Optional fields cascade: a field is written only if every earlier optional
field was written.

A verifier MUST recompute `blockHash` from the header fields and MUST NOT rely
on a `hash` value reported by an RPC node.

### 3.1 Commit seals

The fifth item of `extraData`, `commitSeals`, holds the validators' signatures.
Each is 65 bytes, `r ‖ s ‖ v` with `v` 0 or 1, over

```
sealHash(H) = keccak256(RLP(fields(H'')))
```

where `H''` equals `H` except that `extraData` is re-encoded as
`RLP([vanity, validators, vote, round, [] (empty list)])`. Unlike in the block
hash, the round is kept.

A block is **committed** by a validator set of size `n` if at least
`ceil(2n / 3)` different members of the set signed `sealHash(H)`. The set MUST be
known independently: a header names its own validators, so a false header can name
anyone. The genesis block has no seals.

A committed block also vouches for every earlier block, through `parentHash`.

## 4. Window Merkle root

The window of anchor `seq` is the contiguous block range
`[start, blockNumber]`, where `start = 0` for `seq = 0` and otherwise
`start = blockNumberOf(seq − 1) + 1`.

```
leaf_i = keccak256(abi.encodePacked(uint64 number_i, bytes32 blockHash_i))
node   = keccak256(left ‖ right)
```

- Leaves are in ascending block order (a positional tree, NOT sorted pairs).
- The leaf list is padded on the right with `bytes32(0)` up to the next power
  of two.
- A single-block window's root is its leaf.

`windowRoot` is emitted in the `Anchored` event so light clients can prove one
block with `O(log n)` hashes instead of walking headers. It is not stored in
contract state.

## 5. Anchor hash chain

```
anchorHash(seq) = keccak256(abi.encode(
    uint256 ROX_CHAIN_ID,
    bytes32 ROX_GENESIS_HASH,
    uint64  seq,
    uint64  blockNumber,
    bytes32 blockHash,
    bytes32 windowRoot,
    bytes32 prevAnchorHash))       // bytes32(0) for seq = 0
```

The contract computes and stores it. Changing, reordering or removing any
earlier anchor would change every later `anchorHash`.

## 6. Contract semantics (`RoxChainAnchor`)

| Item | Rule |
|---|---|
| Roles | `admin` (immutable; a second RoxCustody vault wallet) and `submitter` (rotatable by `admin` only) |
| `anchor(seq, blockNumber, blockHash, windowRoot)` | Only `submitter`; `seq == nextSeq`; `blockNumber > lastBlockNumber` once any anchor exists; `blockNumber ≤ lastBlockNumber + MAX_STEP`, counting from block 0 for the first anchor; `blockHash` and `windowRoot` non-zero |
| `MAX_STEP` | Immutable, set at deployment (10,000). Stops one bad anchor from blocking every later one |
| Storage per anchor | `anchorHashOf[seq]`, `blockNumberOf[seq]`, `blockHashOf[seq]` |
| `findAnchor(roxBlock)` | The smallest `seq` with `blockNumberOf[seq] ≥ roxBlock`; reverts if `roxBlock` is after the latest anchor |
| Immutability | No upgrade, pause, admin transfer, edit or delete |

## 7. Finality

An anchor is **final** when it is visible in Base state at the `finalized`
block tag, meaning its batch has been finalized on Ethereum. A verifier SHOULD
read anchors with `eth_call` at `blockTag = "finalized"`. Anchors visible only
at `latest` are reported as pending.

## 8. Verification algorithms

### 8.1 One block `N`

1. On Base (at `finalized`): `seq = findAnchor(N)`; read
   `T = blockNumberOf(seq)` and `A = blockHashOf(seq)`.
2. From any RoxChain source, fetch headers `N … T`.
3. Recompute each hash (§3) and require each `parentHash` to equal the
   previous recomputed hash.
4. Require the recomputed hash of `T` to equal `A`.

Result: **verified**, **pending** (it matches an anchor that Base has not
finalized), **not yet anchored** (`N` is after the latest anchor) or
**mismatch**.

A verifier MUST also check that the contract's `ROX_GENESIS_HASH` equals the
recomputed hash of RoxChain block 0, and that `ROX_CHAIN_ID` is the chain id of
the node it reads from. It MUST make all contract reads of one check at the same
Base block. If data cannot be fetched, the result is an error, not a mismatch:
missing data proves nothing.

These checks cover block headers. To check a transaction or receipt shown by a
node, also recompute the `transactionsRoot` or `receiptsRoot` of its block. The
reference verifier does not do that yet.

Optional light check: verify `leaf(N, hash(N))` against the `windowRoot` in
the `Anchored(seq)` event with a Merkle path (§4).

### 8.2 Range `[a, b]`

Apply 8.1 to `b`, walking from `a`. Every header from `a` to the covering
anchor is recomputed and linked. Every anchor passed on the way MUST match the
walked hash at its block number.

### 8.3 Whole chain

Walk headers from genesis to the latest final anchor. For every `seq`, the
walked hash at `blockNumberOf(seq)` MUST equal `blockHashOf(seq)`. Recompute
every `windowRoot` (§4) from the walked blocks, use it to recompute every
`anchorHash` (§5), and compare with `anchorHashOf(seq)`. No event logs are
needed: a wrong `windowRoot` shows up as a wrong `anchorHash`.

## 9. Relayer requirements (informative for v1)

- Verify every header it anchors per §3 and §8 before submitting.
- Anchor only a block that its trusted validators committed (§3.1).
- Anchor only blocks at least `SAFETY_MARGIN` behind the RoxChain head.
- Persist the exact calldata of `seq` before the first submission, and only
  ever resend that calldata for that `seq`.
- Keep at most one anchor in flight.
- Decide inclusion and finality from contract state at `latest` and
  `finalized`, not from what the signer reports.
- Cap each window at `MAX_WINDOW` blocks so verifier walks stay bounded.
  `MAX_WINDOW` MUST NOT exceed the contract's `MAX_STEP`.

## 10. Test vectors

`test-vectors/<network>.json` contains real headers with the expected hashes
from §3 and the window root over them. Generate more with:

```
node tools/collect-vectors.ts --rpc <roxchain-rpc> --from <n> --count <k> --out test-vectors/<name>.json
```
