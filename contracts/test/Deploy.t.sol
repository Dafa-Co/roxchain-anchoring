// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {RoxChainAnchor} from "../src/RoxChainAnchor.sol";

contract DeployTest is Test {
    Deploy internal script;
    bytes32 internal genesis = keccak256("roxchain-genesis");
    address internal admin = makeAddr("admin-vault");
    address internal submitter = makeAddr("anchoring-vault");

    function setUp() public {
        script = new Deploy();
    }

    function testDefaultCeiling() public {
        RoxChainAnchor c = script.deploy(20260, genesis, script.DEFAULT_MAX_STEP(), admin, submitter);
        assertEq(c.MAX_STEP(), 10_000);
        assertEq(c.ROX_CHAIN_ID(), 20260);
        assertEq(c.ROX_GENESIS_HASH(), genesis);
        assertEq(c.admin(), admin);
        assertEq(c.submitter(), submitter);
    }

    function testChosenCeiling() public {
        assertEq(script.deploy(20260, genesis, 50_000, admin, submitter).MAX_STEP(), 50_000);
        assertEq(script.deploy(20260, genesis, 1, admin, submitter).MAX_STEP(), 1);
        assertEq(script.deploy(20260, genesis, 100_000, admin, submitter).MAX_STEP(), 100_000);
    }

    function testRejectsCeilingOutOfRange() public {
        vm.expectRevert("ANCHOR_MAX_STEP must be between 1 and 100000");
        script.deploy(20260, genesis, 0, admin, submitter);
        vm.expectRevert("ANCHOR_MAX_STEP must be between 1 and 100000");
        script.deploy(20260, genesis, 100_001, admin, submitter);
        vm.expectRevert("ANCHOR_MAX_STEP must be between 1 and 100000");
        script.deploy(20260, genesis, uint256(type(uint64).max) + 1, admin, submitter);
    }

    function testRejectsSameAdminAndSubmitter() public {
        vm.expectRevert("admin and submitter must differ");
        script.deploy(20260, genesis, 10_000, admin, admin);
    }
}
