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
/// The deployer receives NO rights: admin and submitter are fixed here, so deploying
/// from a throwaway key is safe.
///
///   forge script script/Deploy.s.sol --rpc-url $BASE_RPC_URL --broadcast [--verify]
contract Deploy is Script {
    /// Most blocks one anchor may advance. Permanent. The relayer's MAX_WINDOW must not exceed it.
    uint64 internal constant MAX_STEP = 10_000;

    function run() external returns (RoxChainAnchor deployed) {
        uint256 roxChainId = vm.envUint("ROX_CHAIN_ID");
        bytes32 genesisHash = vm.envBytes32("ROX_GENESIS_HASH");
        address admin = vm.envAddress("ANCHOR_ADMIN");
        address submitter = vm.envAddress("ANCHOR_SUBMITTER");

        require(admin != submitter, "admin and submitter must differ");

        vm.startBroadcast();
        deployed = new RoxChainAnchor(roxChainId, genesisHash, MAX_STEP, admin, submitter);
        vm.stopBroadcast();

        console2.log("RoxChainAnchor:", address(deployed));
        console2.log("chainId (Base):", block.chainid);
        console2.log("ROX_CHAIN_ID:", roxChainId);
        console2.log("MAX_STEP:", MAX_STEP);
        console2.log("admin:", admin);
        console2.log("submitter:", submitter);
    }
}
