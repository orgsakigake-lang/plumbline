// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ModularCompliance} from "../../src/ModularCompliance.sol";
import {IModularCompliance} from "../../src/interfaces/IModularCompliance.sol";
import {IComplianceModule} from "../../src/interfaces/IComplianceModule.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {IdentityRegistry} from "../../src/IdentityRegistry.sol";
import {RoleRegistry} from "../../src/RoleRegistry.sol";
import {JurisdictionModule} from "../../src/modules/JurisdictionModule.sol";
import {MaxHoldersModule} from "../../src/modules/MaxHoldersModule.sol";
import {MaxBalanceModule} from "../../src/modules/MaxBalanceModule.sol";
import {MockToken} from "../mocks/MockToken.sol";

contract ModulesTest is Test {
    ModularCompliance internal comp;
    MockToken internal tok;
    IdentityRegistry internal ids;
    JurisdictionModule internal jur;
    MaxHoldersModule internal holders;
    MaxBalanceModule internal bal;

    address internal timelock = makeAddr("timelock");
    address internal co = makeAddr("co");
    address internal stranger = makeAddr("stranger");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    function setUp() public {
        RoleRegistry roles = new RoleRegistry(1 days, timelock, makeAddr("i"), makeAddr("a"), co);
        ids = new IdentityRegistry(IRoleRegistry(address(roles)));
        comp = new ModularCompliance(IRoleRegistry(address(roles)));
        tok = new MockToken();
        tok.setIdentityRegistry(IIdentityRegistry(address(ids)));

        uint16[] memory allowed = new uint16[](1);
        allowed[0] = 840;
        IModularCompliance c = IModularCompliance(address(comp));
        jur = new JurisdictionModule(c, allowed);
        holders = new MaxHoldersModule(c, 2);
        bal = new MaxBalanceModule(c, 100);
        address[] memory mods = new address[](3);
        mods[0] = address(jur);
        mods[1] = address(holders);
        mods[2] = address(bal);
        comp.bindToken(address(tok), mods);

        vm.startPrank(co);
        ids.registerIdentity(alice, IIdentityRegistry.Identity(true, true, 840));
        ids.registerIdentity(bob, IIdentityRegistry.Identity(true, true, 840));
        ids.registerIdentity(carol, IIdentityRegistry.Identity(true, true, 826));
        vm.stopPrank();
    }

    // Jurisdiction
    function test_jurisdiction_disallowedCountryFails() public view {
        (bool ok, bytes32 reason) = comp.checkTransfer(alice, carol, 1);
        assertFalse(ok);
        assertEq(reason, bytes32("JURISDICTION"));
        (ok, reason) = comp.checkTransfer(alice, bob, 1);
        assertTrue(ok);
        assertEq(reason, bytes32(0));
    }

    function test_jurisdiction_mintToDisallowedFails_burnPasses() public view {
        (bool ok, bytes32 reason) = comp.checkTransfer(address(0), carol, 1);
        assertFalse(ok);
        assertEq(reason, bytes32("JURISDICTION"));
        (ok,) = jur.moduleCheck(carol, address(0), 1);
        assertTrue(ok);
    }

    function test_jurisdiction_setCountryAllowed_adminOnly() public {
        vm.prank(stranger);
        vm.expectRevert(IComplianceModule.NotAdmin.selector);
        jur.setCountryAllowed(826, true);
        vm.prank(timelock);
        jur.setCountryAllowed(826, true);
        (bool ok,) = comp.checkTransfer(alice, carol, 1);
        assertTrue(ok);
        vm.prank(timelock);
        jur.setCountryAllowed(826, false);
        (ok,) = comp.checkTransfer(alice, carol, 1);
        assertFalse(ok);
    }

    function test_jurisdiction_unregisteredRecipientFails() public {
        (bool ok,) = jur.moduleCheck(alice, makeAddr("nobody"), 1);
        assertFalse(ok);
    }

    // MaxHolders (cap 2): alice 50, bob 50, holderCount 2
    function _atCap() internal {
        tok.setBalance(alice, 50);
        tok.setBalance(bob, 50);
        tok.setHolderCount(2);
    }

    function test_holders_atCap_newWalletFails() public {
        _atCap();
        address dave = makeAddr("dave");
        (bool ok, bytes32 reason) = holders.moduleCheck(alice, dave, 10);
        assertFalse(ok);
        assertEq(reason, bytes32("MAX_HOLDERS"));
    }

    function test_holders_atCap_mintToNewWalletFails() public {
        _atCap();
        (bool ok, bytes32 reason) = holders.moduleCheck(address(0), makeAddr("dave"), 10);
        assertFalse(ok);
        assertEq(reason, bytes32("MAX_HOLDERS"));
    }

    function test_holders_atCap_fullBalanceToNewWalletPasses() public {
        _atCap();
        (bool ok,) = holders.moduleCheck(alice, makeAddr("dave"), 50);
        assertTrue(ok);
    }

    function test_holders_atCap_existingHolderPasses() public {
        _atCap();
        (bool ok,) = holders.moduleCheck(alice, bob, 10);
        assertTrue(ok);
    }

    function test_holders_selfTransferPasses() public {
        _atCap();
        (bool ok,) = holders.moduleCheck(alice, alice, 10);
        assertTrue(ok);
        (ok,) = holders.moduleCheck(makeAddr("dave"), makeAddr("dave"), 10);
        assertTrue(ok);
    }

    function test_holders_belowCapNewWalletPasses() public {
        tok.setBalance(alice, 50);
        tok.setHolderCount(1);
        (bool ok,) = holders.moduleCheck(alice, makeAddr("dave"), 10);
        assertTrue(ok);
    }

    function test_holders_zeroAmountAndBurnPass() public {
        _atCap();
        (bool ok,) = holders.moduleCheck(alice, makeAddr("dave"), 0);
        assertTrue(ok);
        (ok,) = holders.moduleCheck(alice, address(0), 50);
        assertTrue(ok);
    }

    function test_holders_zeroHolderCountZeroCapDoesNotUnderflow() public {
        holders = new MaxHoldersModule(IModularCompliance(address(comp)), 0);
        (bool ok,) = holders.moduleCheck(address(0), alice, 1);
        assertFalse(ok);
    }

    function test_holders_setCap_adminOnly() public {
        vm.prank(stranger);
        vm.expectRevert(IComplianceModule.NotAdmin.selector);
        holders.setCap(5);
        vm.prank(timelock);
        holders.setCap(5);
        assertEq(holders.cap(), 5);
    }

    // MaxBalance (cap 100)
    function test_balance_exactlyAtCapPasses_capPlusOneFails() public {
        tok.setBalance(bob, 40);
        (bool ok,) = bal.moduleCheck(alice, bob, 60);
        assertTrue(ok);
        bytes32 reason;
        (ok, reason) = bal.moduleCheck(alice, bob, 61);
        assertFalse(ok);
        assertEq(reason, bytes32("MAX_BALANCE"));
    }

    function test_balance_selfTransferPasses() public {
        tok.setBalance(alice, 100);
        (bool ok,) = bal.moduleCheck(alice, alice, 100);
        assertTrue(ok);
    }

    function test_balance_mintOverCapFails() public view {
        (bool ok,) = bal.moduleCheck(address(0), alice, 101);
        assertFalse(ok);
    }

    function test_balance_setCap_adminOnly() public {
        vm.prank(stranger);
        vm.expectRevert(IComplianceModule.NotAdmin.selector);
        bal.setCap(5);
        vm.prank(timelock);
        bal.setCap(5);
        assertEq(bal.cap(), 5);
    }

    // Burns always pass every module
    function test_burnsPassEveryModule() public {
        _atCap();
        tok.setBalance(alice, 1000); // far over any cap
        (bool ok, bytes32 reason) = comp.checkTransfer(alice, address(0), 1000);
        assertTrue(ok);
        assertEq(reason, bytes32(0));
        (ok,) = jur.moduleCheck(alice, address(0), 1);
        assertTrue(ok);
        (ok,) = holders.moduleCheck(alice, address(0), 1);
        assertTrue(ok);
        (ok,) = bal.moduleCheck(alice, address(0), 1);
        assertTrue(ok);
    }

    function test_names() public view {
        assertEq(jur.name(), "JurisdictionModule");
        assertEq(holders.name(), "MaxHoldersModule");
        assertEq(bal.name(), "MaxBalanceModule");
    }
}
