// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IdentityRegistry} from "../../src/IdentityRegistry.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {RoleRegistry} from "../../src/RoleRegistry.sol";

contract IdentityRegistryTest is Test {
    IdentityRegistry internal reg;
    address internal timelock = makeAddr("timelock");
    address internal issuer = makeAddr("issuer");
    address internal agent = makeAddr("agent");
    address internal co = makeAddr("co");
    address internal stranger = makeAddr("stranger");
    address internal alice = makeAddr("alice");

    event IdentityRegistered(address indexed wallet, uint16 indexed country, bool kycVerified, bool accreditedInvestor);
    event IdentityUpdated(address indexed wallet, uint16 indexed country, bool kycVerified, bool accreditedInvestor);
    event IdentityRemoved(address indexed wallet);

    function setUp() public {
        RoleRegistry roles = new RoleRegistry(1 days, timelock, issuer, agent, co);
        reg = new IdentityRegistry(IRoleRegistry(address(roles)));
    }

    function _id(bool kyc, bool acc, uint16 country) internal pure returns (IIdentityRegistry.Identity memory) {
        return IIdentityRegistry.Identity(kyc, acc, country);
    }

    function test_register_setsIdentityAndEmits() public {
        vm.expectEmit(true, true, false, true, address(reg));
        emit IdentityRegistered(alice, 840, true, true);
        vm.prank(co);
        reg.registerIdentity(alice, _id(true, true, 840));

        IIdentityRegistry.Identity memory got = reg.identityOf(alice);
        assertTrue(got.kycVerified);
        assertTrue(got.accreditedInvestor);
        assertEq(got.country, 840);
        assertTrue(reg.isVerified(alice));
        assertTrue(reg.contains(alice));
        assertEq(reg.investorCountry(alice), 840);
    }

    function test_isVerified_requiresBothClaims() public {
        vm.startPrank(co);
        reg.registerIdentity(alice, _id(true, false, 840));
        assertFalse(reg.isVerified(alice));
        reg.updateIdentity(alice, _id(false, true, 840));
        assertFalse(reg.isVerified(alice));
        vm.stopPrank();
    }

    function test_isVerified_falseForUnknownWallet() public view {
        assertFalse(reg.isVerified(alice));
    }

    function test_register_revertsIfNotOfficer() public {
        vm.prank(stranger);
        vm.expectRevert(IIdentityRegistry.NotComplianceOfficer.selector);
        reg.registerIdentity(alice, _id(true, true, 840));
    }

    function test_register_revertsIfAlreadyRegistered() public {
        vm.startPrank(co);
        reg.registerIdentity(alice, _id(true, true, 840));
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.AlreadyRegistered.selector, alice));
        reg.registerIdentity(alice, _id(true, true, 826));
        vm.stopPrank();
    }

    function test_register_revertsIfZeroAddress() public {
        vm.prank(co);
        vm.expectRevert(IIdentityRegistry.ZeroAddress.selector);
        reg.registerIdentity(address(0), _id(true, true, 840));
    }

    function test_register_revertsIfCountryZero() public {
        vm.prank(co);
        vm.expectRevert(IIdentityRegistry.InvalidCountry.selector);
        reg.registerIdentity(alice, _id(true, true, 0));
    }

    function test_update_changesClaims_andRevertsIfNotRegistered() public {
        vm.prank(co);
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.NotRegistered.selector, alice));
        reg.updateIdentity(alice, _id(true, true, 840));

        vm.startPrank(co);
        reg.registerIdentity(alice, _id(true, true, 840));
        vm.expectEmit(true, true, false, true, address(reg));
        emit IdentityUpdated(alice, 826, false, true);
        reg.updateIdentity(alice, _id(false, true, 826));
        vm.stopPrank();

        IIdentityRegistry.Identity memory got = reg.identityOf(alice);
        assertFalse(got.kycVerified);
        assertTrue(got.accreditedInvestor);
        assertEq(got.country, 826);
        assertFalse(reg.isVerified(alice));
    }

    function test_update_revertsIfNotOfficer() public {
        vm.prank(co);
        reg.registerIdentity(alice, _id(true, true, 840));
        vm.prank(stranger);
        vm.expectRevert(IIdentityRegistry.NotComplianceOfficer.selector);
        reg.updateIdentity(alice, _id(true, true, 826));
    }

    function test_update_revertsIfCountryZero() public {
        vm.startPrank(co);
        reg.registerIdentity(alice, _id(true, true, 840));
        vm.expectRevert(IIdentityRegistry.InvalidCountry.selector);
        reg.updateIdentity(alice, _id(true, true, 0));
        vm.stopPrank();
    }

    function test_remove_clearsIdentity() public {
        vm.startPrank(co);
        reg.registerIdentity(alice, _id(true, true, 840));
        vm.expectEmit(true, false, false, false, address(reg));
        emit IdentityRemoved(alice);
        reg.removeIdentity(alice);
        vm.stopPrank();

        assertFalse(reg.contains(alice));
        assertFalse(reg.isVerified(alice));
        assertEq(reg.investorCountry(alice), 0);
        assertEq(reg.identityOf(alice).country, 0);
    }

    function test_remove_revertsIfNotOfficerOrNotRegistered() public {
        vm.prank(stranger);
        vm.expectRevert(IIdentityRegistry.NotComplianceOfficer.selector);
        reg.removeIdentity(alice);

        vm.prank(co);
        vm.expectRevert(abi.encodeWithSelector(IIdentityRegistry.NotRegistered.selector, alice));
        reg.removeIdentity(alice);
    }
}
