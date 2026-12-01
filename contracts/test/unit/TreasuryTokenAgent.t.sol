// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {BaseTest} from "./Base.t.sol";
import {ITreasuryToken} from "../../src/interfaces/ITreasuryToken.sol";
import {Roles} from "../../src/Roles.sol";

contract TreasuryTokenAgentTest is BaseTest {
    uint256 internal constant ONE = 1e6;
    bytes32 internal constant REASON = "COURT_ORDER";
    bytes32 internal constant TRANSFER_SIG = keccak256("Transfer(address,address,uint256)");

    address internal newWallet = makeAddr("newWallet");

    // ---- helpers
    function _tokenLogs() internal view returns (Vm.Log[] memory out) {
        Vm.Log[] memory all = vm.getRecordedLogs();
        uint256 n;
        for (uint256 i; i < all.length; i++) {
            if (all[i].emitter == address(token)) n++;
        }
        out = new Vm.Log[](n);
        uint256 j;
        for (uint256 i; i < all.length; i++) {
            if (all[i].emitter == address(token)) out[j++] = all[i];
        }
    }

    function _addr(bytes32 topic) internal pure returns (address) {
        return address(uint160(uint256(topic)));
    }

    function _assertTransfer(Vm.Log memory l, address from, address to, uint256 amount) internal pure {
        assertEq(l.topics[0], TRANSFER_SIG);
        assertEq(_addr(l.topics[1]), from);
        assertEq(_addr(l.topics[2]), to);
        assertEq(abi.decode(l.data, (uint256)), amount);
    }

    function _assertAnnotation(Vm.Log memory l, bytes32 sig, address a, address b, uint256 amount) internal view {
        assertEq(l.topics[0], sig);
        assertEq(_addr(l.topics[1]), a);
        assertEq(_addr(l.topics[2]), b);
        assertEq(l.topics[3], REASON);
        (uint256 amt, address op) = abi.decode(l.data, (uint256, address));
        assertEq(amt, amount);
        assertEq(op, agent);
    }

    // ---- forcedTransfer
    function test_forcedTransfer_fromFrozenAddress_succeeds_whilePaused() public {
        _mint(alice, 100 * ONE);
        vm.startPrank(officer);
        token.setAddressFrozen(alice, true);
        token.pause();
        vm.stopPrank();

        vm.prank(agent);
        token.forcedTransfer(alice, bob, 60 * ONE, REASON);

        assertEq(token.balanceOf(alice), 40 * ONE);
        assertEq(token.balanceOf(bob), 60 * ONE);
        assertEq(token.holderCount(), 2);
    }

    function test_forcedTransfer_revertsIfNotAgent() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        vm.expectRevert(ITreasuryToken.NotTransferAgent.selector);
        token.forcedTransfer(alice, bob, 1, REASON);
    }

    function test_forcedTransfer_revertsIfRecipientNotVerified() public {
        _mint(alice, 100 * ONE);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, carol));
        token.forcedTransfer(alice, carol, 1, REASON);
    }

    function test_forcedTransfer_revertsIfAmountExceedsBalance() public {
        _mint(alice, 100 * ONE);
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(ITreasuryToken.InsufficientFreeBalance.selector, alice, 100 * ONE, 100 * ONE + 1)
        );
        token.forcedTransfer(alice, bob, 100 * ONE + 1, REASON);
    }

    function test_forcedTransfer_revertsIfSameWallet() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.freezePartialTokens(alice, 80 * ONE);
        vm.prank(agent);
        vm.expectRevert(ITreasuryToken.SameWallet.selector);
        token.forcedTransfer(alice, alice, 100 * ONE, REASON);
        assertEq(token.getFrozenTokens(alice), 80 * ONE);
    }

    function test_forcedTransfer_ignoresModules() public {
        _mint(alice, 100 * ONE);
        _mint(bob, 10_000_000e6);
        vm.prank(agent);
        token.forcedTransfer(alice, bob, 100 * ONE, REASON);
        assertEq(token.balanceOf(bob), 10_000_000e6 + 100 * ONE);
        assertEq(token.holderCount(), 1);
    }

    function test_forcedTransfer_unfreezesShortfallFirst() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.freezePartialTokens(alice, 80 * ONE);

        vm.recordLogs();
        vm.prank(agent);
        token.forcedTransfer(alice, bob, 50 * ONE, REASON);
        Vm.Log[] memory logs = _tokenLogs();

        assertEq(logs.length, 3);
        assertEq(logs[0].topics[0], ITreasuryToken.TokensUnfrozen.selector);
        assertEq(_addr(logs[0].topics[1]), alice);
        assertEq(abi.decode(logs[0].data, (uint256)), 30 * ONE);
        _assertTransfer(logs[1], alice, bob, 50 * ONE);
        _assertAnnotation(logs[2], ITreasuryToken.ForcedTransfer.selector, alice, bob, 50 * ONE);
        assertEq(token.getFrozenTokens(alice), 50 * ONE);
        assertEq(token.freeBalanceOf(alice), 0);
    }

    function test_forcedTransfer_annotationIsAdjacent() public {
        _mint(alice, 100 * ONE);
        vm.recordLogs();
        vm.prank(agent);
        token.forcedTransfer(alice, bob, 10 * ONE, REASON);
        Vm.Log[] memory logs = _tokenLogs();

        assertEq(logs.length, 2);
        _assertTransfer(logs[0], alice, bob, 10 * ONE);
        _assertAnnotation(logs[1], ITreasuryToken.ForcedTransfer.selector, alice, bob, 10 * ONE);
    }

    function test_emergencyRevokedAgent_cannotForceTransfer() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        roles.emergencyRevoke(Roles.TRANSFER_AGENT_ROLE, agent);
        vm.prank(agent);
        vm.expectRevert(ITreasuryToken.NotTransferAgent.selector);
        token.forcedTransfer(alice, bob, 1, REASON);
    }

    function test_forcedTransfer_revertsIfFromIsZeroAddress() public {
        vm.prank(agent);
        vm.expectRevert(ITreasuryToken.ZeroAddress.selector);
        token.forcedTransfer(address(0), bob, 0, REASON);
    }

    function test_forcedTransfer_revertsIfAmountIsZero() public {
        _mint(alice, 100 * ONE);
        vm.prank(agent);
        vm.expectRevert(ITreasuryToken.ZeroAmount.selector);
        token.forcedTransfer(alice, bob, 0, REASON);
    }

    /// Ruling: a court order may move tokens into an address-frozen (held) wallet.
    function test_forcedTransfer_intoAddressFrozenRecipient_isAllowed() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.setAddressFrozen(bob, true);

        vm.prank(agent);
        token.forcedTransfer(alice, bob, 25 * ONE, REASON);

        assertEq(token.balanceOf(bob), 25 * ONE);
        assertTrue(token.isFrozen(bob));
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.AddressIsFrozen.selector, bob));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(alice, 1);
    }

    // ---- recoveryAddress
    function test_recovery_movesBalanceFrozenAndFlag() public {
        _register(newWallet);
        _mint(alice, 100 * ONE);
        vm.startPrank(officer);
        token.freezePartialTokens(alice, 40 * ONE);
        token.setAddressFrozen(alice, true);
        vm.stopPrank();
        uint256 holdersBefore = token.holderCount();

        vm.recordLogs();
        vm.prank(agent);
        token.recoveryAddress(alice, newWallet, REASON);
        Vm.Log[] memory logs = _tokenLogs();

        assertEq(logs.length, 5);
        assertEq(logs[0].topics[0], ITreasuryToken.TokensUnfrozen.selector);
        assertEq(_addr(logs[0].topics[1]), alice);
        assertEq(abi.decode(logs[0].data, (uint256)), 40 * ONE);
        _assertTransfer(logs[1], alice, newWallet, 100 * ONE);
        _assertAnnotation(logs[2], ITreasuryToken.RecoverySuccess.selector, alice, newWallet, 100 * ONE);
        assertEq(logs[3].topics[0], ITreasuryToken.TokensFrozen.selector);
        assertEq(_addr(logs[3].topics[1]), newWallet);
        assertEq(abi.decode(logs[3].data, (uint256)), 40 * ONE);
        assertEq(logs[4].topics[0], ITreasuryToken.AddressFrozen.selector);
        assertEq(_addr(logs[4].topics[1]), newWallet);
        assertEq(uint256(logs[4].topics[2]), 1);
        assertEq(_addr(logs[4].topics[3]), agent);

        assertEq(token.holderCount(), holdersBefore);
        assertEq(token.balanceOf(alice), 0);
        assertEq(token.balanceOf(newWallet), 100 * ONE);
        assertEq(token.getFrozenTokens(alice), 0);
        assertEq(token.getFrozenTokens(newWallet), 40 * ONE);
        assertTrue(token.isFrozen(newWallet));
        assertTrue(token.isFrozen(alice));
    }

    function test_recovery_plainWallet_emitsOnlyTransferAndAnnotation() public {
        _register(newWallet);
        _mint(alice, 100 * ONE);
        vm.recordLogs();
        vm.prank(agent);
        token.recoveryAddress(alice, newWallet, REASON);
        Vm.Log[] memory logs = _tokenLogs();
        assertEq(logs.length, 2);
        _assertTransfer(logs[0], alice, newWallet, 100 * ONE);
        _assertAnnotation(logs[1], ITreasuryToken.RecoverySuccess.selector, alice, newWallet, 100 * ONE);
        assertFalse(token.isFrozen(newWallet));
    }

    function test_recovery_revertsIfNewWalletNotVerified() public {
        _mint(alice, 100 * ONE);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, carol));
        token.recoveryAddress(alice, carol, REASON);
    }

    function test_recovery_revertsIfZeroBalance() public {
        vm.prank(agent);
        vm.expectRevert(ITreasuryToken.NothingToRecover.selector);
        token.recoveryAddress(alice, bob, REASON);
    }

    function test_recovery_revertsIfNotAgent() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        vm.expectRevert(ITreasuryToken.NotTransferAgent.selector);
        token.recoveryAddress(alice, bob, REASON);
    }

    function test_recovery_revertsIfSameWallet() public {
        _mint(alice, 100 * ONE);
        vm.prank(agent);
        vm.expectRevert(ITreasuryToken.SameWallet.selector);
        token.recoveryAddress(alice, alice, REASON);
    }

    function test_recovery_revertsIfLostWalletIsZeroAddress() public {
        vm.prank(agent);
        vm.expectRevert(ITreasuryToken.ZeroAddress.selector);
        token.recoveryAddress(address(0), bob, REASON);
    }

    /// Ruling: recovery into an address-frozen wallet is allowed; the wallet stays frozen.
    function test_recovery_intoAddressFrozenNewWallet_isAllowed() public {
        _register(newWallet);
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.setAddressFrozen(newWallet, true);

        vm.prank(agent);
        token.recoveryAddress(alice, newWallet, REASON);

        assertEq(token.balanceOf(newWallet), 100 * ONE);
        assertEq(token.balanceOf(alice), 0);
        assertTrue(token.isFrozen(newWallet));
    }

    // ---- Review Focus 3
    function test_identityRemoved_holderCannotSendOrReceive_butForcedTransferOutWorks() public {
        _mint(alice, 100 * ONE);
        _mint(bob, 10 * ONE);
        vm.prank(officer);
        ids.removeIdentity(alice);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, alice));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 1);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, alice));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(alice, 1);

        vm.prank(agent);
        token.forcedTransfer(alice, bob, 100 * ONE, REASON);
        assertEq(token.balanceOf(alice), 0);
        assertEq(token.balanceOf(bob), 110 * ONE);
        assertEq(token.holderCount(), 1);
    }
}
