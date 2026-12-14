// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title RoxChainAnchor
/// @notice Public, append-only anchor of RoxChain (Hyperledger Besu, QBFT) history on Base.
///         Each anchor records the hash of a RoxChain block. Because every block header
///         commits to its parent, that hash commits to the whole chain up to that block,
///         including all transactions, receipts and state. See spec/SPEC.md.
/// @dev Two roles, deliberately separated:
///      - `submitter`: appends the next anchor. In production a RoxCustody vault wallet.
///      - `admin`: can only replace the submitter. A separate RoxCustody vault wallet.
///      No upgradeability, no pause, no admin transfer, no way to edit or delete anchors.
contract RoxChainAnchor {
    /// @notice Chain id of the anchored RoxChain network.
    uint256 public immutable ROX_CHAIN_ID;
    /// @notice Hash of the anchored network's genesis block (domain separation).
    bytes32 public immutable ROX_GENESIS_HASH;
    /// @notice Most RoxChain blocks one anchor may advance. Without a limit, a single bad
    ///         anchor at a huge block number would block every later one.
    uint64 public immutable MAX_STEP;
    /// @notice The only address allowed to rotate the submitter.
    address public immutable admin;

    /// @notice The only address allowed to append anchors.
    address public submitter;

    /// @notice Sequence number the next anchor must carry (starts at 0).
    uint64 public nextSeq;
    /// @notice RoxChain block number of the latest anchor.
    uint64 public lastBlockNumber;
    /// @notice anchorHash of the latest anchor (bytes32(0) before the first).
    bytes32 public lastAnchorHash;
    /// @notice True once at least one anchor exists.
    bool public hasAnchor;

    /// @notice seq => anchorHash
    mapping(uint64 => bytes32) public anchorHashOf;
    /// @notice seq => anchored RoxChain block number
    mapping(uint64 => uint64) public blockNumberOf;
    /// @notice seq => anchored RoxChain block hash
    mapping(uint64 => bytes32) public blockHashOf;

    /// @param windowRoot Merkle root of the blocks (previous anchored block + 1 .. blockNumber),
    ///        SPEC §4. Emitted only, not stored.
    event Anchored(
        uint64 indexed seq,
        uint64 indexed blockNumber,
        bytes32 blockHash,
        bytes32 windowRoot,
        bytes32 anchorHash
    );
    event SubmitterChanged(address indexed oldSubmitter, address indexed newSubmitter);

    error NotSubmitter();
    error NotAdmin();
    error ZeroAddress();
    error ZeroValue();
    error WrongSeq(uint64 expected, uint64 got);
    error BlockNotIncreasing(uint64 lastBlockNumber, uint64 got);
    error StepTooLarge(uint64 maxStep, uint64 got);
    error NotAnchoredYet(uint64 roxBlock);

    constructor(uint256 roxChainId, bytes32 roxGenesisHash, uint64 maxStep, address admin_, address submitter_) {
        if (roxChainId == 0 || roxGenesisHash == bytes32(0) || maxStep == 0) revert ZeroValue();
        if (admin_ == address(0) || submitter_ == address(0)) revert ZeroAddress();
        ROX_CHAIN_ID = roxChainId;
        ROX_GENESIS_HASH = roxGenesisHash;
        MAX_STEP = maxStep;
        admin = admin_;
        submitter = submitter_;
        emit SubmitterChanged(address(0), submitter_);
    }

    /// @notice Append the next anchor.
    /// @param seq Must equal `nextSeq`.
    /// @param blockNumber Anchored RoxChain block; must be greater than the previous anchor's,
    ///        by at most MAX_STEP. The first anchor may be at block MAX_STEP at most.
    /// @param blockHash QBFT on-chain hash of that block (SPEC §3).
    /// @param windowRoot Merkle root of the window ending at `blockNumber` (SPEC §4).
    function anchor(uint64 seq, uint64 blockNumber, bytes32 blockHash, bytes32 windowRoot) external {
        if (msg.sender != submitter) revert NotSubmitter();
        if (seq != nextSeq) revert WrongSeq(nextSeq, seq);
        if (hasAnchor && blockNumber <= lastBlockNumber) {
            revert BlockNotIncreasing(lastBlockNumber, blockNumber);
        }
        // lastBlockNumber is 0 before the first anchor; the check above rules out underflow.
        uint64 step = blockNumber - lastBlockNumber;
        if (step > MAX_STEP) revert StepTooLarge(MAX_STEP, step);
        if (blockHash == bytes32(0) || windowRoot == bytes32(0)) revert ZeroValue();

        bytes32 anchorHash = keccak256(
            abi.encode(
                ROX_CHAIN_ID,
                ROX_GENESIS_HASH,
                seq,
                blockNumber,
                blockHash,
                windowRoot,
                lastAnchorHash
            )
        );

        anchorHashOf[seq] = anchorHash;
        blockNumberOf[seq] = blockNumber;
        blockHashOf[seq] = blockHash;
        lastAnchorHash = anchorHash;
        lastBlockNumber = blockNumber;
        hasAnchor = true;
        unchecked {
            nextSeq = seq + 1;
        }

        emit Anchored(seq, blockNumber, blockHash, windowRoot, anchorHash);
    }

    /// @notice Replace the submitter. Admin only.
    function setSubmitter(address newSubmitter) external {
        if (msg.sender != admin) revert NotAdmin();
        if (newSubmitter == address(0)) revert ZeroAddress();
        emit SubmitterChanged(submitter, newSubmitter);
        submitter = newSubmitter;
    }

    /// @notice The first anchor whose block number is >= `roxBlock`, i.e. the anchor
    ///         a verifier walks back from to verify `roxBlock`.
    function findAnchor(uint64 roxBlock) external view returns (uint64 seq) {
        if (!hasAnchor || roxBlock > lastBlockNumber) revert NotAnchoredYet(roxBlock);
        uint64 lo = 0;
        uint64 hi = nextSeq - 1;
        while (lo < hi) {
            uint64 mid = lo + (hi - lo) / 2;
            if (blockNumberOf[mid] >= roxBlock) {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        return lo;
    }
}
