// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {RoxChainAnchor} from "../src/RoxChainAnchor.sol";

contract RoxChainAnchorTest is Test {
    RoxChainAnchor internal c;

    uint256 internal constant CHAIN_ID = 20260;
    uint64 internal constant MAX_STEP = 10_000;
    bytes32 internal genesis = keccak256("roxchain-genesis");
    address internal safe = makeAddr("safe");
    address internal custody = makeAddr("custody-vault");
    address internal fallbackVault = makeAddr("custody-fallback-vault");
    address internal attacker = makeAddr("attacker");

    event Anchored(
        uint64 indexed seq,
        uint64 indexed blockNumber,
        bytes32 blockHash,
        bytes32 windowRoot,
        bytes32 anchorHash
    );
    event SubmitterChanged(address indexed oldSubmitter, address indexed newSubmitter);

    function setUp() public {
        c = new RoxChainAnchor(CHAIN_ID, genesis, MAX_STEP, safe, custody);
    }

    function _anchor(uint64 seq, uint64 blockNumber) internal {
        vm.prank(custody);
        c.anchor(seq, blockNumber, keccak256(abi.encode("block", blockNumber)), keccak256(abi.encode("w", seq)));
    }

    // ------------------------------------------------------------------ constructor

    function testConstructorState() public view {
        assertEq(c.ROX_CHAIN_ID(), CHAIN_ID);
        assertEq(c.ROX_GENESIS_HASH(), genesis);
        assertEq(c.MAX_STEP(), MAX_STEP);
        assertEq(c.admin(), safe);
        assertEq(c.submitter(), custody);
        assertEq(c.nextSeq(), 0);
        assertFalse(c.hasAnchor());
        assertEq(c.lastAnchorHash(), bytes32(0));
    }

    function testConstructorRejectsZeros() public {
        vm.expectRevert(RoxChainAnchor.ZeroValue.selector);
        new RoxChainAnchor(0, genesis, MAX_STEP, safe, custody);
        vm.expectRevert(RoxChainAnchor.ZeroValue.selector);
        new RoxChainAnchor(CHAIN_ID, bytes32(0), MAX_STEP, safe, custody);
        vm.expectRevert(RoxChainAnchor.ZeroValue.selector);
        new RoxChainAnchor(CHAIN_ID, genesis, 0, safe, custody);
        vm.expectRevert(RoxChainAnchor.ZeroAddress.selector);
        new RoxChainAnchor(CHAIN_ID, genesis, MAX_STEP, address(0), custody);
        vm.expectRevert(RoxChainAnchor.ZeroAddress.selector);
        new RoxChainAnchor(CHAIN_ID, genesis, MAX_STEP, safe, address(0));
    }

    // ------------------------------------------------------------------ anchoring

    function testFirstAnchorAndHashChain() public {
        bytes32 bh = keccak256("b100");
        bytes32 wr = keccak256("w0");
        bytes32 expected = keccak256(abi.encode(CHAIN_ID, genesis, uint64(0), uint64(100), bh, wr, bytes32(0)));

        vm.expectEmit(true, true, false, true, address(c));
        emit Anchored(0, 100, bh, wr, expected);
        vm.prank(custody);
        c.anchor(0, 100, bh, wr);

        assertTrue(c.hasAnchor());
        assertEq(c.nextSeq(), 1);
        assertEq(c.lastBlockNumber(), 100);
        assertEq(c.lastAnchorHash(), expected);
        assertEq(c.anchorHashOf(0), expected);
        assertEq(c.blockNumberOf(0), 100);
        assertEq(c.blockHashOf(0), bh);

        // second anchor links to the first
        bytes32 bh2 = keccak256("b200");
        bytes32 wr2 = keccak256("w1");
        vm.prank(custody);
        c.anchor(1, 200, bh2, wr2);
        assertEq(
            c.anchorHashOf(1),
            keccak256(abi.encode(CHAIN_ID, genesis, uint64(1), uint64(200), bh2, wr2, expected))
        );
    }

    function testFirstAnchorMayBeBlockZero() public {
        _anchor(0, 0);
        assertEq(c.lastBlockNumber(), 0);
        vm.prank(custody);
        vm.expectRevert(abi.encodeWithSelector(RoxChainAnchor.BlockNotIncreasing.selector, 0, 0));
        c.anchor(1, 0, keccak256("x"), keccak256("y"));
    }

    function testOnlySubmitter() public {
        vm.prank(attacker);
        vm.expectRevert(RoxChainAnchor.NotSubmitter.selector);
        c.anchor(0, 1, keccak256("b"), keccak256("w"));

        vm.prank(safe); // admin cannot anchor either
        vm.expectRevert(RoxChainAnchor.NotSubmitter.selector);
        c.anchor(0, 1, keccak256("b"), keccak256("w"));
    }

    function testWrongSeq() public {
        vm.prank(custody);
        vm.expectRevert(abi.encodeWithSelector(RoxChainAnchor.WrongSeq.selector, 0, 1));
        c.anchor(1, 1, keccak256("b"), keccak256("w"));

        _anchor(0, 10);
        vm.prank(custody); // replaying seq 0 is rejected
        vm.expectRevert(abi.encodeWithSelector(RoxChainAnchor.WrongSeq.selector, 1, 0));
        c.anchor(0, 20, keccak256("b"), keccak256("w"));
    }

    function testBlockMustIncrease() public {
        _anchor(0, 10);
        vm.startPrank(custody);
        vm.expectRevert(abi.encodeWithSelector(RoxChainAnchor.BlockNotIncreasing.selector, 10, 10));
        c.anchor(1, 10, keccak256("b"), keccak256("w"));
        vm.expectRevert(abi.encodeWithSelector(RoxChainAnchor.BlockNotIncreasing.selector, 10, 9));
        c.anchor(1, 9, keccak256("b"), keccak256("w"));
        vm.stopPrank();
    }

    function _expectStepTooLarge(uint64 seq, uint64 blockNumber, uint64 step) internal {
        vm.prank(custody);
        vm.expectRevert(abi.encodeWithSelector(RoxChainAnchor.StepTooLarge.selector, MAX_STEP, step));
        c.anchor(seq, blockNumber, keccak256("b"), keccak256("w"));
    }

    function testFirstAnchorStepIsLimited() public {
        _expectStepTooLarge(0, MAX_STEP + 1, MAX_STEP + 1);
        _expectStepTooLarge(0, type(uint64).max, type(uint64).max);
        _anchor(0, MAX_STEP);
        assertEq(c.lastBlockNumber(), MAX_STEP);
    }

    function testLaterAnchorStepIsLimited() public {
        _anchor(0, 100);
        _expectStepTooLarge(1, 100 + MAX_STEP + 1, MAX_STEP + 1);
        _expectStepTooLarge(1, type(uint64).max, type(uint64).max - 100);
        _anchor(1, 100 + MAX_STEP);
        assertEq(c.lastBlockNumber(), 100 + MAX_STEP);
    }

    function testRejectsZeroHashes() public {
        vm.startPrank(custody);
        vm.expectRevert(RoxChainAnchor.ZeroValue.selector);
        c.anchor(0, 1, bytes32(0), keccak256("w"));
        vm.expectRevert(RoxChainAnchor.ZeroValue.selector);
        c.anchor(0, 1, keccak256("b"), bytes32(0));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ rotation

    function testAdminRotatesSubmitter() public {
        _anchor(0, 10);

        vm.expectEmit(true, true, false, false, address(c));
        emit SubmitterChanged(custody, fallbackVault);
        vm.prank(safe);
        c.setSubmitter(fallbackVault);
        assertEq(c.submitter(), fallbackVault);

        // old submitter is cut off immediately
        vm.prank(custody);
        vm.expectRevert(RoxChainAnchor.NotSubmitter.selector);
        c.anchor(1, 20, keccak256("b"), keccak256("w"));

        // new submitter continues the same sequence and hash chain
        vm.prank(fallbackVault);
        c.anchor(1, 20, keccak256("b"), keccak256("w"));
        assertEq(c.nextSeq(), 2);
    }

    function testOnlyAdminRotates() public {
        vm.prank(custody); // a compromised submitter cannot entrench itself
        vm.expectRevert(RoxChainAnchor.NotAdmin.selector);
        c.setSubmitter(attacker);

        vm.prank(attacker);
        vm.expectRevert(RoxChainAnchor.NotAdmin.selector);
        c.setSubmitter(attacker);

        vm.prank(safe);
        vm.expectRevert(RoxChainAnchor.ZeroAddress.selector);
        c.setSubmitter(address(0));
    }

    // ------------------------------------------------------------------ findAnchor

    function testFindAnchorBeforeAnyAnchor() public {
        vm.expectRevert(abi.encodeWithSelector(RoxChainAnchor.NotAnchoredYet.selector, 0));
        c.findAnchor(0);
    }

    function testFindAnchorBoundaries() public {
        _anchor(0, 100);
        _anchor(1, 250);
        _anchor(2, 400);

        assertEq(c.findAnchor(0), 0);
        assertEq(c.findAnchor(100), 0);
        assertEq(c.findAnchor(101), 1);
        assertEq(c.findAnchor(250), 1);
        assertEq(c.findAnchor(251), 2);
        assertEq(c.findAnchor(400), 2);

        vm.expectRevert(abi.encodeWithSelector(RoxChainAnchor.NotAnchoredYet.selector, 401));
        c.findAnchor(401);
    }

    function testFuzzFindAnchor(uint8 n, uint64 query) public {
        uint64 count = uint64(bound(n, 1, 40));
        uint64 blockNo = 0;
        for (uint64 i = 0; i < count; i++) {
            blockNo += 1 + uint64(uint256(keccak256(abi.encode(i))) % 1000);
            _anchor(i, blockNo);
        }
        query = uint64(bound(query, 0, blockNo));
        uint64 seq = c.findAnchor(query);
        assertGe(c.blockNumberOf(seq), query);
        if (seq > 0) assertLt(c.blockNumberOf(seq - 1), query);
    }

    // ------------------------------------------------------------------ spec vector

    /// Same inputs and expected values as packages/core/test/merkle-anchor.test.ts.
    function testAnchorHashMatchesSpecVector() public {
        RoxChainAnchor v = new RoxChainAnchor(20260, keccak256("roxchain-genesis"), MAX_STEP, safe, custody);
        vm.startPrank(custody);
        v.anchor(0, 1234, keccak256("block-1234"), keccak256("window-0"));
        assertEq(v.anchorHashOf(0), 0x32979ecca0e77ed7a04d3deb103ac39abc738dce375dac216dbc177d57d04de6);
        v.anchor(1, 1300, keccak256("block-1300"), keccak256("window-1"));
        assertEq(v.anchorHashOf(1), 0x7e2b7071b8f35200cc5e86e4df9ef406c7f454368202690fbbb0d39fd8b8b7bf);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ gas

    function testGasSteadyStateAnchor() public {
        _anchor(0, 100);
        vm.prank(custody);
        uint256 g = gasleft();
        c.anchor(1, 200, keccak256("b"), keccak256("w"));
        uint256 used = g - gasleft();
        emit log_named_uint("anchor() execution gas (steady state)", used);
        assertLt(used, 120_000);
    }
}
