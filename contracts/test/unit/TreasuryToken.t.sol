// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {BaseTest} from "./Base.t.sol";
import {ITreasuryToken} from "../../src/interfaces/ITreasuryToken.sol";

contract TreasuryTokenTest is BaseTest {
    event AddressFrozen(address indexed wallet, bool indexed isFrozen, address indexed by);
    event TokensFrozen(address indexed wallet, uint256 amount);
    event TokensUnfrozen(address indexed wallet, uint256 amount);

    uint256 internal constant ONE = 1e6;

    function test_decimals_is6() public view {
        assertEq(token.decimals(), 6);
        assertEq(token.symbol(), "tTBILL");
    }

    // ---- mint
    function test_mint_toVerified_updatesSupplyAndHolderCount() public {
        _mint(alice, 100 * ONE);
        assertEq(token.totalSupply(), 100 * ONE);
        assertEq(token.balanceOf(alice), 100 * ONE);
        assertEq(token.holderCount(), 1);
    }

    function test_mint_revertsIfNotIssuer() public {
        vm.prank(officer);
        vm.expectRevert(ITreasuryToken.NotIssuerAdmin.selector);
        token.mint(alice, 1);
    }

    function test_mint_revertsIfRecipientNotVerified() public {
        vm.prank(issuer);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, carol));
        token.mint(carol, 1);
    }

    function test_mint_revertsIfRecipientFrozen() public {
        vm.prank(officer);
        token.setAddressFrozen(alice, true);
        vm.prank(issuer);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.AddressIsFrozen.selector, alice));
        token.mint(alice, 1);
    }

    function test_mint_revertsIfPaused() public {
        vm.prank(officer);
        token.pause();
        vm.prank(issuer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        token.mint(alice, 1);
    }

    function test_mint_revertsIfComplianceRejects() public {
        bytes32 reason = maxBal.REASON();
        vm.prank(issuer);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.ComplianceRejected.selector, reason));
        token.mint(alice, 10_000_000e6 + 1);
    }

    // ---- transfer
    function test_transfer_happyPath() public {
        _mint(alice, 100 * ONE);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 40 * ONE));
        assertEq(token.balanceOf(alice), 60 * ONE);
        assertEq(token.balanceOf(bob), 40 * ONE);
    }

    function test_transfer_revertsIfSenderFrozen() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.setAddressFrozen(alice, true);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.AddressIsFrozen.selector, alice));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 1);
    }

    function test_transfer_revertsIfRecipientFrozen() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.setAddressFrozen(bob, true);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.AddressIsFrozen.selector, bob));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 1);
    }

    function test_transfer_revertsIfRecipientUnverified() public {
        _mint(alice, 100 * ONE);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, carol));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(carol, 1);
    }

    function test_transfer_revertsIfSenderUnverified() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        ids.removeIdentity(alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, alice));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 1);
    }

    function test_transfer_revertsIfPaused() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 1);
    }

    function test_transfer_revertsAboveFreeBalance() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.freezePartialTokens(alice, 70 * ONE);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(ITreasuryToken.InsufficientFreeBalance.selector, alice, 30 * ONE, 31 * ONE)
        );
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 31 * ONE);
    }

    function test_transfer_revertsOnModuleRejection() public {
        bytes32 reason = maxBal.REASON();
        _mint(alice, 10_000_000e6);
        _mint(bob, 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.ComplianceRejected.selector, reason));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 10_000_000e6);
    }

    function test_transfer_gatingPrecedence() public {
        _mint(alice, 100 * ONE);
        _mint(bob, 10_000_000e6);

        // paused + frozen sender -> EnforcedPause
        vm.startPrank(officer);
        token.setAddressFrozen(alice, true);
        token.pause();
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 1);

        // frozen sender + unverified recipient -> AddressIsFrozen(sender)
        vm.prank(issuer);
        token.unpause();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.AddressIsFrozen.selector, alice));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(carol, 1);

        // unverified recipient + amount above free balance -> NotVerified(recipient)
        vm.prank(officer);
        token.setAddressFrozen(alice, false);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, carol));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(carol, 101 * ONE);

        // amount above free balance + module rejection -> InsufficientFreeBalance
        vm.prank(officer);
        token.freezePartialTokens(alice, 70 * ONE);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(ITreasuryToken.InsufficientFreeBalance.selector, alice, 30 * ONE, 31 * ONE)
        );
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transfer(bob, 31 * ONE);
    }

    function test_transferFrom_appliesSameGating() public {
        _mint(alice, 100 * ONE);
        vm.prank(alice);
        token.approve(carol, 100 * ONE);
        // carol is the spender (unverified spender is fine); recipient bob is verified
        vm.prank(carol);
        assertTrue(token.transferFrom(alice, bob, 10 * ONE));
        assertEq(token.balanceOf(bob), 10 * ONE);

        vm.prank(officer);
        token.setAddressFrozen(bob, true);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(ITreasuryToken.AddressIsFrozen.selector, bob));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transferFrom(alice, bob, 1);

        vm.prank(officer);
        token.pause();
        vm.prank(carol);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transferFrom(alice, bob, 1);
    }

    // ---- freezes
    function test_freezePartial_reducesFreeBalance_andEmits() public {
        _mint(alice, 100 * ONE);
        vm.expectEmit(true, true, true, true, address(token));
        emit TokensFrozen(alice, 30 * ONE);
        vm.prank(officer);
        token.freezePartialTokens(alice, 30 * ONE);
        assertEq(token.getFrozenTokens(alice), 30 * ONE);
        assertEq(token.freeBalanceOf(alice), 70 * ONE);

        vm.expectEmit(true, true, true, true, address(token));
        emit TokensUnfrozen(alice, 10 * ONE);
        vm.prank(officer);
        token.unfreezePartialTokens(alice, 10 * ONE);
        assertEq(token.freeBalanceOf(alice), 80 * ONE);
    }

    function test_freezePartial_revertsIfExceedsBalance() public {
        _mint(alice, 100 * ONE);
        vm.startPrank(officer);
        token.freezePartialTokens(alice, 60 * ONE);
        vm.expectRevert(ITreasuryToken.FreezeExceedsBalance.selector);
        token.freezePartialTokens(alice, 41 * ONE);
        vm.stopPrank();
    }

    function test_unfreezePartial_revertsIfMoreThanFrozen() public {
        _mint(alice, 100 * ONE);
        vm.startPrank(officer);
        token.freezePartialTokens(alice, 5 * ONE);
        vm.expectRevert(ITreasuryToken.UnfreezeExceedsFrozen.selector);
        token.unfreezePartialTokens(alice, 5 * ONE + 1);
        vm.stopPrank();
    }

    function test_freezes_onlyOfficer() public {
        vm.startPrank(issuer);
        vm.expectRevert(ITreasuryToken.NotComplianceOfficer.selector);
        token.freezePartialTokens(alice, 1);
        vm.expectRevert(ITreasuryToken.NotComplianceOfficer.selector);
        token.unfreezePartialTokens(alice, 1);
        vm.expectRevert(ITreasuryToken.NotComplianceOfficer.selector);
        token.setAddressFrozen(alice, true);
        vm.stopPrank();
    }

    function test_setAddressFrozen_emitsAddressFrozen() public {
        vm.expectEmit(true, true, true, true, address(token));
        emit AddressFrozen(alice, true, officer);
        vm.prank(officer);
        token.setAddressFrozen(alice, true);
        assertTrue(token.isFrozen(alice));

        // emitted even when unchanged
        vm.expectEmit(true, true, true, true, address(token));
        emit AddressFrozen(alice, true, officer);
        vm.prank(officer);
        token.setAddressFrozen(alice, true);
    }

    // ---- pause
    function test_pause_onlyOfficer_unpause_onlyIssuer() public {
        vm.prank(issuer);
        vm.expectRevert(ITreasuryToken.NotComplianceOfficer.selector);
        token.pause();

        vm.prank(officer);
        token.pause();
        assertTrue(token.paused());

        vm.prank(officer);
        vm.expectRevert(ITreasuryToken.NotIssuerAdmin.selector);
        token.unpause();

        vm.prank(issuer);
        token.unpause();
        assertFalse(token.paused());
    }

    // ---- burn
    function test_burn_onlyFreeBalance_worksWhilePaused() public {
        _mint(alice, 100 * ONE);
        vm.prank(officer);
        token.freezePartialTokens(alice, 60 * ONE);
        vm.prank(officer);
        token.pause();

        vm.prank(issuer);
        vm.expectRevert(
            abi.encodeWithSelector(ITreasuryToken.InsufficientFreeBalance.selector, alice, 40 * ONE, 41 * ONE)
        );
        token.burn(alice, 41 * ONE);

        vm.prank(issuer);
        token.burn(alice, 40 * ONE);
        assertEq(token.totalSupply(), 60 * ONE);
        assertEq(token.balanceOf(alice), 60 * ONE);
    }

    function test_burn_revertsIfNotIssuer() public {
        _mint(alice, 1);
        vm.prank(officer);
        vm.expectRevert(ITreasuryToken.NotIssuerAdmin.selector);
        token.burn(alice, 1);
    }

    // ---- holder count
    function test_holderCount_tracksEntriesAndExits() public {
        _mint(alice, 100 * ONE);
        assertEq(token.holderCount(), 1);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 40 * ONE));
        assertEq(token.holderCount(), 2);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 60 * ONE));
        assertEq(token.holderCount(), 1);
        vm.prank(issuer);
        token.burn(bob, 100 * ONE);
        assertEq(token.holderCount(), 0);
    }

    function test_zeroAmountTransfer_leavesHolderCount() public {
        _mint(alice, 100 * ONE);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 0));
        assertEq(token.holderCount(), 1);
        assertEq(token.balanceOf(bob), 0);
    }

    function test_selfTransfer_leavesBalancesAndHolderCount() public {
        _mint(alice, 100 * ONE);
        vm.prank(alice);
        assertTrue(token.transfer(alice, 100 * ONE));
        assertEq(token.balanceOf(alice), 100 * ONE);
        assertEq(token.holderCount(), 1);
    }
}
