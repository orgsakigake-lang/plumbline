// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {RoleRegistry} from "../../src/RoleRegistry.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {Roles} from "../../src/Roles.sol";

contract RoleRegistryTest is Test {
    RoleRegistry internal registry;
    address internal timelock = makeAddr("timelock");
    address internal issuer = makeAddr("issuer");
    address internal agent = makeAddr("agent");
    address internal co = makeAddr("co");
    address internal stranger = makeAddr("stranger");

    event EmergencyRevoked(bytes32 indexed role, address indexed account, address indexed by);

    function setUp() public {
        registry = new RoleRegistry(1 days, timelock, issuer, agent, co);
    }

    function test_constructor_grantsRoles() public view {
        assertTrue(registry.hasRole(Roles.ISSUER_ADMIN_ROLE, issuer));
        assertTrue(registry.hasRole(Roles.TRANSFER_AGENT_ROLE, agent));
        assertTrue(registry.hasRole(Roles.COMPLIANCE_OFFICER_ROLE, co));
        assertEq(registry.defaultAdmin(), timelock);
        assertFalse(registry.hasRole(registry.DEFAULT_ADMIN_ROLE(), address(this)));
        assertFalse(registry.hasRole(Roles.ISSUER_ADMIN_ROLE, address(this)));
        assertFalse(registry.hasRole(Roles.TRANSFER_AGENT_ROLE, address(this)));
        assertFalse(registry.hasRole(Roles.COMPLIANCE_OFFICER_ROLE, address(this)));
    }

    function test_emergencyRevoke_byComplianceOfficer_revokesTransferAgentAndIssuer() public {
        vm.expectEmit(true, true, true, true);
        emit EmergencyRevoked(Roles.TRANSFER_AGENT_ROLE, agent, co);
        vm.prank(co);
        registry.emergencyRevoke(Roles.TRANSFER_AGENT_ROLE, agent);
        assertFalse(registry.hasRole(Roles.TRANSFER_AGENT_ROLE, agent));

        vm.expectEmit(true, true, true, true);
        emit EmergencyRevoked(Roles.ISSUER_ADMIN_ROLE, issuer, co);
        vm.prank(co);
        registry.emergencyRevoke(Roles.ISSUER_ADMIN_ROLE, issuer);
        assertFalse(registry.hasRole(Roles.ISSUER_ADMIN_ROLE, issuer));
    }

    function test_emergencyRevoke_noEventWhenAccountLacksRole() public {
        vm.recordLogs();
        vm.prank(co);
        registry.emergencyRevoke(Roles.TRANSFER_AGENT_ROLE, stranger);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            assertTrue(logs[i].topics[0] != EmergencyRevoked.selector);
        }
        assertEq(logs.length, 0);
    }

    function test_emergencyRevoke_revertsForNonOfficer() public {
        vm.prank(stranger);
        vm.expectRevert(IRoleRegistry.NotComplianceOfficer.selector);
        registry.emergencyRevoke(Roles.TRANSFER_AGENT_ROLE, agent);
    }

    function test_emergencyRevoke_cannotRevokeComplianceOfficerOrDefaultAdmin() public {
        bytes32 defaultAdminRole = registry.DEFAULT_ADMIN_ROLE();

        vm.prank(co);
        vm.expectRevert(
            abi.encodeWithSelector(IRoleRegistry.RoleNotEmergencyRevocable.selector, Roles.COMPLIANCE_OFFICER_ROLE)
        );
        registry.emergencyRevoke(Roles.COMPLIANCE_OFFICER_ROLE, co);

        vm.prank(co);
        vm.expectRevert(abi.encodeWithSelector(IRoleRegistry.RoleNotEmergencyRevocable.selector, defaultAdminRole));
        registry.emergencyRevoke(defaultAdminRole, timelock);
    }

    function test_grantRole_onlyDefaultAdmin() public {
        bytes32 role = Roles.TRANSFER_AGENT_ROLE;
        bytes32 adminRole = registry.DEFAULT_ADMIN_ROLE();
        vm.prank(issuer);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, issuer, adminRole)
        );
        registry.grantRole(role, stranger);

        vm.prank(timelock);
        registry.grantRole(role, stranger);
        assertTrue(registry.hasRole(role, stranger));
    }
}
