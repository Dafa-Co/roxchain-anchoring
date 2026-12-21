// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {RoxChainAnchor} from "../src/RoxChainAnchor.sol";

/// Deploy RoxChainAnchor.
///
/// Required env:
///   ROX_CHAIN_ID       RoxChain chain id (production: 20260)
///   ROX_GENESIS_HASH   hash of RoxChain block 0 (eth_getBlockByNumber("0x0").hash)
///   ANCHOR_ADMIN       RoxCustody admin-vault Base wallet address (can only replace the submitter)
///   ANCHOR_SUBMITTER   RoxCustody anchoring-vault Base wallet address
///
/// Optional env:
///   ANCHOR_MAX_STEP    most blocks one anchor may advance (default 10000). Permanent. The
///                      relayer's MAX_WINDOW can be set to anything up to it.
///
/// The deployer receives NO rights: admin and submitter are fixed here, so deploying
/// from a throwaway key is safe.
///
///   forge script script/Deploy.s.sol --rpc-url $BASE_RPC_URL --broadcast [--verify]
contract Deploy is Script {
    uint256 public constant DEFAULT_MAX_STEP = 10_000;
    /// A higher ceiling is almost certainly a typo: checking a block reads up to that many headers.
    uint256 public constant HIGHEST_MAX_STEP = 100_000;

    function run() external returns (RoxChainAnchor) {
        return deploy(
            vm.envUint("ROX_CHAIN_ID"),
            vm.envBytes32("ROX_GENESIS_HASH"),
            vm.envOr("ANCHOR_MAX_STEP", DEFAULT_MAX_STEP),
            vm.envAddress("ANCHOR_ADMIN"),
            vm.envAddress("ANCHOR_SUBMITTER")
        );
    }

    function deploy(uint256 roxChainId, bytes32 genesisHash, uint256 maxStep, address admin, address submitter)
        public
        returns (RoxChainAnchor deployed)
    {
        require(admin != submitter, "admin and submitter must differ");
        require(maxStep >= 1 && maxStep <= HIGHEST_MAX_STEP, "ANCHOR_MAX_STEP must be between 1 and 100000");

        vm.startBroadcast();
        deployed = new RoxChainAnchor(roxChainId, genesisHash, uint64(maxStep), admin, submitter);
        vm.stopBroadcast();

        console2.log("RoxChainAnchor:", address(deployed));
        console2.log("chainId (Base):", block.chainid);
        console2.log("ROX_CHAIN_ID:", roxChainId);
        console2.log("MAX_STEP:", maxStep);
        console2.log("admin:", admin);
        console2.log("submitter:", submitter);
    }
}
