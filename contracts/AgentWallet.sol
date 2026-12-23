// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ISignatureVerifier} from "./verifiers/ISignatureVerifier.sol";

/// @title AgentWallet
/// @notice Policy-enforced smart wallet for AI agents with crypto-agile signature verification.
/// @dev A human `owner` funds the wallet, defines on-chain spend & target guardrails,
///      and delegates execution to an off-chain AI agent holding `agentKey`.
///      Even if the agent is prompt-injected or compromised, the contract enforces:
///      1) emergency `paused` circuit breaker,
///      2) `allowedTargets` destination whitelist,
///      3) `maxValuePerTx` native ETH cap per call,
///      4) rolling 24-hour `dailySpendLimit`,
///      5) sequential `nextNonce` anti-replay + `deadline` expiry, and
///      6) swappable `ISignatureVerifier` for post-quantum / passkey migration.
contract AgentWallet is Ownable {
    bytes32 public constant AGENT_ACTION_TYPEHASH = keccak256(
        "AgentAction(uint256 chainId,address wallet,address target,uint256 value,bytes32 dataHash,uint64 nonce,uint32 deadline)"
    );

    uint256 public constant WINDOW_DURATION = 1 days;

    ISignatureVerifier public verifier;
    bytes public agentKey;

    bool public paused;
    uint64 public nextNonce;
    uint256 public maxValuePerTx;
    uint256 public dailySpendLimit;
    uint256 public windowStart;
    uint256 public spentInWindow;

    mapping(address target => bool allowed) public allowedTargets;

    error ZeroAddress();
    error InvalidPolicy();
    error WalletPaused();
    error TargetNotAllowed(address target);
    error ExceedsMaxValuePerTx(uint256 value, uint256 maxAllowed);
    error ExceedsDailySpendLimit(uint256 requested, uint256 remaining);
    error ActionExpired(uint256 currentTime, uint32 deadline);
    error InvalidNonce(uint64 provided, uint64 expected);
    error InvalidSignature();
    error CallFailed(bytes returnData);

    event VerifierUpdated(address indexed verifier, string scheme);
    event PolicyUpdated(uint256 maxValuePerTx, uint256 dailySpendLimit);
    event TargetAllowanceUpdated(address indexed target, bool allowed);
    event PausedStateChanged(bool paused);
    event NativeDeposited(address indexed sender, uint256 amount);
    event ActionExecuted(
        uint64 indexed nonce, address indexed target, uint256 value, bytes32 dataHash
    );
    event OwnerExecuted(address indexed target, uint256 value, bytes32 dataHash);

    constructor(
        address owner_,
        ISignatureVerifier verifier_,
        bytes memory agentKey_,
        uint256 maxValuePerTx_,
        uint256 dailySpendLimit_
    ) Ownable(owner_) {
        if (address(verifier_) == address(0)) revert ZeroAddress();
        if (dailySpendLimit_ < maxValuePerTx_) revert InvalidPolicy();

        verifier = verifier_;
        agentKey = agentKey_;
        maxValuePerTx = maxValuePerTx_;
        dailySpendLimit = dailySpendLimit_;
        windowStart = block.timestamp;
    }

    receive() external payable {
        emit NativeDeposited(msg.sender, msg.value);
    }

    function setVerifier(ISignatureVerifier newVerifier, bytes calldata newAgentKey)
        external
        onlyOwner
    {
        if (address(newVerifier) == address(0)) revert ZeroAddress();
        verifier = newVerifier;
        agentKey = newAgentKey;
        emit VerifierUpdated(address(newVerifier), newVerifier.scheme());
    }

    function setPolicy(uint256 maxValuePerTx_, uint256 dailySpendLimit_) external onlyOwner {
        if (dailySpendLimit_ < maxValuePerTx_) revert InvalidPolicy();
        maxValuePerTx = maxValuePerTx_;
        dailySpendLimit = dailySpendLimit_;
        emit PolicyUpdated(maxValuePerTx_, dailySpendLimit_);
    }

    function setAllowedTarget(address target, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        allowedTargets[target] = allowed;
        emit TargetAllowanceUpdated(target, allowed);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedStateChanged(paused_);
    }

    /// @notice Remaining native ETH the agent can spend in the active 24-hour window.
    function remainingDailyLimit() public view returns (uint256) {
        if (block.timestamp >= windowStart + WINDOW_DURATION) {
            return dailySpendLimit;
        }
        if (spentInWindow >= dailySpendLimit) {
            return 0;
        }
        return dailySpendLimit - spentInWindow;
    }

    /// @notice Computes the domain-separated digest bound to chainId and wallet address.
    function computeActionDigest(
        address target,
        uint256 value,
        bytes32 dataHash,
        uint64 nonce,
        uint32 deadline
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                AGENT_ACTION_TYPEHASH,
                block.chainid,
                address(this),
                target,
                value,
                dataHash,
                nonce,
                deadline
            )
        );
    }

    /// @notice Executes an agent-signed action after enforcing all on-chain guardrails.
    function execute(
        address target,
        uint256 value,
        bytes calldata data,
        uint64 nonce,
        uint32 deadline,
        bytes calldata signature
    ) external returns (bytes memory result) {
        if (paused) revert WalletPaused();
        if (target == address(0)) revert ZeroAddress();
        if (block.timestamp > deadline) revert ActionExpired(block.timestamp, deadline);

        uint64 expectedNonce = nextNonce;
        if (nonce != expectedNonce) revert InvalidNonce(nonce, expectedNonce);
        if (!allowedTargets[target]) revert TargetNotAllowed(target);
        if (value > maxValuePerTx) revert ExceedsMaxValuePerTx(value, maxValuePerTx);

        _consumeDailyLimit(value);

        bytes32 dataHash = keccak256(data);
        bytes32 digest = computeActionDigest(target, value, dataHash, nonce, deadline);
        if (!verifier.verify(agentKey, digest, signature)) revert InvalidSignature();

        nextNonce = expectedNonce + 1;

        (bool ok, bytes memory returnData) = target.call{value: value}(data);
        if (!ok) revert CallFailed(returnData);

        emit ActionExecuted(nonce, target, value, dataHash);
        return returnData;
    }

    /// @notice Escape hatch allowing the human owner to execute or recover funds directly.
    function ownerExecute(address target, uint256 value, bytes calldata data)
        external
        onlyOwner
        returns (bytes memory result)
    {
        if (target == address(0)) revert ZeroAddress();
        (bool ok, bytes memory returnData) = target.call{value: value}(data);
        if (!ok) revert CallFailed(returnData);

        emit OwnerExecuted(target, value, keccak256(data));
        return returnData;
    }

    function _consumeDailyLimit(uint256 value) internal {
        if (block.timestamp >= windowStart + WINDOW_DURATION) {
            windowStart = block.timestamp;
            spentInWindow = 0;
        }
        uint256 remaining = dailySpendLimit - spentInWindow;
        if (value > remaining) revert ExceedsDailySpendLimit(value, remaining);
        spentInWindow += value;
    }
}
