# Deploy the contract to Base Sepolia

How to deploy `RoxChainAnchor` to the Base Sepolia test network (`https://sepolia.base.org`, chain id `84532`). For mainnet and the rest of the production setup, see section 7 of the [guide](guide.md).

> **Deploy only a version that has `MAX_STEP`**, the most blocks one anchor may cover. The relayer refuses to start with an older contract.

## 1. What you need

| Need | Details |
|---|---|
| **Submitter address** | The ETH wallet on Base Sepolia in the RoxCustody anchoring vault. It adds the anchors |
| **Admin address** | A different wallet, ideally in a second RoxCustody vault with no API key. It can only replace the submitter. The deploy script refuses the same address for both |
| **Deployer wallet** | Any throwaway wallet whose private key you hold. It gets no rights over the contract. `cast wallet new` creates one |
| **Test ETH** | From a Base Sepolia faucet. The deployer needs it now, the submitter before anchoring starts |
| **Foundry** | `forge` and `cast`, and `forge-std` in `contracts/lib/` |

If `contracts/lib/forge-std` is missing, run this from the repository root:

```bash
git clone --depth 1 --branch v1.9.7 https://github.com/foundry-rs/forge-std contracts/lib/forge-std
```

A simulation on 14 December 2026 succeeded and estimated about 0.00002 ETH. The real cost depends on the gas price at the time.

## 2. Set the values

**The admin, chain id, genesis hash and the ceiling `MAX_STEP` can never be changed.** A mistake means deploying again. The submitter can be replaced later, but only by the admin.

**Choosing the ceiling.** `MAX_STEP` is the most blocks one anchor may cover. The relayer's `MAX_WINDOW` can be changed at any time in `.env`, but never above it. Leave it at the default, 10,000, unless you have a reason:
- A higher ceiling allows larger `MAX_WINDOW` values later, so fewer anchors when catching up.
- But checking one block reads up to `MAX_WINDOW` headers, so large windows make checks slower. The API's `API_MAX_HEADERS` (default 20,000) must be at least `MAX_WINDOW`.
- The script accepts 1 to 100,000.

From the repository root, with your two addresses filled in:

```bash
cd contracts
export ROX_CHAIN_ID=20260
export ROX_GENESIS_HASH=0x339caf85ca13b954e6c445b9c8c345bd354b14c10b506b2c46c70e927970b327
export ANCHOR_SUBMITTER=<anchoring vault wallet address>
export ANCHOR_ADMIN=<admin vault wallet address>
export ANCHOR_MAX_STEP=10000          # optional; 10000 if not set
```

To check the genesis hash yourself:

```bash
cast block 0 --rpc-url https://ro-dev.roxchain.io -f hash
```

## 3. Simulate

This sends nothing and needs no private key. Check the addresses it prints.

```bash
forge script script/Deploy.s.sol --rpc-url https://sepolia.base.org
```

The contract address it prints is not the final one.

## 4. Deploy

```bash
forge script script/Deploy.s.sol --rpc-url https://sepolia.base.org --broadcast --interactives 1
```

It asks for the deployer's private key and does not show it. Never put that key in a file, a chat or the command itself.

Save the address printed after `RoxChainAnchor:`.

## 5. Check the contract

```bash
export ANCHOR_CONTRACT=<address from step 4>
export BASE_RPC_URL=https://sepolia.base.org

cast call $ANCHOR_CONTRACT "submitter()(address)" --rpc-url $BASE_RPC_URL
cast call $ANCHOR_CONTRACT "admin()(address)" --rpc-url $BASE_RPC_URL
cast call $ANCHOR_CONTRACT "ROX_CHAIN_ID()(uint256)" --rpc-url $BASE_RPC_URL
cast call $ANCHOR_CONTRACT "ROX_GENESIS_HASH()(bytes32)" --rpc-url $BASE_RPC_URL
cast call $ANCHOR_CONTRACT "MAX_STEP()(uint64)" --rpc-url $BASE_RPC_URL
```

All five must match the values from step 2. `MAX_STEP` is 10000 unless you set `ANCHOR_MAX_STEP`. You can also open the address on [sepolia.basescan.org](https://sepolia.basescan.org).

## 6. Prepare the relayer

1. Send test ETH to the submitter wallet. It pays the fee for each anchor.
2. Create an API key for the anchoring vault in RoxCustody. Use it in this relayer only: custody deletes a key that two programs use.
3. From the repository root, run `cp .env.example .env` if there is no `.env` yet, and fill in:

   | Setting | Value |
   |---|---|
   | `ANCHORING_ENABLED` | `false` for now |
   | `ROX_RPC_URL` | `https://ro-dev.roxchain.io` |
   | `ROX_CHAIN_ID` | `20260` |
   | `ROX_VALIDATORS` | Who signs RoxChain blocks, confirmed by whoever runs the validators. See [The validator list](guide.md#the-validator-list) |
   | `BASE_RPC_URL` | `https://sepolia.base.org` |
   | `BASE_CHAIN_ID` | `84532` |
   | `ANCHOR_CONTRACT` | The address from step 4 |
   | `CUSTODY_API_URL` | The RoxCustody address, ending in `/api/integration` |
   | `CUSTODY_API_KEY` | The anchoring vault's API key |
   | `CUSTODY_WALLET_ID` | The anchoring vault's wallet id |

4. Test without sending anything:

   ```bash
   node --env-file=.env packages/relayer/src/main.ts --dry-run
   ```

   The `signatures` line must say that a quorum signed. The `submitter` must be your anchoring vault's wallet. A dry run does not contact RoxCustody, so it does not test the API key.

To start anchoring, the relayer also needs a database and `ANCHORING_ENABLED=true`. Continue with step 6 of section 7 in the [guide](guide.md).
