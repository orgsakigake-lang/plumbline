// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {
    AccessControlDefaultAdminRules
} from "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {Roles} from "./Roles.sol";

/// @notice Single source of roles queried by every contract in the rail.
/// The default admin (a timelock) controls grants; a compliance officer can
/// instantly revoke a transfer agent or issuer admin without the admin delay.
contract RoleRegistry is AccessControlDefaultAdminRules, IRoleRegistry {
    constructor(
        uint48 adminTransferDelay,
        address timelock,
        address issuerAdmin,
        address transferAgent,
        address complianceOfficer
    ) AccessControlDefaultAdminRules(adminTransferDelay, timelock) {
        _grantRole(Roles.ISSUER_ADMIN_ROLE, issuerAdmin);
        _grantRole(Roles.TRANSFER_AGENT_ROLE, transferAgent);
        _grantRole(Roles.COMPLIANCE_OFFICER_ROLE, complianceOfficer);
    }

    /// @inheritdoc IRoleRegistry
    function emergencyRevoke(bytes32 role, address account) external {
        if (!hasRole(Roles.COMPLIANCE_OFFICER_ROLE, msg.sender)) revert NotComplianceOfficer();
        if (role != Roles.TRANSFER_AGENT_ROLE && role != Roles.ISSUER_ADMIN_ROLE) {
            revert RoleNotEmergencyRevocable(role);
        }
        _revokeRole(role, account);
        emit EmergencyRevoked(role, account, msg.sender);
    }
}
