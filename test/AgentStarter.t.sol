// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {AgentCreditToken} from "../contracts/AgentCreditToken.sol";
import {AgentWallet} from "../contracts/AgentWallet.sol";
import {ECDSAVerifier} from "../contracts/verifiers/ECDSAVerifier.sol";
import {ISignatureVerifier} from "../contracts/verifiers/ISignatureVerifier.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC20Capped} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Capped.sol";

/// @dev Stand-in for a future post-quantum verifier. NOT secure: test use only.
contract MockPQVerifier is ISignatureVerifier {
    function scheme() external pure returns (string memory) {
        return "MOCK-PQ";
    }

    function verify(bytes calldata signerKey, bytes32 digest, bytes calldata signature)
        external
        pure
        returns (bool)
    {
        return keccak256(signature)
            == keccak256(abi.encodePacked(keccak256(abi.encodePacked(signerKey, digest))));
    }
}

contract AgentCreditTokenTest is Test {
    AgentCreditToken token;
    address owner = makeAddr("owner");
    address alice = makeAddr("alice");

    uint256 constant CAP = 1_000_000 ether;
    uint256 constant INITIAL = 100_000 ether;

    function setUp() public {
        token = new AgentCreditToken("Agent USD", "AUSD", CAP, INITIAL, owner);
    }

    function test_InitialState() public view {
        assertEq(token.name(), "Agent USD");
        assertEq(token.symbol(), "AUSD");
        assertEq(token.cap(), CAP);
        assertEq(token.balanceOf(owner), INITIAL);
        assertEq(token.owner(), owner);
        assertEq(token.minter(), owner);
        assertTrue(token.mintable());
    }

    function test_OwnerCanMintAndHolderCanBurn() public {
        vm.prank(owner);
        token.mint(alice, 25 ether);
        assertEq(token.balanceOf(alice), 25 ether);

        vm.prank(alice);
        token.burn(10 ether);
        assertEq(token.balanceOf(alice), 15 ether);
        assertEq(token.totalSupply(), INITIAL + 15 ether);
    }

    function test_RevertWhen_NonOwnerMints() public {
        vm.expectRevert(
            abi.encodeWithSelector(AgentCreditToken.UnauthorizedMinter.selector, alice)
        );
        vm.prank(alice);
        token.mint(alice, 1 ether);
    }

    function test_RevertWhen_MintExceedsCap() public {
        vm.expectRevert(abi.encodeWithSelector(ERC20Capped.ERC20ExceededCap.selector, CAP + 1, CAP));
        vm.prank(owner);
        token.mint(alice, CAP - INITIAL + 1);
    }

    function test_CloseMintingBlocksFurtherMints() public {
        vm.prank(owner);
        token.closeMinting();

        vm.expectRevert(AgentCreditToken.MintingClosed.selector);
        vm.prank(owner);
        token.mint(alice, 1 ether);
    }
}

contract AgentWalletTest is Test {
    AgentCreditToken token;
    ECDSAVerifier verifier;
    AgentWallet wallet;

    address owner = makeAddr("owner");
    address recipient = makeAddr("recipient");
    address unallowed = makeAddr("unallowed");
    uint256 agentPk = 0xA11CE;

    uint256 constant MAX_PER_TX = 1 ether;
    uint256 constant DAILY_LIMIT = 2 ether;

    function setUp() public {
        token = new AgentCreditToken("Agent USD", "AUSD", 1_000_000 ether, 100_000 ether, owner);
        verifier = new ECDSAVerifier();
        wallet = new AgentWallet(
            owner, verifier, abi.encode(vm.addr(agentPk)), MAX_PER_TX, DAILY_LIMIT
        );

        vm.deal(address(wallet), 5 ether);
        vm.startPrank(owner);
        token.transfer(address(wallet), 500 ether);
        wallet.setAllowedTarget(recipient, true);
        wallet.setAllowedTarget(address(token), true);
        vm.stopPrank();
    }

    function _signAction(
        address target,
        uint256 value,
        bytes memory data,
        uint64 nonce,
        uint32 deadline
    ) internal view returns (bytes memory) {
        bytes32 digest =
            wallet.computeActionDigest(target, value, keccak256(data), nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_ExecuteNativeAndERC20TransfersAndPreventReplay() public {
        uint32 deadline = uint32(block.timestamp + 600);
        bytes memory ethSig = _signAction(recipient, 0.5 ether, "", 0, deadline);

        wallet.execute(recipient, 0.5 ether, "", 0, deadline, ethSig);
        assertEq(recipient.balance, 0.5 ether);
        assertEq(wallet.nextNonce(), 1);
        assertEq(wallet.remainingDailyLimit(), 1.5 ether);

        // Replay of nonce 0 must revert
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.InvalidNonce.selector, 0, 1));
        wallet.execute(recipient, 0.5 ether, "", 0, deadline, ethSig);

        // ERC-20 transfer via AgentWallet
        bytes memory transferCall =
            abi.encodeWithSelector(token.transfer.selector, recipient, 40 ether);
        bytes memory tokenSig = _signAction(address(token), 0, transferCall, 1, deadline);
        wallet.execute(address(token), 0, transferCall, 1, deadline, tokenSig);

        assertEq(token.balanceOf(recipient), 40 ether);
        assertEq(wallet.nextNonce(), 2);
    }

    function test_RevertWhen_TargetNotAllowed() public {
        uint32 deadline = uint32(block.timestamp + 600);
        bytes memory sig = _signAction(unallowed, 0.1 ether, "", 0, deadline);

        vm.expectRevert(abi.encodeWithSelector(AgentWallet.TargetNotAllowed.selector, unallowed));
        wallet.execute(unallowed, 0.1 ether, "", 0, deadline, sig);
    }

    function test_RevertWhen_ExceedsMaxPerTx() public {
        uint32 deadline = uint32(block.timestamp + 600);
        bytes memory sig = _signAction(recipient, 1.1 ether, "", 0, deadline);

        vm.expectRevert(
            abi.encodeWithSelector(
                AgentWallet.ExceedsMaxValuePerTx.selector, 1.1 ether, MAX_PER_TX
            )
        );
        wallet.execute(recipient, 1.1 ether, "", 0, deadline, sig);
    }

    function test_DailySpendLimitAndWindowReset() public {
        uint32 deadline = uint32(block.timestamp + 2 days);

        // Spend 1 ETH twice (hits 2 ETH daily limit)
        wallet.execute(
            recipient, 1 ether, "", 0, deadline, _signAction(recipient, 1 ether, "", 0, deadline)
        );
        wallet.execute(
            recipient, 1 ether, "", 1, deadline, _signAction(recipient, 1 ether, "", 1, deadline)
        );
        assertEq(wallet.remainingDailyLimit(), 0);

        // Third 0.1 ETH in same window reverts
        bytes memory thirdSig = _signAction(recipient, 0.1 ether, "", 2, deadline);
        vm.expectRevert(
            abi.encodeWithSelector(AgentWallet.ExceedsDailySpendLimit.selector, 0.1 ether, 0)
        );
        wallet.execute(recipient, 0.1 ether, "", 2, deadline, thirdSig);

        // Advance 24h -> daily budget resets
        vm.warp(block.timestamp + 1 days);
        assertEq(wallet.remainingDailyLimit(), DAILY_LIMIT);

        wallet.execute(recipient, 0.1 ether, "", 2, deadline, thirdSig);
        assertEq(recipient.balance, 2.1 ether);
    }

    function test_PauseBlocksAgentExecution() public {
        vm.prank(owner);
        wallet.setPaused(true);

        uint32 deadline = uint32(block.timestamp + 600);
        bytes memory sig = _signAction(recipient, 0.1 ether, "", 0, deadline);

        vm.expectRevert(AgentWallet.WalletPaused.selector);
        wallet.execute(recipient, 0.1 ether, "", 0, deadline, sig);
    }

    function test_RevertWhen_ExpiredOrBadSignature() public {
        uint32 expired = uint32(block.timestamp - 1);
        vm.expectRevert(
            abi.encodeWithSelector(AgentWallet.ActionExpired.selector, block.timestamp, expired)
        );
        wallet.execute(recipient, 0.1 ether, "", 0, expired, hex"");

        uint32 deadline = uint32(block.timestamp + 600);
        bytes32 digest =
            wallet.computeActionDigest(recipient, 0.1 ether, keccak256(""), 0, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, digest);
        vm.expectRevert(AgentWallet.InvalidSignature.selector);
        wallet.execute(recipient, 0.1 ether, "", 0, deadline, abi.encodePacked(r, s, v));
    }

    function test_SwapFromECDSAToPostQuantum() public {
        uint32 deadline = uint32(block.timestamp + 600);
        bytes memory ecdsaSig = _signAction(recipient, 0.25 ether, "", 0, deadline);

        // Swap verifier to post-quantum stand-in. Same wallet, same funds, no migration.
        bytes memory pqKey = hex"c0ffee";
        MockPQVerifier pqVerifier = new MockPQVerifier();
        vm.prank(owner);
        wallet.setVerifier(pqVerifier, pqKey);

        // Old ECDSA signature fails
        vm.expectRevert(AgentWallet.InvalidSignature.selector);
        wallet.execute(recipient, 0.25 ether, "", 0, deadline, ecdsaSig);

        // PQ signature succeeds on the same wallet
        bytes32 digest =
            wallet.computeActionDigest(recipient, 0.25 ether, keccak256(""), 0, deadline);
        bytes memory pqSig = abi.encodePacked(keccak256(abi.encodePacked(pqKey, digest)));
        wallet.execute(recipient, 0.25 ether, "", 0, deadline, pqSig);

        assertEq(recipient.balance, 0.25 ether);
    }

    function test_OwnerEscapeHatchAndAccessControl() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, recipient));
        vm.prank(recipient);
        wallet.setAllowedTarget(unallowed, true);

        vm.prank(owner);
        wallet.ownerExecute(unallowed, 1 ether, "");
        assertEq(unallowed.balance, 1 ether);
    }
}
