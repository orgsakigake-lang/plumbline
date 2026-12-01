// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "../unit/Base.t.sol";
import {Handler} from "./Handler.sol";
import {MockUSDC} from "../mocks/MockUSDC.sol";
import {AtomicDvPSettlement} from "../../src/AtomicDvPSettlement.sol";
import {IAtomicDvPSettlement} from "../../src/interfaces/IAtomicDvPSettlement.sol";
import {ITreasuryToken} from "../../src/interfaces/ITreasuryToken.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice System-level invariants under random sequences of every privileged and unprivileged action.
/// Caps are set low so MaxHolders and MaxBalance actually reject during fuzzing.
contract InvariantsTest is BaseTest {
    uint256 internal constant HOLDER_CAP = 4;
    uint256 internal constant BALANCE_CAP = 1_000_000e6;

    MockUSDC internal usdc;
    AtomicDvPSettlement internal dvp;
    Handler internal handler;

    function setUp() public override {
        super.setUp();
        vm.warp(1_767_225_600); // realistic clock so an expired deadline (now - 1) is representable
        usdc = new MockUSDC();
        dvp = new AtomicDvPSettlement(
            IRoleRegistry(address(roles)), ITreasuryToken(address(token)), IERC20(address(usdc))
        );

        // The timelock holds DEFAULT_ADMIN_ROLE, which is what the modules' setCap checks.
        vm.startPrank(timelock);
        holders.setCap(HOLDER_CAP);
        maxBal.setCap(BALANCE_CAP);
        vm.stopPrank();

        handler = new Handler(token, ids, dvp, usdc, holders, issuer, agent, officer);
        handler.addActor(alice, aliceKey);
        handler.addActor(bob, bobKey);
        handler.addActor(carol, carolKey);
        (address dave, uint256 daveKey) = makeAddrAndKey("dave");
        (address erin, uint256 erinKey) = makeAddrAndKey("erin");
        (address frank, uint256 frankKey) = makeAddrAndKey("frank");
        handler.addActor(dave, daveKey);
        handler.addActor(erin, erinKey);
        handler.addActor(frank, frankKey);

        // alice and bob are verified by the base fixture; dave verified; erin registered but not
        // KYC'd; carol and frank unregistered.
        _register(dave);
        vm.prank(officer);
        ids.registerIdentity(
            erin, IIdentityRegistry.Identity({kycVerified: false, accreditedInvestor: true, country: 840})
        );

        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](17);
        selectors[0] = Handler.mint.selector;
        selectors[1] = Handler.burn.selector;
        selectors[2] = Handler.transfer.selector;
        selectors[3] = Handler.freezePartial.selector;
        selectors[4] = Handler.unfreezePartial.selector;
        selectors[5] = Handler.setAddressFrozen.selector;
        selectors[6] = Handler.registerIdentity.selector;
        selectors[7] = Handler.removeIdentity.selector;
        selectors[8] = Handler.forcedTransfer.selector;
        selectors[9] = Handler.recovery.selector;
        selectors[10] = Handler.pause.selector;
        selectors[11] = Handler.unpause.selector;
        selectors[12] = Handler.settle.selector;
        selectors[13] = Handler.settleReplay.selector;
        selectors[14] = Handler.cancel.selector;
        selectors[15] = Handler.donateUsdcToDvp.selector;
        selectors[16] = Handler.sweepUsdc.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    // ---- token accounting

    function invariant_supplyEqualsSumOfBalances() public view {
        uint256 sum;
        uint256 n = handler.creditedCount();
        for (uint256 i = 0; i < n; i++) {
            sum += token.balanceOf(handler.credited(i));
        }
        assertEq(token.totalSupply(), sum, "totalSupply != sum of balances over every credited address");
    }

    function invariant_frozenNeverExceedsBalance() public view {
        uint256 n = handler.creditedCount();
        for (uint256 i = 0; i < n; i++) {
            address a = handler.credited(i);
            assertLe(token.getFrozenTokens(a), token.balanceOf(a), "frozen > balance");
        }
    }

    function invariant_holderCountMatchesNonZeroBalances() public view {
        uint256 nonZero;
        uint256 n = handler.creditedCount();
        for (uint256 i = 0; i < n; i++) {
            if (token.balanceOf(handler.credited(i)) != 0) nonZero++;
        }
        assertEq(token.holderCount(), nonZero, "holderCount != number of non-zero balances");
    }

    function invariant_maxHoldersRespected() public view {
        // Precise property: mint/transfer/settle never raise holderCount above max(cap, countBefore).
        assertEq(handler.capViolations(), 0, "mint/transfer/settle raised holderCount above the cap");
        // Above the cap only after a forced transfer or recovery pushed it there.
        if (token.holderCount() > HOLDER_CAP) {
            assertTrue(
                handler.lastSuccessWasForcedOrRecovery() || handler.capBreachedByForce(),
                "holderCount above cap without a forced transfer or recovery"
            );
        }
    }

    function invariant_noUnverifiedHolderWithoutRemoval() public view {
        uint256 n = handler.creditedCount();
        for (uint256 i = 0; i < n; i++) {
            address a = handler.credited(i);
            if (token.balanceOf(a) == 0) continue;
            assertTrue(ids.isVerified(a) || handler.wasRemoved(a), "unverified holder whose identity was never removed");
        }
    }

    // ---- settlement contract

    function invariant_dvpHoldsNoToken() public view {
        assertEq(token.balanceOf(address(dvp)), 0, "dvp holds tTBILL");
    }

    function invariant_dvpUsdcEqualsDonationsMinusSweeps() public view {
        assertEq(
            usdc.balanceOf(address(dvp)), handler.ghostDonated() - handler.ghostSwept(), "dvp USDC != donated - swept"
        );
    }

    function invariant_settledAndCancelledAreTerminal() public view {
        uint256 n = handler.trackedIdCount();
        for (uint256 i = 0; i < n; i++) {
            bytes32 id = handler.trackedId(i);
            IAtomicDvPSettlement.Status expected = handler.expectedStatus(id);
            assertTrue(expected != IAtomicDvPSettlement.Status.NONE, "tracked id with NONE status");
            assertEq(uint8(dvp.statusOf(id)), uint8(expected), "terminal settlement status changed");
        }
        assertEq(handler.replayAccepted(), 0, "settle/cancel accepted on a terminal ticket");
    }

    function invariant_usdcConserved() public view {
        uint256 sum = usdc.balanceOf(address(dvp)) + usdc.balanceOf(handler.sweepRecipient());
        uint256 n = handler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            sum += usdc.balanceOf(handler.actors(i));
        }
        assertEq(sum, handler.ghostUsdcMinted(), "USDC not conserved");
        assertEq(usdc.totalSupply(), handler.ghostUsdcMinted(), "USDC supply != minted");
    }

    // ---- handler hygiene

    /// @dev Global rule: no catch swallows an error. Handler catches record the revert data and
    /// count a Panic, an empty revert or a false transfer return as unexpected, which fails here.
    function invariant_noUnexpectedOutcomes() public view {
        assertEq(handler.unexpectedOutcomes(), 0, "handler saw a Panic, empty revert or false return");
    }

    /// @dev Every probe (over-free burn/transfer/freeze/settle; unfunded, mis-signed or expired settle)
    /// must revert. Replays are covered by invariant_settledAndCancelledAreTerminal.
    function invariant_probesNeverSucceed() public view {
        assertEq(handler.unexpectedSuccesses(), 0, "a call that must revert succeeded");
    }

    function afterInvariant() public view {
        handler.callSummary();
    }
}
